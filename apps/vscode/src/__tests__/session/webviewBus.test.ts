/**
 * The tabs of several windows. Windows are simulated in one process and
 * connected with real links on a free port.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo, Socket } from 'net';
import * as path from 'path';
import { AgentStateManager, MetricsEngine, type AgentEvent } from '@event-horizon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { AgentProfiler } from '../../agentProfiler';
import { BudgetManager } from '../../budgetManager';
import { CostTracker } from '../../costTracker';
import { HeartbeatManager } from '../../heartbeatManager';
import { HostMemory } from '../../hostMemory';
import { LockManager } from '../../lockManager';
import { FileActivityTracker } from '../../mcpServer';
import { MessageQueue } from '../../messageQueue';
import { ModelTierManager } from '../../modelTierManager';
import { PlanBoardManager } from '../../planBoard';
import { ProjectGraphLifecycle } from '../../projectGraph/lifecycle';
import { RoleManager } from '../../roleManager';
import { HostLink, LINK_SERVER_OPTIONS } from '../../session/hostLink';
import type { LinkMessage, WebviewPayload, WindowInfo } from '../../session/protocol';
import { ReplicaLink } from '../../session/replicaLink';
import { StateHolder, registerSharedSlices, type SharedManagers } from '../../session/slices';
import { StateHub } from '../../session/stateHub';
import { MESSAGE_SCOPE, WebviewBus, combineMedals, combineSingularity, readMedals } from '../../session/webviewBus';
import { SessionStore } from '../../sessionStore';
import { SharedKnowledgeStore } from '../../sharedKnowledge';
import { SpawnRegistry } from '../../spawnRegistry';
import { TokenAnalyzer } from '../../tokenAnalyzer';
import { TraceStore } from '../../traceStore';
import { serveTabs } from '../../webviewProvider';
import { WorktreeManager } from '../../worktreeManager';
import { createKey, NO_MCP_CLIENTS } from '../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../verifyApprovals';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const KEY = Buffer.alloc(32, 1);
const PLAN = '# Plan\n- [ ] 1.1 First\n- [ ] 1.2 Second\n';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const until = (condition: () => boolean, what: string) =>
  vi.waitFor(() => { if (!condition()) throw new Error(`Missing: ${what}`); }, { timeout: 5000, interval: 2 });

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
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
}

const info = (windowId: string): WindowInfo => ({ windowId, editorName: 'Editor', extensionVersion: '3.5.0', folders: [] });

function createWindow(windowId: string) {
  const shown: WebviewPayload[] = [];
  const managers = createManagers();
  const hub = new StateHub();
  registerSharedSlices(hub, managers);
  const bus = new WebviewBus({ windowId, show: (message) => { shown.push(message); } });
  serveTabs(bus, managers, {
    database: null,
    databaseProblem: 'The saved history is not available.',
    periodicUpdates: () => [{ type: 'traces-update', spans: [], aggregate: {} }],
    graphs: new ProjectGraphLifecycle(),
    projectRootFor: (cwd: string | undefined) => cwd,
    projectOfWindow: async () => null,
    openProjects: async () => [path.resolve('/work/alpha')],
    onProjectsChange: () => {},
  });
  const act = (message: WebviewPayload) => bus.handleAction(windowId, message);
  return {
    windowId, shown, managers, hub, bus, act,
    openTab: () => act({ type: 'ready' }),
    types: () => shown.map((m) => m.type),
    last: (type: string) => shown.filter((m) => m.type === type).at(-1),
    count: (type: string) => shown.filter((m) => m.type === type).length,
  };
}
type Window = ReturnType<typeof createWindow>;

async function becomeHost(window: Window, epoch: number): Promise<{ link: HostLink; url: string; close(): void }> {
  window.hub.beginEpoch(epoch);
  const link = new HostLink({ hub: window.hub, key: KEY, window: info(window.windowId) });
  const sockets = new WebSocketServer(LINK_SERVER_OPTIONS);
  const server = http.createServer();
  const connections = new Set<Socket>();
  server.on('connection', (socket: Socket) => connections.add(socket));
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => link.accept(ws, req.socket)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  link.open();
  window.bus.setTransport({ role: 'host', link });
  const close = () => {
    link.close();
    server.close();
    for (const socket of connections) socket.destroy();
  };
  cleanups.push(close);
  return { link, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/session`, close };
}

async function join(window: Window, url: string): Promise<ReplicaLink> {
  const link = new ReplicaLink(window.hub);
  cleanups.push(() => link.close());
  expect(await link.connect(url, KEY, info(window.windowId))).toBe('joined');
  window.bus.setTransport({ role: 'replica', link });
  return link;
}

const event = (id: string): AgentEvent =>
  ({ id, agentId: 'a1', agentName: 'One', agentType: 'claude-code', type: 'tool.call', timestamp: 1, payload: {} });

/** A host and two replicas with open tabs that have their first content. */
async function createSession() {
  const [host, one, two] = [createWindow('host'), createWindow('one'), createWindow('two')];
  const { link, url, close } = await becomeHost(host, 1);
  const links = [await join(one, url), await join(two, url)];
  for (const window of [host, one, two]) {
    window.openTab();
    // Sent last, apart from the answer that reads files.
    await until(() => window.count('traces-update') === 1 && window.count('connected-agents') === 1, 'first content');
  }
  const clear = () => { for (const window of [host, one, two]) window.shown.length = 0; };
  clear();
  return { host, one, two, all: [host, one, two], link, links, close, clear };
}

