/**
 * Host services with fakes and a temporary folder: no real home folder, no port.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentStateManager, MetricsEngine, type AgentEvent } from '@event-horizon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { AgentProfiler } from '../agentProfiler';
import { BudgetManager } from '../budgetManager';
import { CostTracker } from '../costTracker';
import { FileReadCache } from '../fileReadCache';
import { HeartbeatManager } from '../heartbeatManager';
import { createHostServices, restoreSavedState, type HookSetup, type HostManagers, type HostServices } from '../hostServices';
import { KNOWLEDGE_MIGRATED_FLAG, LEGACY_KNOWLEDGE_KEY } from '../knowledgeStore';
import { LockManager } from '../lockManager';
import { FileActivityTracker } from '../mcpServer';
import { MessageQueue } from '../messageQueue';
import { ModelTierManager } from '../modelTierManager';
import { EventHorizonDB } from '../persistence';
import { PlanBoardManager } from '../planBoard';
import type { WatchHandle } from '../planFileWatcher';
import { RoleManager } from '../roleManager';
import { StateHolder } from '../session/slices';
import { readMedals, type SharedMessage } from '../session/webviewBus';
import { SessionStore } from '../sessionStore';
import { SharedKnowledgeStore, type KnowledgeEntry } from '../sharedKnowledge';
import { SpawnRegistry } from '../spawnRegistry';
import { TokenAnalyzer } from '../tokenAnalyzer';
import { TraceStore } from '../traceStore';

const FAKE_TIMERS = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const };
const PLAN = '# Plan\n- [ ] 1.1 First [role: implementer]\n- [ ] 1.2 Second\n';

let dir: string;
let services: HostServices | null;
/** File watchers and editor listeners that were created and not disposed. */
let open: Set<string>;
let nextHandle = 0;

function handle(kind: string): { dispose(): void } {
  const id = `${kind}-${nextHandle++}`;
  open.add(id);
  return { dispose: () => { open.delete(id); } };
}

