import { inspect } from 'node:util';
import { AgentStateManager, MetricsEngine, type AgentEvent } from '@event-horizon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentProfiler } from '../../agentProfiler';
import { BudgetManager } from '../../budgetManager';
import { CostTracker } from '../../costTracker';
import { HeartbeatManager } from '../../heartbeatManager';
import { HostMemory } from '../../hostMemory';
import type { KnowledgeStore } from '../../knowledgeStore';
import { LockManager } from '../../lockManager';
import { FileActivityTracker } from '../../mcpServer';
import { MessageQueue } from '../../messageQueue';
import { ModelTierManager } from '../../modelTierManager';
import { PlanBoardManager, type PlanBoardPatch } from '../../planBoard';
import { RoleManager } from '../../roleManager';
import { registerSharedSlices, StateHolder, type SharedManagers } from '../../session/slices';
import { StateHub, type SessionSnapshot, type StateChange } from '../../session/stateHub';
import { SessionStore } from '../../sessionStore';
import { SharedKnowledgeStore } from '../../sharedKnowledge';
import { SpawnRegistry, type SpawnedAgentInfo } from '../../spawnRegistry';
import { TokenAnalyzer } from '../../tokenAnalyzer';
import { TraceStore } from '../../traceStore';
import { WorktreeManager } from '../../worktreeManager';
import { NO_MCP_CLIENTS } from '../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../verifyApprovals';

const overJson = <T>(data: T): T => JSON.parse(JSON.stringify(data)) as T;