describe('tabs of several windows', () => {
  it('get each update once', async () => {
    const { host, all } = await createSession();
    const plan = host.managers.plans.loadPlan(PLAN, 'inline', 'boss', '/work');
    host.managers.knowledge.write('note', 'value', 'workspace', 'One', 'a1');
    host.bus.publish({ type: 'budget-exceeded', planId: plan.id });
    for (const window of all) {
      await until(() => window.count('budget-exceeded') === 1, 'the last update');
      expect(window.count('plans-update')).toBe(1);
      // Once for the plan and once for the entry.
      expect(window.count('knowledge-update')).toBe(2);
      expect((window.last('knowledge-update')!.workspace as Array<{ key: string }>).map((e) => e.key)).toEqual(['note']);
    }
    // The replicated state must not publish it a second time.
    for (const window of all.slice(1)) {
      await until(() => window.managers.plans.getPlan(plan.id) !== null, 'the replicated plan');
      expect(window.count('plans-update')).toBe(1);
    }
  });

  it('answers only the asking tab, and runs its action once in the host', async () => {
    const { host, one, two, all } = await createSession();
    const write = all.map((window) => vi.spyOn(window.managers.knowledge, 'write'));
    one.act({ type: 'request-roles' });
    one.act({ type: 'knowledge-add', key: 'k', value: 'v', scope: 'workspace' });
    for (const window of all) await until(() => window.count('knowledge-update') === 1, 'the new entry');
    expect(all.map((window) => window.count('roles-update'))).toEqual([0, 1, 0]);
    expect(write.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0]);
    expect(host.managers.knowledge.read('k')).toHaveLength(1);
    await until(() => two.managers.knowledge.read('k').length === 1, 'the replicated entry');
  });

  it('list the allowed verify commands, and take one back', async () => {
    const { host, two, all } = await createSession();
    const project = path.resolve('/work/alpha');
    host.managers.verifyApprovals.set({ always: [{ project, command: 'pnpm test\u202e' }, { project, command: 'pnpm lint' }], next: [] });
    for (const window of all) {
      await until(() => window.count('verify-approvals-update') === 1, 'the list');
      expect((window.last('verify-approvals-update')!.approvals as Array<{ shown: string }>)[0].shown).toContain('pnpm test<U+202E>');
    }
    two.act({ type: 'verify-approval-remove', project, command: 'pnpm test\u202e' });
    for (const window of all) {
      await until(() => window.count('verify-approvals-update') === 2, 'the shorter list');
      expect(window.last('verify-approvals-update')!.approvals).toMatchObject([{ project, command: 'pnpm lint' }]);
    }
    two.openTab();
    await until(() => two.count('verify-approvals-update') === 3, 'the list in a new tab');
  });

  it('list the programs with access, and remove one', async () => {
    const { host, two, all } = await createSession();
    const { mcpClients } = host.managers;
    const key = createKey(mcpClients, 'one');
    createKey(mcpClients, 'two');
    for (const window of all) {
      await until(() => (window.last('mcp-clients-update')?.clients as unknown[] | undefined)?.length === 2, 'both programs');
      expect(window.last('mcp-clients-update')).toMatchObject({ ask: true, clients: [{ name: 'one', kind: 'key' }, { name: 'two' }] });
      expect(JSON.stringify(window.last('mcp-clients-update'))).not.toMatch(/hash/);
      // The key itself is nowhere in the shared state.
      expect(JSON.stringify(window.managers.mcpClients.serialize())).not.toContain(key);
    }
    two.act({ type: 'mcp-client-remove', id: mcpClients.get().programs[0].id });
    two.act({ type: 'mcp-clients-ask', ask: false });
    for (const window of all) {
      await until(() => window.last('mcp-clients-update')!.ask === false, 'the change');
      expect(window.last('mcp-clients-update')!.clients).toMatchObject([{ name: 'two' }]);
    }
  });

  it('change in all of them when one assigns an entry, and only that one gets the result', async () => {
    const { host, one, two, all } = await createSession();
    const project = path.resolve('/work/alpha');
    host.managers.knowledge.write('note', 'value', 'workspace', 'user', 'user');
    for (const window of all) await until(() => window.count('knowledge-update') === 1, 'the entry');

    one.act({ type: 'knowledge-assign', key: 'note', target: project, from: 'unassigned' });
    for (const window of all) {
      await until(() => window.count('knowledge-update') === 2, 'the assigned entry');
      expect(window.last('knowledge-update')!.workspace).toMatchObject([{ key: 'note', assignment: 'project', projectRoot: project }]);
    }
    await until(() => one.count('knowledge-assign-result') === 1, 'the result');
    expect(one.last('knowledge-assign-result')).toMatchObject({ key: 'note', target: project, result: 'assigned' });

    two.act({ type: 'knowledge-assign', key: 'note', target: 'all', from: 'unassigned' });
    await until(() => two.count('knowledge-assign-result') === 1, 'the refusal');
    expect(two.last('knowledge-assign-result')!.result).toBe('not-found');
    host.managers.knowledge.write('note', 'other', 'workspace', 'user', 'user');
    two.act({ type: 'knowledge-assign', key: 'note', target: project, from: 'unassigned' });
    await until(() => two.count('knowledge-assign-result') === 2, 'the second refusal');
    expect(two.last('knowledge-assign-result')!.result).toBe('key-exists');
    expect(all.map((window) => window.count('knowledge-assign-result'))).toEqual([0, 1, 2]);
  });

  it('show the knowledge of the plan chosen in each of them', async () => {
    const { host, one, two } = await createSession();
    const first = host.managers.plans.loadPlan(PLAN, 'inline', 'boss', '/work');
    const second = host.managers.plans.loadPlan(PLAN.replace('# Plan', '# Other'), 'inline', 'boss', '/work');
    one.act({ type: 'request-plan', planId: first.id });
    two.act({ type: 'request-plan', planId: second.id });
    await until(() => one.count('plan-update') + two.count('plan-update') === 2, 'the chosen plans');
    one.act({ type: 'knowledge-add', key: 'of-first', value: 'v', scope: 'plan' });
    const planKeys = (window: Window) => (window.last('knowledge-update')?.plan as Array<{ key: string }> | undefined)?.map((e) => e.key);
    await until(() => planKeys(one)?.[0] === 'of-first', 'the entry');
    expect(host.managers.knowledge.getAllEntries(first.id).plan).toHaveLength(1);
    expect(planKeys(two)).toEqual([]);
  });

  it('get all content when they open later, without waiting events', async () => {
    const host = createWindow('host');
    host.managers.plans.restore([new PlanBoardManager().loadPlan(PLAN, 'inline', 'boss', '/work')]);
    host.managers.medals.restore({ unlockedAchievements: ['m'], achievementTiers: {}, achievementCounts: {} });
    const { url } = await becomeHost(host, 1);
    const late = createWindow('late');
    await join(late, url);
    expect(host.bus.isOpen).toBe(false);
    host.openTab();
    host.bus.sendEvent(event('before'));

    late.openTab();
    await until(() => late.count('traces-update') === 1 && late.count('connected-agents') === 1, 'first content');
    expect(late.types()).toEqual(expect.arrayContaining([
      'cost-totals', 'graph-stats-update', 'init-medals', 'knowledge-update', 'orchestrator-update', 'roles-update', 'plans-update',
    ]));
    await until(() => late.count('knowledge-projects') === 1, 'the open projects');
    expect(late.last('knowledge-projects')).toMatchObject({ current: null, projects: [path.resolve('/work/alpha')] });
    expect(late.last('init-medals')!.unlockedAchievements).toEqual(['m']);
    expect(late.last('plans-update')!.plans).toHaveLength(1);
    expect(host.count('events-batch')).toBe(1);

    host.bus.sendEvent(event('after'));
    await until(() => late.count('events-batch') === 1, 'the next events');
    expect((late.last('events-batch')!.events as AgentEvent[]).map((e) => e.id)).toEqual(['after']);
  });

  it('count as open until they or their windows close', async () => {
    const host = createWindow('host');
    const { url } = await becomeHost(host, 1);
    const [one, two] = [createWindow('one'), createWindow('two')];
    await join(one, url);
    const link = await join(two, url);
    one.openTab();
    await until(() => host.bus.isOpen, 'the first tab');
    one.act({ type: 'tab-closed' });
    await until(() => !host.bus.isOpen, 'the closed tab');
    two.openTab();
    await until(() => host.bus.isOpen, 'the second tab');
    link.close();
    await until(() => !host.bus.isOpen, 'the closed window');
  });

  it('are up to date after a takeover, and lose no action in between', async () => {
    const { host, one, two, links, close, clear } = await createSession();
    const { id } = host.managers.plans.loadPlan(PLAN, 'inline', 'boss', '/work');
    two.act({ type: 'request-plan', planId: id });
    await until(() => two.count('plan-update') === 1, 'the chosen plan');
    await until(() => one.managers.plans.getPlan(id) !== null, 'the replicated plan');

    const disconnected = Promise.all(links.map((link) => new Promise<void>((resolve) => { link.onClosed(resolve); })));
    close();
    await disconnected;
    two.act({ type: 'knowledge-add', key: 'late', value: 'v', scope: 'plan' });
    // As if the old host had not been able to show its last change.
    one.managers.plans.claimTask('1.1', 'worker', 'Worker', id);
    clear();
    const next = await becomeHost(one, 2);
    expect(one.count('init-state')).toBe(1);
    await join(two, next.url);
    await until(() => two.count('knowledge-update') === 2, 'the entry of the closed session');
    expect(two.count('event-history')).toBe(0);
    for (const window of [one, two]) {
      const { tasks } = window.last('plans-update')!.activePlan as { tasks: Array<{ assigneeId: string }> };
      expect(tasks[0].assigneeId).toBe('worker');
    }
    expect(one.managers.knowledge.getAllEntries(id).plan.map((e) => e.key)).toEqual(['late']);
  });

  it('clears what no longer exists when the host changes', () => {
    const window = createWindow('w');
    window.openTab();
    expect(window.count('init-state')).toBe(0);
    window.bus.setTransport(null);
    expect(window.last('init-state')!.agents).toEqual([]);
    expect(window.last('plans-update')).toMatchObject({ plans: [], activePlan: { loaded: false } });
  });
});