function planFileHandle(): WatchHandle {
  return { onDidChange: () => {}, onDidCreate: () => {}, onDidDelete: () => {}, ...handle('plan-file') };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-host-'));
  services = null;
  open = new Set();
  const event = () => ({ dispose: () => {} });
  Object.assign(vscode.workspace, {
    onDidChangeConfiguration: () => handle('configuration'),
    onDidChangeWorkspaceFolders: () => handle('folders'),
    createFileSystemWatcher: () => ({ onDidChange: event, onDidCreate: event, onDidDelete: event, ...handle('instructions') }),
    findFiles: () => Promise.resolve([]),
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  await services?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function createManagers(): HostManagers {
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
    budgets: new BudgetManager(),
    modelTiers: new ModelTierManager(),
    traces: new TraceStore(),
    tokens: new TokenAnalyzer(),
    costs: new CostTracker(),
    workers: new SpawnRegistry(),
    fileActivity: new FileActivityTracker(),
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
  };
}

/** `state` is the globalState of the editor. Entries of an earlier version count as imported. */
function setup(state: Record<string, unknown> = {}, managers = createManagers()) {
  const saved = new Map<string, unknown>(Object.entries({ [KNOWLEDGE_MIGRATED_FLAG]: true, ...state }));
  const posted: SharedMessage[] = [];
  const events: AgentEvent[] = [];
  const broadcast = vi.fn();
  const setEventSearch = vi.fn();
  const hooks = {
    agents: [
      { type: 'claude-code' as const, isInstalled: async () => true, install: vi.fn(async () => {}) },
      { type: 'cursor' as const, isInstalled: async () => false, install: vi.fn(async () => {}) },
    ],
    writeLockScripts: vi.fn(async () => {}),
    writeSkills: vi.fn(async () => {}),
    findUnconfigured: vi.fn(async () => []),
    nudgeAgents: vi.fn(async () => {}),
  } satisfies HookSetup;
  const watchPlanFile = vi.fn(planFileHandle);
  const update = vi.fn((key: string, value: unknown) => {
    saved.set(key, value);
    return Promise.resolve();
  });
  const globalState = { get: <T>(key: string) => saved.get(key) as T | undefined, update } as Pick<vscode.Memento, 'get' | 'update'>;
  const created = createHostServices({
    managers,
    globalState,
    storageDir: dir,
    folders: () => [dir],
    bus: { isOpen: true, publish: (message) => { posted.push(message); }, sendEvent: (event) => { events.push(event); } },
    server: { broadcast, setEventSearch, setProjectGraph: vi.fn(), setGraphBridge: vi.fn() },
    fileReadCache: new FileReadCache(),
    hooks,
    watchPlanFile,
    readTelemetryBackup: async () => null,
  });
  services = created;
  return { services: created, managers, globalState, saved, posted, events, broadcast, setEventSearch, hooks, watchPlanFile, update };
}

let nextEvent = 0;
function event(type: AgentEvent['type'], payload: Record<string, unknown> = {}, agentId = 'claude-1'): AgentEvent {
  return { id: `ev-${nextEvent++}`, agentId, agentName: 'One', agentType: 'claude-code', type, timestamp: Date.now(), payload };
}

async function readDatabase<T>(read: (db: EventHorizonDB) => T): Promise<T> {
  const db = await EventHorizonDB.create(fs.readFileSync(path.join(dir, 'event-horizon.db')));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('start and stop', () => {
  it('leaves no timer, watcher or listener behind', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers } = setup();
    managers.plans.loadPlan(PLAN, path.join(dir, 'plan.md'), 'orchestrator', dir);
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '');

    for (let round = 0; round < 3; round++) {
      await services.start();
      services.onAgentEvent(event('agent.spawn', { transcriptPath }));
      managers.plans.claimTask('1.1', `claude-${round}`, 'One');
      managers.knowledge.write(`key-${round}`, 'value', 'workspace', 'One', 'claude-1');
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect([...open].map((id) => id.replace(/-\d+$/, '')).sort())
        .toEqual(['configuration', 'folders', 'folders', 'instructions', 'plan-file']);

      await services.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(open.size).toBe(0);
    }
  });

  it('processes an event once after start, stop and start', async () => {
    const { services, managers, events, broadcast } = setup();
    await services.start();
    await services.stop();
    await services.start();
    const call = event('tool.call', { toolName: 'Read' });
    services.onAgentEvent(call);

    expect(events.map((e) => e.id)).toEqual([call.id]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(managers.metrics.getMetrics('claude-1')?.toolCalls).toBe(1);
    await services.stop();
    expect(await readDatabase((db) => db.queryEvents().map((e) => e.id))).toEqual([call.id]);
  });

  it('ignores events and saves nothing while stopped', async () => {
    const { services, managers, events, update } = setup();
    services.onAgentEvent(event('agent.spawn'));
    managers.plans.loadPlan(PLAN, path.join(dir, 'plan.md'), 'orchestrator', dir);
    managers.plans.claimTask('1.1', 'claude-1', 'One');
    managers.roles.assignRole('tester', 'claude-code', 'claude-1');
    managers.messages.claimHandle('claude-1', dir, 'one', () => false);
    managers.knowledge.write('key', 'value', 'workspace', 'One', 'claude-1');

    expect(events).toEqual([]);
    expect(services.purgeStaleAgents()).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('can be stopped during the start, and started again during the stop', async () => {
    const { services, setEventSearch } = setup();
    const first = services.start();
    const stopped = services.stop();
    const second = services.start();
    await Promise.all([first, stopped, second]);
    expect(services.database).not.toBeNull();
    services.onAgentEvent(event('agent.spawn'));
    await services.stop();
    expect(services.database).toBeNull();
    expect(setEventSearch).toHaveBeenLastCalledWith(undefined);
    expect(await readDatabase((db) => db.getEventCount())).toBe(1);
  });

  it('starts after a start that failed halfway', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers, watchPlanFile, events } = setup();
    managers.plans.loadPlan(PLAN, path.join(dir, 'plan.md'), 'orchestrator', dir);
    watchPlanFile.mockImplementationOnce(() => { throw new Error('no watcher'); });
    await expect(services.start()).rejects.toThrow('no watcher');
    expect(vi.getTimerCount()).toBe(0);
    expect(open.size).toBe(0);

    await services.start();
    services.onAgentEvent(event('agent.spawn'));
    expect(events).toHaveLength(1);
  });
});

describe('saving', () => {
  it('saves before stop returns when nothing else runs', async () => {
    const { services } = setup();
    await services.start();
    services.onAgentEvent(event('agent.spawn'));
    const stopped = services.stop();
    expect(await readDatabase((db) => db.getEventCount())).toBe(1);
    await stopped;
  });

  it('waits for a running save and saves last', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services } = setup();
    await services.start();
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    let release = (): void => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const slow = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await released;
      return writeFile(...args);
    });
    services.onAgentEvent(event('agent.spawn'));
    vi.advanceTimersByTime(60_000);
    expect(slow).toHaveBeenCalledWith(path.join(dir, 'event-horizon.db'), expect.anything());

    services.onAgentEvent(event('tool.call', { toolName: 'Read' }));
    const stopped = services.stop();
    release();
    await stopped;
    expect(await readDatabase((db) => db.getEventCount())).toBe(2);
  });

  it('stores costs and telemetry again after a restart', async () => {
    const { services, managers } = setup();
    for (const [round, costUsd] of [1, 2].entries()) {
      await services.start();
      services.onStatusLine({ sessionId: `s${round}`, costUsd } as Parameters<HostServices['onStatusLine']>[0]);
      services.onOtlpMetrics([{
        metric: 'cost', sessionId: 'otel', value: costUsd, temporality: 'delta', startTimeMs: round, timeMs: Date.now(), attributes: {},
      }], '', '');
      await services.stop();
    }
    const totals = await readDatabase((db) => new Map(db.queryCostTotals().map((t) => [t.agentId, true])));
    expect([...totals.keys()].sort()).toEqual(['otel', 's0', 's1']);
    expect(managers.costs.ledger.totalForAgent('otel')).toBe(3);

    await services.start();
    expect(services.telemetry!.queryRollups().reduce((sum, row) => sum + row.costUsd, 0)).toBe(3);
  });

  it('converts the single plan of old versions once', async () => {
    const plans = new PlanBoardManager();
    const planBoard = plans.loadPlan(PLAN, 'inline');
    const { services, managers, globalState, saved } = setup({ planBoard });
    restoreSavedState(globalState, managers);
    expect(managers.plans.getAllPlans()).toHaveLength(1);
    expect(saved.has('planBoards')).toBe(false);
    await services.start();
    await services.stop();
    expect(saved.get('planBoards')).toHaveLength(1);
    expect(saved.get('planBoard')).toBeUndefined();
  });

  it('saves a deleted plan', async () => {
    const { services, managers, saved } = setup();
    const { id } = managers.plans.loadPlan(PLAN, 'inline', 'orchestrator', dir);
    await services.start();
    expect(managers.plans.deletePlan(id).success).toBe(true);
    await services.stop();
    expect(saved.get('planBoards')).toEqual([]);
  });
});