function createManagers(): SharedManagers {
  return {
    agents: new AgentStateManager(),
    metrics: new MetricsEngine(),
    plans: new PlanBoardManager(),
    messages: new MessageQueue(),
    locks: new LockManager(1000),
    roles: new RoleManager(),
    profiles: new AgentProfiler(),
    knowledge: new SharedKnowledgeStore(),
    sessions: new SessionStore(),
    heartbeats: new HeartbeatManager(),
    worktrees: new WorktreeManager(),
    budgets: new BudgetManager(),
    modelTiers: new ModelTierManager(),
    traces: new TraceStore(),
    tokens: new TokenAnalyzer(),
    costs: new CostTracker(),
    workers: new SpawnRegistry(),
    fileActivity: new FileActivityTracker(),
    hostMemory: new HostMemory(),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    medals: new StateHolder({ unlockedAchievements: [], achievementTiers: {}, achievementCounts: {} }),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
}

const event = (type: string, payload: Record<string, unknown> = {}): AgentEvent =>
  ({ id: 'e1', agentId: 'a1', agentName: 'One', agentType: 'claude-code', type, timestamp: 1000, payload }) as AgentEvent;

const PLAN = '# Plan\n- [ ] 1.1 First\n- [ ] 1.2 Second\n  - depends: 1.1';

/** One public change per manager. The type demands an entry for every manager. */
const CHANGES: { [K in keyof SharedManagers]: (manager: SharedManagers[K]) => unknown } = {
  agents: (m) => m.apply(event('agent.spawn', { cwd: '/repo' })),
  metrics: (m) => m.process(event('tool.call', { toolName: 'Read' })),
  plans: (m) => m.loadPlan(PLAN, '/repo/a.md', 'a1', '/repo'),
  messages: (m) => m.send('a1', 'One', 'a2', 'hello'),
  locks: (m) => m.setEnabled(true),
  roles: (m) => m.assignRole('tester', 'claude-code', 'a1'),
  profiles: (m) => m.recordTask({
    taskId: '1.1', planId: 'p1', agentId: 'a1', agentType: 'claude-code', agentName: 'One', role: 'tester',
    claimedAt: 995, completedAt: 1000, status: 'done', durationMs: 5,
    inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0.1, toolCalls: 1, errorCount: 0,
  }),
  knowledge: (m) => m.write('k', 'v', 'plan', 'One', 'a1', 'p1'),
  sessions: (m) => m.save('a1', '1.1', 's1'),
  heartbeats: (m) => m.beat('a1'),
  worktrees: (m) => {
    vi.spyOn(m as unknown as { execGit(): Promise<string> }, 'execGit').mockResolvedValue('');
    return m.create('a1', '1.1', '/repo');
  },
  budgets: (m) => m.setLimit('p1', 5),
  modelTiers: (m) => m.recordAttempt('haiku', 'tester', 'low', true, 0.1),
  traces: (m) => m.startSpan('task', 'build', 'a1', 'run'),
  tokens: (m) => m.onEvent(event('task.progress', { inputTokens: 5, outputTokens: 6 })),
  costs: (m) => m.record({ agentId: 'a1', sessionId: 'a1', source: 'agent-reported', costUsd: 1, timestamp: 1000 }),
  workers: (m) => m.trackAgent('w1', {
    agentId: 'w1', agentType: 'claude-code', terminalName: 'EH', spawnedAt: 1000,
  } as unknown as SpawnedAgentInfo),
  fileActivity: (m) => m.record({ filePath: 'a.ts', agentId: 'a1', agentName: 'One', action: 'edit', timestamp: 1000 }),
  hostMemory: (m) => m.transcripts.set('a1', { path: '/t.jsonl', bytes: 5 }),
  verifyApprovals: (m) => m.set({ always: [{ project: '/p', command: 'pnpm test' }], next: [] }),
  mcpClients: (m) => m.set({ programs: [{ id: 'p', kind: 'login', name: 'X', since: 1, lastUsed: null }], refused: [], allowed: [], ask: false }),
  medals: (m) => m.set({ unlockedAchievements: ['first'], achievementTiers: { first: 1 }, achievementCounts: { first: 3 } }),
  singularity: (m) => m.set({ planetsSwallowed: 2 }),
  signingToken: (m) => m.set('secret-token'),
};

const ALL = Object.keys(CHANGES) as Array<keyof SharedManagers>;

const change = <K extends keyof SharedManagers>(id: K, managers: SharedManagers): unknown => CHANGES[id](managers[id]);

/** A host and a replica that receives every change as JSON. */
function linked() {
  const host = createManagers();
  const replica = createManagers();
  const hostHub = new StateHub();
  const replicaHub = new StateHub();
  registerSharedSlices(hostHub, host);
  registerSharedSlices(replicaHub, replica);
  const sent: StateChange[] = [];
  hostHub.onFlush((changes) => {
    for (const c of overJson(changes)) {
      sent.push(c);
      expect(replicaHub.apply(c)).toBe('applied');
    }
  });
  const expectEqual = () => {
    hostHub.flush();
    expect(replicaHub.hasPending()).toBe(false);
    expect(replicaHub.snapshot()).toEqual(hostHub.snapshot());
  };
  return { host, replica, hostHub, replicaHub, sent, expectEqual };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('registerSharedSlices', () => {
  it('gives every manager a slice', () => {
    const managers = createManagers();
    const hub = new StateHub();
    registerSharedSlices(hub, managers);
    expect(Object.keys(hub.snapshot().slices).sort()).toEqual(Object.keys(managers).sort());
    expect(ALL.sort()).toEqual(Object.keys(managers).sort());
  });

  it('refuses a manager without a slice and a missing manager, before registering anything', () => {
    const hub = new StateHub();
    const extra = { ...createManagers(), extra: new SessionStore() };
    expect(() => registerSharedSlices(hub, extra)).toThrow('without a state slice: extra');
    const { locks: _locks, ...incomplete } = createManagers();
    expect(() => registerSharedSlices(hub, incomplete as SharedManagers)).toThrow('Missing shared manager: locks');
    expect(hub.snapshot().slices).toEqual({});
  });

  it.each(ALL)('sends a change of %s, and only that', async (id) => {
    const { host, replica, hostHub, sent, expectEqual } = linked();
    const before = JSON.stringify(hostHub.snapshot().slices[id]);
    await change(id, host);
    expectEqual();
    expect(sent.map((c) => c.sliceId)).toEqual([id]);
    expect(JSON.stringify(hostHub.snapshot().slices[id])).not.toBe(before);
    expect((replica[id] as { drainPatch?(): unknown }).drainPatch?.() ?? null).toBeNull();
  });

  it('keeps both sides equal when every manager changes, by changes and by a snapshot', async () => {
    const { host, hostHub, expectEqual } = linked();
    for (const id of ALL) await change(id, host);
    expectEqual();

    const late = new StateHub();
    const lateManagers = createManagers();
    registerSharedSlices(late, lateManagers);
    late.restore(overJson(hostHub.snapshot()));
    expect(late.hasPending()).toBe(false);
    expect(late.flush()).toEqual([]);
    expect(late.snapshot()).toEqual(hostHub.snapshot());
  });

  it('applies without listeners, timers or database writes in the replica', async () => {
    const { host, replica, hostHub } = linked();
    const store = { load: () => [], upsert: vi.fn(), delete: vi.fn() };
    replica.knowledge.attachStore(store as unknown as KnowledgeStore);
    const listener = vi.fn();
    for (const id of ALL) replica[id].onChange(listener);
    replica.messages.setOnIdentityChanged(listener);
    vi.useFakeTimers();

    for (const id of ALL) await change(id, host);
    hostHub.flush();

    expect(replica.knowledge.serializePlan('p1')).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a replica continue as host', async () => {
    const { host, replica, replicaHub, hostHub } = linked();
    for (const id of ALL) await change(id, host);
    hostHub.flush();
    replicaHub.beginEpoch(1);
    replica.plans.claimTask('1.1', 'a2');
    replica.messages.send('a2', 'Two', 'a1', 'again');
    const changes = replicaHub.flush();
    expect(changes.map((c) => c.sliceId)).toEqual(['plans', 'messages']);
    expect((changes[1].data as { messages: { added: unknown[] } }).messages.added).toHaveLength(1);
  });
});

describe('patches', () => {
  it('uses them only for managers that have both methods', () => {
    const managers = createManagers();
    const hub = new StateHub();
    const save = managers.sessions as SessionStore & { drainPatch?(): unknown; applyPatch?(patch: unknown): void };
    save.drainPatch = () => 'patch';
    registerSharedSlices(hub, managers);
    save.save('a1', '1.1', 's1');
    expect(hub.flush()).toMatchObject([{ kind: 'replace' }]);

    save.applyPatch = () => {};
    const patching = new StateHub();
    registerSharedSlices(patching, managers);
    save.save('a1', '1.1', 's2');
    expect(patching.flush()).toMatchObject([{ kind: 'patch', data: 'patch' }]);
  });
});

describe('plan slice', () => {
  const patchOf = (c: StateChange) => c.data as PlanBoardPatch;

  it('sends one board when one task changes', () => {
    const { host, hostHub, sent, expectEqual } = linked();
    for (const name of ['a', 'b', 'c']) host.plans.loadPlan(PLAN, `/repo/${name}.md`);
    hostHub.flush();
    sent.length = 0;
    host.plans.claimTask('1.1', 'a1', 'One', 'b');
    host.plans.updateTask('1.1', 'a1', 'in_progress', undefined, 'One', 'b');
    expectEqual();
    expect(sent).toHaveLength(1);
    expect(patchOf(sent[0]).set.map((b) => b.id)).toEqual(['b']);
    expect(patchOf(sent[0]).remove).toEqual([]);
  });

  it('sends the ID of a deleted plan, and the active plan', () => {
    const { host, replica, hostHub, sent, expectEqual } = linked();
    host.plans.loadPlan(PLAN, '/repo/a.md');
    host.plans.loadPlan(PLAN, '/repo/b.md');
    hostHub.flush();
    sent.length = 0;
    host.plans.deletePlan('b');
    expectEqual();
    expect(sent.map(patchOf)).toEqual([{ remove: ['b'], set: [], activePlanId: 'a' }]);
    expect(replica.plans.getPlan()?.id).toBe('a');
  });
});

describe('lock slice', () => {
  it('survives locks that expire while changes are sent', () => {
    vi.useFakeTimers({ now: 10_000 });
    const { host, hostHub, sent, expectEqual } = linked();
    host.locks.setEnabled(true);
    host.locks.acquire('/repo/a.ts', 'a1', 'One');
    hostHub.flush();
    sent.length = 0;
    let listened = 0;
    hostHub.onFlush(() => {
      listened++;
      host.locks.getActiveLocks();
      hostHub.flush();
    });

    vi.setSystemTime(20_000);
    host.sessions.save('a1', '1.1', 's1');
    expect(hostHub.flush()).toHaveLength(1);
    expect(hostHub.hasPending()).toBe(false);
    expect(sent.map((c) => c.sliceId)).toEqual(['sessions', 'locks']);
    expect(listened).toBe(2);
    expectEqual();
  });
});

describe('role slice', () => {
  it('replaces roles, keeps edits of built-in roles and shares nothing', () => {
    const source = new RoleManager();
    source.editRole('tester', { instructions: 'Changed' });
    source.addCustomRole({ id: 'x', name: 'X', description: '', skills: ['s'], instructions: '' });
    source.assignRole('x', null, 'a1');
    const data = source.serialize();
    expect(data.builtInEdits).toEqual([{ id: 'tester', instructions: 'Changed' }]);

    const target = new RoleManager();
    target.addCustomRole({ id: 'old', name: 'Old', description: '', skills: [], instructions: '' });
    target.editRole('planner', { name: 'Old name' });
    target.assignRole('old', null, 'a9');
    target.restore(data);
    expect(target.getAllRoles()).toEqual(source.getAllRoles());
    expect(target.getAllAssignments()).toEqual(source.getAllAssignments());

    data.customRoles[0].skills.push('leak');
    source.serialize().assignments[0].agentId = 'leak';
    expect(target.getSkillsForRole('x')).toEqual(['s']);
    expect(source.getAssignment('x')?.agentId).toBe('a1');
    expect(new RoleManager().getInstructionsForRole('tester')).not.toBe('Changed');
  });

  it('reads saved roles of older versions on top of the built-in ones', () => {
    const custom = { id: 'x', name: 'X', description: '', skills: [], instructions: '', builtIn: false };
    const roles = new RoleManager();
    const builtIn = roles.getAllRoles().length;
    roles.restore({ customRoles: [custom], assignments: [{ roleId: 'gone', agentType: null, agentId: null }] });
    expect(roles.getAllRoles()).toHaveLength(builtIn + 1);
    expect(roles.getAllAssignments()).toEqual([]);
    roles.restore({ customRoles: [{ id: 'y', name: 'Y' } as typeof custom] });
    expect(roles.getSkillsForRole('y')).toEqual([]);
    roles.restore(undefined);
    expect(roles.getAllRoles()).toHaveLength(builtIn);
  });
});

describe('StateHolder', () => {
  it('reports real changes only and hands out copies', () => {
    const holder = new StateHolder<{ n: number[] }>({ n: [] });
    const listener = vi.fn();
    holder.onChange(listener);
    holder.set({ n: [] });
    holder.get().n.push(1);
    holder.restore({ n: [2] });
    expect(listener).not.toHaveBeenCalled();
    expect(holder.serialize()).toEqual({ n: [2] });
    holder.set({ n: [3] });
    expect(listener).toHaveBeenCalledTimes(1);
    holder.restore(null);
    expect(holder.get()).toEqual({ n: [] });
  });

  it('does not show the signing token when it is logged', () => {
    const managers = createManagers();
    managers.signingToken.set('secret-token');
    expect(inspect(managers, { depth: 9, showHidden: true })).not.toContain('secret-token');
    expect(JSON.stringify(managers.signingToken)).not.toContain('secret-token');
  });

  it('keeps the state of a slice that an older state file does not have', () => {
    const managers = createManagers();
    const hub = new StateHub();
    registerSharedSlices(hub, managers);
    managers.signingToken.set('secret-token');
    hub.restore({ epoch: 1, seq: 0, slices: {} } satisfies SessionSnapshot);
    expect(managers.signingToken.get()).toBe('secret-token');
  });
});