describe('messages over the link', () => {
  it('refuses actions of a window, unknown types and damaged fields', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const host = createWindow('host');
    const windowAction = vi.fn();
    host.bus.onWindowAction(windowAction);
    let receive = (_windowId: string, _message: LinkMessage): void => {};
    host.bus.setTransport({
      role: 'host',
      link: { sendTo: () => true, onWindowChange: () => () => {}, onMessage: (listener) => { receive = listener; return () => {}; } },
    });
    const before = JSON.stringify(host.hub.snapshot().slices);
    const messages: WebviewPayload[] = [
      { type: 'open-skill-file', filePath: '/x' },
      { type: 'persist-settings' },
      { type: 'unknown' },
      { type: 'toString' },
      { type: 'knowledge-add', key: 1, value: {}, scope: 'workspace' },
      { type: 'knowledge-add', key: 'k', value: 'v', scope: 'other' },
      { type: 'create-role', role: { id: 'r' } },
      { type: 'edit-role' },
      { type: 'assign-role', roleId: 'none', agentType: 'x' },
      { type: 'persist-medals', unlockedAchievements: 'x', achievementTiers: [1], achievementCounts: { a: 'b' } },
      { type: 'persist-singularity', stats: 5 },
      { type: 'spawn-worker', agentType: 1 },
    ];
    for (const message of messages) expect(() => receive('other', { type: 'action', message })).not.toThrow();
    expect(windowAction).not.toHaveBeenCalled();
    expect(JSON.stringify(host.hub.snapshot().slices)).toBe(before);
  });

  it('shows only shared content of the host, and only in an open tab', () => {
    const replica = createWindow('replica');
    let receive = (_message: LinkMessage): void => {};
    const send = vi.fn(() => true);
    replica.bus.setTransport({ role: 'replica', link: { send, onMessage: (listener) => { receive = listener; return () => {}; } } });
    receive({ type: 'webview', message: { type: 'plans-update' } });
    replica.openTab();
    receive({ type: 'webview', message: { type: 'init-settings' } });
    receive({ type: 'webview', message: { type: 'unknown' } });
    receive({ type: 'webview', message: { type: 'plans-update' } });
    expect(replica.types()).toEqual(['plans-update']);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'action', message: { type: 'ready' } });
  });

  it('carries agent events in batches', () => {
    vi.useFakeTimers();
    const host = createWindow('host');
    const sendTo = vi.fn((_windowId: string, _message: LinkMessage) => true);
    host.bus.setTransport({ role: 'host', link: { sendTo, onWindowChange: () => () => {}, onMessage: () => () => {} } });
    host.bus.handleAction('other', { type: 'ready' });
    sendTo.mockClear();
    for (let i = 0; i < 20; i++) host.bus.sendEvent(event(`e${i}`));
    expect(sendTo).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    const batches = sendTo.mock.calls.map(([, m]) => (m as { message: WebviewPayload }).message).filter((m) => m.type === 'events-batch');
    expect(batches).toHaveLength(1);
    expect(batches[0].events).toHaveLength(20);
  });
});