describe('tabs', () => {
  it('restores and saves medals and statistics', async () => {
    const { services, managers, globalState, saved } = setup({ medals: { unlockedAchievements: ['a'] }, singularityStats: { agentsSeen: 1 } });
    restoreSavedState(globalState, managers);
    expect(managers.medals.get()).toEqual({ unlockedAchievements: ['a'], achievementTiers: {}, achievementCounts: {} });
    await services.start();
    managers.medals.set({ unlockedAchievements: ['a', 'b'], achievementTiers: {}, achievementCounts: {} });
    managers.singularity.set({ agentsSeen: 2 });
    expect(saved.get('medals')).toMatchObject({ unlockedAchievements: ['a', 'b'] });
    expect(saved.get('singularityStats')).toEqual({ agentsSeen: 2 });
  });

  it('gives a new tab all periodic updates and open tabs only what has changed', async () => {
    const { services, managers, posted } = setup();
    await services.start();
    const types = ['traces-update', 'cost-insights-update', 'wormhole-update', 'heartbeat-update'];
    expect(services.periodicUpdates().map((m) => m.type)).toEqual(types);
    posted.length = 0;
    managers.heartbeats.beat('claude-1');
    expect(services.periodicUpdates().map((m) => m.type)).toEqual(types);
    expect(posted.map((m) => m.type)).toEqual(['heartbeat-update']);
  });
});