describe('a window without a link', () => {
  it('serves its own tab', async () => {
    const window = createWindow('only');
    window.openTab();
    window.shown.length = 0;
    window.act({ type: 'knowledge-add', key: 'k', value: 'v', scope: 'workspace' });
    await until(() => window.count('knowledge-update') > 0, 'the new entry');
    expect(window.count('knowledge-update')).toBe(1);
  });

  it('does not send a tab its own medals back', () => {
    const window = createWindow('only');
    window.openTab();
    window.act({ type: 'persist-medals', unlockedAchievements: ['a'], achievementTiers: { a: 1 }, achievementCounts: { a: 9 } });
    expect(window.count('init-medals')).toBe(1);
    expect(window.managers.medals.get().achievementCounts).toEqual({ a: 9 });
  });
});

describe('medals and statistics', () => {
  it('combines medals of several tabs and shows new ones in all', async () => {
    const { host, one, two, all } = await createSession();
    one.act({ type: 'persist-medals', unlockedAchievements: ['a', 'b'], achievementTiers: { b: 2 }, achievementCounts: { b: 30 } });
    await until(() => two.count('init-medals') === 1, 'the medals of the other tab');
    two.act({ type: 'persist-medals', unlockedAchievements: ['b', 'c'], achievementTiers: { b: 1, c: 0 }, achievementCounts: { b: 40, c: 1 } });
    const combined = { unlockedAchievements: ['a', 'b', 'c'], achievementTiers: { b: 2, c: 0 }, achievementCounts: { b: 40, c: 1 } };
    for (const window of all) await until(() => (window.last('init-medals')?.unlockedAchievements as string[] | undefined)?.length === 3, 'all medals');
    for (const window of all) expect(window.last('init-medals')).toEqual({ type: 'init-medals', ...combined });
    expect(host.managers.medals.get()).toEqual(combined);
    expect(one.count('init-medals')).toBe(1);
  });

  it('keeps the highest values', () => {
    const a = { unlockedAchievements: ['x'], achievementTiers: { x: 1 }, achievementCounts: { x: 5 } };
    expect(combineMedals(a, readMedals({ unlockedAchievements: ['y', 'y', 3], achievementTiers: { x: 0 }, achievementCounts: { x: 7, y: null } })))
      .toEqual({ unlockedAchievements: ['x', 'y'], achievementTiers: { x: 1 }, achievementCounts: { x: 7 } });
    expect(combineSingularity({ agentsSeen: 5, totalTokens: 90, firstEventAt: 200 }, { agentsSeen: 3, totalTokens: 10, firstEventAt: 100 }))
      .toEqual({ agentsSeen: 5, totalTokens: 10, firstEventAt: 100 });
    expect(combineSingularity(null, 'x')).toBeNull();
  });
});

describe('MESSAGE_SCOPE', () => {
  const root = path.resolve(__dirname, '../../..');

  function sources(dir: string): Array<[string, string]> {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): Array<[string, string]> => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name.startsWith('__') ? [] : sources(file);
      return /\.tsx?$/.test(entry.name) ? [[file, fs.readFileSync(file, 'utf8')]] : [];
    });
  }
  const collect = (text: string, patterns: RegExp[]) => patterns.flatMap((p) => [...text.matchAll(p)].map((m) => m[1]));
  const TYPE = "'([\\w-]+)'";
  const extension = sources(path.join(root, 'src'));
  const tab = sources(path.join(root, 'webview'));

  it('contains every message type', () => {
    const found = new Set([
      ...tab.flatMap(([, text]) => collect(text, [
        new RegExp(`postMessage\\(\\{\\s*type: ${TYPE}`, 'g'),
        new RegExp(`msg\\??\\.type [!=]== ${TYPE}`, 'g'),
      ])),
      ...extension.flatMap(([, text]) => collect(text, [
        new RegExp(`(?:postMessage|postToWebview|bus\\.\\w+|handleAction|reply|show|sendToHost|postIfChanged)\\((?:[\\w.]+, )?\\{\\s*type: ${TYPE}`, 'g'),
      ])),
      ...extension.filter(([file]) => file.endsWith('webviewProvider.ts')).flatMap(([, text]) => collect(text, [
        new RegExp(`\\{ type: ${TYPE}`, 'g'),
        new RegExp(`^\\s*type: ${TYPE}`, 'gm'),
        new RegExp(`(?:case|\\.type ===) ${TYPE}`, 'g'),
      ])),
    ]);
    // One of each kind, so that a pattern that finds nothing is noticed.
    for (const type of ['persist-settings', 'spawn-agent', 'init-medals', 'cost-totals', 'focus-agent', 'toggle-view', 'plans-update', 'spawn-worker', 'open-universe']) {
      expect(found).toContain(type);
    }
    expect([...found].filter((type) => !Object.hasOwn(MESSAGE_SCOPE, type))).toEqual([]);
    expect(Object.keys(MESSAGE_SCOPE).filter((type) => !found.has(type) && type !== 'events-batch')).toEqual([]);
  });

  it('has a handler for every action of a tab', () => {
    const provider = extension.find(([file]) => file.endsWith('webviewProvider.ts'))![1];
    const handled = (from: string) => collect(provider.slice(provider.indexOf(from)).split(/\n {2}\}\);/)[0], [/case '([\w-]+)':/g]);
    const sent = tab.flatMap(([, text]) => collect(text, [new RegExp(`postMessage\\(\\{\\s*type: ${TYPE}`, 'g')]));
    const byScope = { host: handled('bus.onHostAction('), window: handled('bus.onWindowAction(') };
    for (const type of new Set(sent)) expect(byScope[MESSAGE_SCOPE[type as keyof typeof MESSAGE_SCOPE]], type).toContain(type);
  });

  it('is not bypassed: only one place writes to the tab', () => {
    const direct = extension.filter(([, text]) => /webview\??\.postMessage\(/.test(text)).map(([file]) => path.basename(file));
    expect(direct).toEqual(['webviewProvider.ts']);
    expect(extension.find(([file]) => file.endsWith('webviewProvider.ts'))![1].match(/webview\??\.postMessage\(/g)).toHaveLength(1);
  });
});