describe('knowledge', () => {
  const keys = (managers: HostManagers) => managers.knowledge.serializeWorkspace().map((e) => e.key).sort();
  const write = (managers: HostManagers, key: string) => managers.knowledge.write(key, 'value', 'workspace', 'One', 'claude-1');

  it('keeps changes made while stopped', async () => {
    const { services, managers } = setup();
    await services.start();
    write(managers, 'kept');
    write(managers, 'deleted');
    managers.knowledge.write('plan-note', 'value', 'plan', 'One', 'claude-1', 'p1');
    await services.stop();

    managers.knowledge.delete('deleted', 'workspace', 'user');
    write(managers, 'new');
    await services.start();
    expect(keys(managers)).toEqual(['kept', 'new']);
    expect(managers.knowledge.serializePlan('p1')).toHaveLength(1);
    await services.stop();
    expect(await readDatabase((db) => db.queryKnowledge().map((e) => e.key).sort())).toEqual(['kept', 'new', 'plan-note']);
  });

  it('follows the running session at a takeover, and the database otherwise', async () => {
    const first = setup();
    await first.services.start();
    write(first.managers, 'deleted-later');
    await first.services.stop();

    const other = setup();
    await other.services.start();
    expect(keys(other.managers)).toEqual(['deleted-later']);
    await other.services.stop();

    const successor = setup();
    write(successor.managers, 'of-the-session');
    await successor.services.start({ takeover: true });
    expect(keys(successor.managers)).toEqual(['of-the-session']);
  });

  it('imports old entries also at a takeover', async () => {
    const old: KnowledgeEntry = { key: 'old', value: 'v', scope: 'workspace', author: 'One', authorId: 'a', createdAt: 1, updatedAt: 1 };
    const { services, managers } = setup({ [KNOWLEDGE_MIGRATED_FLAG]: false, [LEGACY_KNOWLEDGE_KEY]: [old] });
    await services.start({ takeover: true });
    expect(keys(managers)).toEqual(['old']);
  });

  it('uses globalState when the database cannot be opened', async () => {
    const old: KnowledgeEntry = { key: 'old', value: 'v', scope: 'workspace', author: 'One', authorId: 'a', createdAt: 1, updatedAt: 1 };
    fs.writeFileSync(path.join(dir, 'event-horizon.db'), 'not a database');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { services, managers, saved } = setup({ [LEGACY_KNOWLEDGE_KEY]: [old] });
    await services.start();
    write(managers, 'new');
    expect(keys(managers)).toEqual(['new', 'old']);
    expect(saved.get(LEGACY_KNOWLEDGE_KEY)).toHaveLength(2);
    await services.stop();
    expect(fs.readFileSync(path.join(dir, 'event-horizon.db'), 'utf8')).toBe('not a database');
  });
});

describe('agents', () => {
  it('ends an agent once and keeps the payload of its last event', async () => {
    const { services, managers, events } = setup();
    await services.start();
    services.onAgentEvent(event('agent.spawn'));
    services.onAgentEvent(event('agent.terminate', { inputTokens: 7 }));
    services.onAgentEvent(event('agent.terminate'));
    expect(events.filter((e) => e.type === 'agent.terminate').map((e) => e.payload))
      .toEqual([expect.objectContaining({ inputTokens: 7, reason: 'session-end', lifecycle: true })]);
    expect(managers.agents.getAgent('claude-1')?.state).not.toBe('thinking');
  });

  it('does not stop a worker that was started long before the services', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers } = setup();
    managers.plans.loadPlan(PLAN, 'inline', 'orchestrator', dir);
    managers.plans.claimTask('1.1', 'worker', 'Worker');
    managers.workers.restore({
      agents: [['worker', { type: 'claude-code', terminalName: 'Worker', role: 'implementer', taskId: '1.1', spawnedAt: Date.now() - 3_600_000 }]],
      sessionToSpawn: [],
    });
    const stopWorker = vi.spyOn(managers.workers, 'stop').mockResolvedValue({} as never);
    await services.start({ takeover: true });
    vi.advanceTimersByTime(60_000);
    expect(stopWorker).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_000);
    expect(stopWorker).toHaveBeenCalledWith('worker');
  });
});

describe('hooks', () => {
  it('updates installed hooks at every start and looks for other agents once', async () => {
    const { services, hooks } = setup();
    await services.start({ takeover: true });
    await vi.waitFor(() => expect(hooks.nudgeAgents).toHaveBeenCalledTimes(1));
    expect(hooks.findUnconfigured).not.toHaveBeenCalled();
    for (let starts = 2; starts <= 3; starts++) {
      await services.stop();
      await services.start();
      await vi.waitFor(() => expect(hooks.nudgeAgents).toHaveBeenCalledTimes(starts));
    }
    expect(hooks.findUnconfigured).toHaveBeenCalledTimes(1);
    expect(hooks.agents[0].install).toHaveBeenCalledTimes(3);
    expect(hooks.agents[1].install).not.toHaveBeenCalled();
  });

  it('finishes the running step at a stop and begins no other', async () => {
    const { services, hooks } = setup();
    let finish = (): void => {};
    hooks.agents[0].install.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await services.start();
    await vi.waitFor(() => expect(hooks.agents[0].install).toHaveBeenCalled());
    let stopped = false;
    const stop = services.stop().then(() => { stopped = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    finish();
    await stop;
    expect(hooks.writeSkills).not.toHaveBeenCalled();
  });
});
