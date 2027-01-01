/**
 * Complete sessions of several windows in one process, each with its own copy
 * of all modules, a free port and a temporary common folder.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import type { AgentEvent } from '@event-horizon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REPORT_EVENT_PREFIX } from '../../hostMemory';
import { outboxDir } from '../../hookOutbox';
import { EventHorizonDB } from '../../persistence';
import { PlanBoardManager } from '../../planBoard';
import type { EventJournal } from '../../session/eventJournal';
import type { WebviewPayload } from '../../session/protocol';
import { completeGeneration, createGeneration, DATABASE_FILE, UNSAVED_FILE, useGeneration } from '../../session/stateStore';
import { NO_MCP_CLIENTS } from '../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../verifyApprovals';

// Above the deadlines of until(), whose errors say what was missing.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PLAN = '# Plan\n- [ ] 1.1 First\n- [ ] 1.2 Second\n';
const LARGE_BYTES = 200 * 1024 * 1024;

const cleanups: Array<() => unknown> = [];
let root: string;
let commonDir: string;
let port: number;
let messages: string[];
let nextEvent = 0;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-session-'));
  commonDir = path.join(root, 'common');
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  messages = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  cleanups.push(() => vi.restoreAllMocks());
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(condition: () => unknown, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

interface WindowOptions {
  /** Windows of one editor share its storage folder and globalState. */
  editor?: string;
  state?: Record<string, unknown>;
  /** Another common folder shows what this window alone writes there. */
  ownCommonDir?: string;
}

async function createWindow(windowId: string, { editor = windowId, state = {}, ownCommonDir = commonDir }: WindowOptions = {}) {
  vi.resetModules();
  const vscode = await import('vscode');
  const listener = () => ({ dispose: () => {} });
  Object.assign(vscode.workspace, {
    onDidChangeConfiguration: listener,
    onDidChangeWorkspaceFolders: listener,
    findFiles: () => Promise.resolve([]),
  });
  vi.spyOn(vscode.window, 'showErrorMessage').mockImplementation((text: string) => {
    messages.push(text);
    return Promise.resolve(undefined);
  });
  const core = await import('@event-horizon/core');
  const server = await import('../../eventServer');
  const { createHostServices } = await import('../../hostServices');
  const { HostMemory } = await import('../../hostMemory');
  const { CostTracker } = await import('../../costTracker');
  const { FileReadCache } = await import('../../fileReadCache');
  const { StateHolder } = await import('../../session/slices');
  const { WebviewBus, readMedals } = await import('../../session/webviewBus');
  const { SharedSession } = await import('../../session/session');
  const { collectLegacySource } = await import('../../session/legacyMerge');
  const { serveTabs } = await import('../../webviewProvider');

  const storageDir = path.join(root, editor);
  fs.mkdirSync(storageDir, { recursive: true });
  const folder = path.join(root, `folder-${windowId}`);
  fs.mkdirSync(folder, { recursive: true });
  const managers = {
    agents: new core.AgentStateManager(),
    metrics: new core.MetricsEngine(),
    plans: server.planBoardManager,
    messages: server.messageQueue,
    locks: server.lockManager,
    roles: server.roleManager,
    profiles: server.agentProfiler,
    knowledge: server.sharedKnowledge,
    sessions: server.sessionStore,
    heartbeats: server.heartbeatManager,
    worktrees: server.worktreeManager,
    budgets: server.budgetManager,
    modelTiers: server.modelTierManager,
    traces: server.traceStore,
    tokens: server.tokenAnalyzer,
    costs: new CostTracker(),
    workers: server.spawnRegistry,
    fileActivity: server.fileActivityTracker,
    hostMemory: new HostMemory(),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
  const shown: WebviewPayload[] = [];
  const update = vi.fn(() => Promise.resolve());
  const bus = new WebviewBus({ windowId, show: (message) => { shown.push(message); } });
  server.initMcpServer({ agentStateManager: managers.agents, metricsEngine: managers.metrics });
  const session = new SharedSession({
    window: { windowId, editorName: `Editor ${editor}`, extensionVersion: '3.5.0', folders: [folder] },
    commonDir: ownCommonDir,
    port,
    managers,
    bus,
    server,
    createServices: ({ journal, isHost }) => createHostServices({
      managers,
      globalState: { get: () => undefined, update } as never,
      isHost,
      journal,
      folders: () => [folder],
      bus,
      server: { broadcast: server.wsBroadcast, setEventSearch: () => {}, setProjectGraph: () => {}, setGraphBridge: () => {} },
      fileReadCache: new FileReadCache(),
      hooks: {
        agents: [], writeLockScripts: async () => {}, writeSkills: async () => {}, findUnconfigured: async () => [], nudgeAgents: async () => {},
      },
      watchPlanFile: () => ({ onDidChange: () => {}, onDidCreate: () => {}, onDidDelete: () => {}, dispose: () => {} }),
      readTelemetryBackup: async () => null,
    }),
    legacySource: () => collectLegacySource((key) => state[key], storageDir),
    applySettings: () => {},
    blockedRetryMs: 100,
    windowReturnMs: 500,
  });
  /** IDs of the workers that were started in this window, without any real program. */
  const startedWorkers: string[] = [];
  server.spawnRegistry.register({
    type: 'claude-code',
    isAvailable: async () => true,
    stop: async () => {},
    spawn: async (opts) => {
      const agentId = `worker-${windowId}-${startedWorkers.length + 1}`;
      startedWorkers.push(agentId);
      server.spawnRegistry.trackAgent(agentId, {
        type: 'claude-code', terminalName: agentId, terminal: vscode.window.createTerminal({ name: agentId }),
        role: 'worker', taskId: opts.taskId ?? '', spawnedAt: Date.now(),
        cwd: opts.cwd, planId: opts.planId, spawnedBy: opts.spawnedBy, request: opts.request,
      });
      return { agentId, type: 'claude-code', status: 'spawned', message: 'ok' };
    },
  });
  server.setMcpOnEvent(session.services.onAgentEvent);
  serveTabs(bus, managers, session.services);

  const window = {
    session, managers, server, bus, shown, update, storageDir, folder, startedWorkers,
    get role() { return session.coordinator.role; },
    async reaches(role: string) {
      await until(() => window.role === role, `${windowId} becomes ${role} (is ${window.role}, ${session.coordinator.blockedDetail})`);
      return window;
    },
    /** Waits until the databases are open and all offered data is merged. */
    async opened() {
      await until(() => session.services.database, `${windowId} opens the database`);
      return window;
    },
    /** Like the end of the process: no save, no goodbye, and nothing written afterwards. */
    crash() {
      const { coordinator } = session;
      (session as unknown as { accepting: boolean; mayMerge: boolean }).accepting = false;
      (session as unknown as { mayMerge: boolean }).mayMerge = false;
      coordinator.hostLink!.close();
      (coordinator as unknown as { port: null }).port = null;
      return server.stopEventServer();
    },
  };
  cleanups.push(() => session.stop());
  return window;
}
type Window = Awaited<ReturnType<typeof createWindow>>;

async function startHost(id = 'a', options?: WindowOptions): Promise<Window> {
  const window = await createWindow(id, options);
  window.session.start();
  return window.reaches('host');
}

async function startReplica(id = 'b', options?: WindowOptions): Promise<Window> {
  const window = await createWindow(id, options);
  window.session.start();
  return window.reaches('replica');
}

/** Changes and events of the host have reached the other windows. */
async function settled(host: Window, ...replicas: Window[]): Promise<void> {
  await host.session.coordinator.hostLink!.commit();
  const last = (window: Window): number => (window.session as unknown as { journal: EventJournal }).journal.last;
  await until(() => replicas.every((w) => w.role === 'replica' && last(w) === last(host)), 'the events reach all windows');
}

async function post(route: string, body: unknown, token: string, headers: Record<string, string> = {}): Promise<{ status: number; body: { access_token: string } }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : {} };
}

const tokenOf = (window: Window): string => window.managers.signingToken.get()!;

const agentEvent = (type: AgentEvent['type'], payload: Record<string, unknown> = {}, agentId = 'agent-1'): AgentEvent =>
  ({ id: `ev-${nextEvent++}`, agentId, agentName: 'One', agentType: 'claude-code', type, timestamp: Date.now(), payload });

const currentDir = (): string => path.join(commonDir, JSON.parse(fs.readFileSync(path.join(commonDir, 'current.json'), 'utf8')).generation);

/** Call it when all windows are closed: what the next window has, and again the one after it. */
async function afterRestart<T>(read: (window: Window, db: EventHorizonDB) => T): Promise<T> {
  const results: T[] = [];
  for (let round = 0; round < 2; round++) {
    const window = await (await startHost(`after-${round}`, { editor: 'a' })).opened();
    results.push(read(window, window.session.services.database!));
    await window.session.stop();
  }
  expect(results[1]).toEqual(results[0]);
  return results[0];
}

const storedEvents = (): Promise<string[]> =>
  afterRestart((_window, db) => db.queryEvents({ limit: 100_000 }).map((e) => e.id).sort());

const READ = { hook_event_name: 'PreToolUse', tool_name: 'Read', session_id: 'agent-1' };

function storeReport(id: string, route = 'claude', payload: object = { ...READ, cwd: root }): void {
  const dir = outboxDir(commonDir);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${id}.${route}.json`;
  fs.writeFileSync(path.join(dir, `${name}.tmp`), JSON.stringify(payload));
  fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
}

/** The time from `end`, which takes the port away from `old`, until `next` serves agents. */
async function measureTakeover(end: () => unknown, next: Window, token: string): Promise<number> {
  const from = performance.now();
  void end();
  await until(async () => {
    try {
      return (await post('/events', agentEvent('task.progress'), token)).status === 200;
    } catch {
      return false;
    }
  }, 'the next host serves agents');
  const ms = performance.now() - from;
  expect(next.role).toBe('host');
  return ms;
}

// ── Acceptance ──────────────────────────────────────────────────────────────

describe('a session of several windows', () => {
  it('lets a replica write neither a shared file nor globalState', async () => {
    const host = await (await startHost()).opened();
    const ownCommonDir = path.join(root, 'common-of-replica');
    fs.mkdirSync(ownCommonDir);
    fs.copyFileSync(path.join(commonDir, 'window.key'), path.join(ownCommonDir, 'window.key'));
    const written = new Set<string>();
    const watcher = fs.watch(ownCommonDir, (_type, name) => written.add(String(name)));
    cleanups.push(() => watcher.close());
    const replica = await startReplica('b', { ownCommonDir });

    // An action in the replica's tab and an event of its own, both on shared data.
    replica.bus.handleAction('b', { type: 'ready' });
    replica.bus.handleAction('b', { type: 'knowledge-add', key: 'note', value: 'v', scope: 'workspace' });
    replica.session.reportEvent(agentEvent('agent.spawn'));
    await until(() => replica.managers.knowledge.serializeWorkspace().length === 1, 'the note comes back');
    await until(() => replica.managers.agents.getAllAgents().length === 1, 'the agent comes back');
    expect(host.managers.knowledge.serializeWorkspace()).toHaveLength(1);

    await replica.session.stop();
    expect(fs.readdirSync(ownCommonDir)).toEqual(['window.key']);
    // macOS also reports the watched folder itself, by its name.
    expect([...written].filter((name) => name !== 'window.key' && name !== path.basename(ownCommonDir))).toEqual([]);
    expect(fs.readdirSync(replica.storageDir)).toEqual([]);
    expect(replica.update).not.toHaveBeenCalled();
  });

  it('accepts an access token of the first host in the next one', async () => {
    const host = await startHost();
    const replica = await startReplica();
    expect(tokenOf(replica)).toBe(tokenOf(host));
    const { body } = await post('/oauth/token', { grant_type: 'client_credentials', client_id: 'x', client_secret: tokenOf(host) }, '');
    const list = () => post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, body.access_token);
    expect((await list()).status).toBe(200);
    await host.session.stop();
    await replica.reaches('host');
    expect((await list()).status).toBe(200);
    expect((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong')).status).toBe(401);
  });

  it('has a claim in every replica before the agent gets its answer', async () => {
    const host = await startHost();
    const replicas = [await startReplica('b'), await startReplica('c')];
    host.managers.plans.loadPlan(PLAN, 'inline', 'orchestrator', root);
    const { body } = await post('/oauth/token', { grant_type: 'client_credentials', client_id: 'x', client_secret: tokenOf(host) }, '');

    // The replicas are asked while the answer is on its way, not after it has been read.
    const original = http.ServerResponse.prototype.end;
    const assignees: unknown[] = [];
    vi.spyOn(http.ServerResponse.prototype, 'end').mockImplementation(function (this: http.ServerResponse, ...args: never[]) {
      if (this.req?.url === '/mcp') assignees.push(...replicas.map((r) => r.managers.plans.getPlan()?.tasks[0].assignee));
      return original.apply(this, args as never);
    } as never);
    const answer = await post('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'eh_claim_task', arguments: { task_id: '1.1', agent_id: 'agent-1', agent_name: 'One' } },
    }, body.access_token);
    expect(answer.status).toBe(200);
    expect(assignees).toEqual(['agent-1', 'agent-1']);
  });

  it('processes reports made while no window held the port once, after the takeover', async () => {
    const host = await (await startHost()).opened();
    const replica = await startReplica();
    // This one was delivered, but its hook did not get the answer and stored it too.
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', session_id: 'agent-1', cwd: root };
    await post('/claude', payload, tokenOf(host), { 'X-EH-Report-Id': 'report-delivered' });
    await settled(host, replica);
    const ended = host.crash();
    storeReport('report-delivered');
    storeReport('report-in-the-gap');
    await ended;
    await replica.reaches('host');
    await until(() => fs.readdirSync(outboxDir(commonDir)).length === 0, 'the reports are read');
    expect(replica.managers.metrics.getMetrics('agent-1')?.toolCalls).toBe(2);
    storeReport('report-late');
    await until(() => replica.managers.metrics.getMetrics('agent-1')?.toolCalls === 3, 'a later report is read');

    await replica.opened();
    await replica.session.stop();
    expect(await storedEvents()).toEqual(['delivered', 'in-the-gap', 'late'].map((id) => `${REPORT_EVENT_PREFIX}report-${id}`));
  });

  /** A report with costs, and the plan whose budget they count for. */
  async function costlyReport(host: Window) {
    const { id: planId } = host.managers.plans.loadPlan(PLAN, 'inline', 'orchestrator', root);
    host.managers.plans.claimTask('1.1', 'agent-1', 'One');
    await host.session.coordinator.hostLink!.commit();
    const payload = {
      event: 'message.updated', sessionId: 'agent-1', cwd: root,
      payload: { properties: { info: { id: 'message-1', role: 'assistant', cost: 2, tokens: { input: 10, output: 5 } } } },
    };
    const expectOnce = async (next: Window) => {
      await next.reaches('host');
      await until(() => fs.readdirSync(outboxDir(commonDir)).length === 0, 'the report is read');
      expect(next.managers.hostMemory.reports.keys()).toEqual([`${REPORT_EVENT_PREFIX}report-1`]);
      expect(next.managers.costs.grandTotal()).toBe(2);
      expect(next.managers.budgets.getRemaining(planId).spent).toBe(2);
      await next.opened();
      await next.session.stop();
      expect(await storedEvents()).toEqual([`${REPORT_EVENT_PREFIX}report-1`]);
    };
    return { payload, expectOnce, send: () => post('/opencode', payload, tokenOf(host), { 'X-EH-Report-Id': 'report-1' }) };
  }

  it.each([
    ['before another window has it', false],
    ['after another window has it', true],
  ])('processes a report once when the host ends without an answer, %s', async (_when, confirmed) => {
    const host = await startHost();
    const replica = await startReplica();
    const report = await costlyReport(host);
    host.server.setCommitBarrier(async () => {
      if (confirmed) await host.session.coordinator.hostLink!.commit();
      void host.crash();
    });
    await expect(report.send()).rejects.toThrow();
    expect(replica.managers.costs.grandTotal()).toBe(confirmed ? 2 : 0);
    storeReport('report-1', 'opencode', report.payload);
    await report.expectOnce(replica);
  });

  it('keeps a report when the host ends right after the answer', async () => {
    const host = await startHost();
    const report = await costlyReport(host);
    // It has just joined and may not have the journal yet.
    const replica = await startReplica();
    expect((await report.send()).status).toBe(200);
    void host.crash();
    fs.mkdirSync(outboxDir(commonDir), { recursive: true });
    await report.expectOnce(replica);
  });

  it('answers a burst of reports in time with five other windows', async () => {
    const host = await (await startHost()).opened();
    for (const id of ['b', 'c', 'd', 'e', 'f']) await startReplica(id);
    await settled(host);
    const link = host.session.coordinator.hostLink!;
    let commits = 0;
    const commit = link.commit.bind(link);
    vi.spyOn(link, 'commit').mockImplementation((...args) => { commits++; return commit(...args); });
    const measure = async (count: number, intervalMs: number) => {
      const times: number[] = [];
      const from = performance.now();
      commits = 0;
      await Promise.all(Array.from({ length: count }, async (_, i) => {
        await new Promise((resolve) => setTimeout(resolve, i * intervalMs));
        const sent = performance.now();
        const answer = await post('/claude', { ...READ, cwd: root }, tokenOf(host), { 'X-EH-Report-Id': `report-${nextEvent++}` });
        times.push(performance.now() - sent);
        expect(answer.status).toBe(200);
      }));
      times.sort((a, b) => a - b);
      const at = (part: number) => times[Math.floor((times.length - 1) * part)].toFixed(1);
      return { slowest: times.at(-1)!, text: `median ${at(0.5)}, 95% ${at(0.95)}, slowest ${at(1)} ms; ${commits} commits in ${Math.round(performance.now() - from)} ms` };
    };
    const confirm = () => (host.session as unknown as { confirm(l: typeof link): Promise<void> }).confirm(link);
    for (const [name, barrier] of [['without', null], ['with', confirm]] as const) {
      host.server.setCommitBarrier(barrier);
      console.info(`idle ${name} confirmation: ${(await measure(10, 100)).text}`);
      for (const [kind, intervalMs] of [['190 in a second', 5], ['190 at once', 0]] as const) {
        await new Promise((resolve) => setTimeout(resolve, 1000)); // the rate limit counts per second
        const burst = await measure(190, intervalMs);
        console.info(`${kind} ${name} confirmation: ${burst.text}`);
        // The hooks give up after 1.5 seconds.
        expect(burst.slowest).toBeLessThan(1000);
      }
    }
  });

  it.each(['crash', 'close'] as const)('stores every event once over several hosts after a %s', async (end) => {
    const ids: string[] = [];
    const send = async (window: Window, count: number) => {
      for (let i = 0; i < count; i++) {
        const event = agentEvent(ids.length === 0 ? 'agent.spawn' : 'tool.call', { toolName: 'Read' });
        ids.push(event.id);
        expect((await post('/events', event, tokenOf(window))).status).toBe(200);
      }
    };
    const windows = [await startHost('a'), await startReplica('b'), await startReplica('c')];
    let open = [...windows];
    while (open.length > 0) {
      await until(() => open.some((w) => w.role === 'host'), 'a next host');
      const host = open.find((w) => w.role === 'host')!;
      // Partly before this host has opened the database.
      await send(host, 5);
      await host.opened();
      await send(host, 5);
      await settled(host, ...open.filter((w) => w !== host));
      expect(host.managers.metrics.getMetrics('agent-1')?.toolCalls).toBe(ids.length - 1);
      open = open.filter((w) => w !== host);
      if (open.length === 0 || end === 'close') await host.session.stop();
      else await host.crash();
    }
    expect(await storedEvents()).toEqual(ids.sort());
    expect(await afterRestart((_window, db) => db.getSessions())).toEqual([expect.objectContaining({ agentId: 'agent-1', cwd: expect.any(String) })]);
  });

  it('keeps its events when all windows close at the same time', async () => {
    const windows = [await startHost('a'), await startReplica('b'), await startReplica('c')];
    await windows[0].opened();
    const event = agentEvent('agent.spawn');
    await post('/events', event, tokenOf(windows[0]));
    await Promise.all(windows.map((w) => w.session.stop()));
    const next = await (await startHost('d')).opened();
    expect(next.managers.agents.getAllAgents()).toHaveLength(1);
    await next.session.stop();
    expect(await storedEvents()).toEqual([event.id]);
  });

  it('runs commands of a replica in the host', async () => {
    const host = await (await startHost()).opened();
    const replica = await createWindow('b');
    for (const window of [host, replica]) window.session.handle('name', () => window.session.coordinator.role);
    await expect(replica.session.request('name')).rejects.toThrow('not connected');
    replica.session.start();
    await replica.reaches('replica');
    // Registered after the link was created, so only the next host offers it.
    await host.session.stop();
    await replica.reaches('host');
    const third = await startReplica('c');
    expect(await third.session.request('name')).toBe('host');
    expect(await replica.session.request('name')).toBe('host');
  });

  it('knows the folders of all windows', async () => {
    const host = await startHost();
    const replica = await startReplica();
    for (const window of [host, replica]) {
      await until(() => window.session.registry.all().length === 2, 'both windows');
      expect(window.session.registry.allFolders().sort()).toEqual([host.folder, replica.folder].sort());
    }
    replica.session.setFolders(['/other']);
    await until(() => host.session.registry.allFolders().includes('/other'), 'the new folder');
    await replica.session.stop();
    await until(() => host.session.registry.all().length === 1, 'the window has left');
  });
});

// ── Workers ─────────────────────────────────────────────────────────────────

describe('workers', () => {
  async function callTool(window: Window, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { body } = await post('/oauth/token', { grant_type: 'client_credentials', client_id: 'x', client_secret: tokenOf(window) }, '');
    const answer = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, body.access_token);
    const { result } = answer.body as unknown as { result: { content: Array<{ text: string }> } };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  const loadPlan = (host: Window): string => host.managers.plans.loadPlan(PLAN, 'inline', 'orchestrator', host.folder).id;
  const spawnArgs = (planId: string, cwd: string, taskId = '1.1') =>
    ({ agent_id: 'orchestrator', agent_type: 'claude-code', prompt: 'go', plan_id: planId, task_id: taskId, cwd });
  const listed = (window: Window): string[] => [...window.managers.workers.getSpawnedAgents().keys()];
  const taskOf = (window: Window, planId: string, id = '1.1') => window.managers.plans.getPlan(planId)!.tasks.find((t) => t.id === id)!;

  it('starts in the window of its project and is stopped from the host', async () => {
    const host = await startHost();
    const replica = await startReplica();
    const planId = loadPlan(host);
    expect(await callTool(host, 'eh_spawn_agent', spawnArgs(planId, replica.folder))).toMatchObject({ status: 'spawned', agentId: 'worker-b-1' });
    expect([host.startedWorkers, replica.startedWorkers]).toEqual([[], ['worker-b-1']]);
    for (const window of [host, replica]) expect(window.managers.workers.getSpawnedAgent('worker-b-1')).toMatchObject({ windowId: 'b' });
    await callTool(host, 'eh_spawn_agent', spawnArgs(planId, host.folder, '1.2'));
    expect(listed(host)).toEqual(['worker-b-1', 'worker-a-1']);

    expect(await callTool(host, 'eh_stop_agent', { agent_id: 'orchestrator', target_agent_id: 'worker-b-1' })).toMatchObject({ stopped: true });
    expect(replica.managers.workers.getTerminal('worker-b-1')).toBeUndefined();
    await callTool(host, 'eh_spawn_agent', spawnArgs(planId, replica.folder));
    expect(await callTool(host, 'eh_stop_all_workers', { agent_id: 'orchestrator' })).toMatchObject({ stopped: 2, stubborn: [] });
    expect([listed(host), listed(replica)]).toEqual([[], []]);
  });

  it.each(['close', 'crash'] as const)('keeps its task when the host changes by a %s, and those of the closed window are released', async (end) => {
    const host = await startHost();
    const replicas = [await startReplica('b'), await startReplica('c')];
    const planId = loadPlan(host);
    await callTool(host, 'eh_spawn_agent', spawnArgs(planId, replicas[0].folder));
    await callTool(host, 'eh_spawn_agent', spawnArgs(planId, host.folder, '1.2'));
    await callTool(host, 'eh_claim_task', { agent_id: 'worker-b-1', task_id: '1.1', plan_id: planId });
    // A session with an ID of its own, as Claude Code has.
    await callTool(host, 'eh_claim_task', { agent_id: 'session-a', task_id: '1.2', plan_id: planId });
    host.managers.locks.setEnabled(true);
    host.managers.locks.acquire('/file', 'session-a', 'A');
    await settled(host, ...replicas);
    await (end === 'close' ? host.session.stop() : host.crash());

    await until(() => replicas.some((w) => w.role === 'host'), 'another window takes over');
    const next = replicas.find((w) => w.role === 'host')!;
    expect(taskOf(next, planId, '1.2').assignee).toBe('session-a');
    await until(() => !listed(next).includes('worker-a-1'), 'the worker of the closed window ends');
    expect(taskOf(next, planId, '1.2')).toMatchObject({ status: 'pending', assignee: null });
    expect(next.managers.locks.getActiveLocks()).toEqual([]);
    expect(next.managers.messages.getUnread('orchestrator', { kind: 'system' }).messages.filter((m) => JSON.stringify(m).includes('can be claimed again: 1.2'))).toHaveLength(1);
    expect(await callTool(next, 'eh_claim_task', { agent_id: 'agent-2', task_id: '1.2', plan_id: planId })).toMatchObject({ claimed: true });

    expect(listed(next)).toEqual(['worker-b-1']);
    expect(taskOf(next, planId)).toMatchObject({ status: 'claimed', assignee: 'worker-b-1' });
    expect(await callTool(next, 'eh_stop_agent', { agent_id: 'orchestrator', target_agent_id: 'worker-b-1' })).toMatchObject({ stopped: true });
    expect(replicas[0].managers.workers.getTerminal('worker-b-1')).toBeUndefined();
  });

  it.each([
    ['before another window knows the worker', false],
    ['after the other windows know it', true],
  ])('is not started twice when the host ends without an answer, %s', async (_when, confirmed) => {
    const host = await startHost();
    const replicas = [await startReplica('b'), await startReplica('c')];
    const planId = loadPlan(host);
    await settled(host, ...replicas);
    const args = spawnArgs(planId, replicas[0].folder);
    host.server.setCommitBarrier(async () => {
      if (confirmed) await host.session.coordinator.hostLink!.commit();
      void host.crash();
    });
    await expect(callTool(host, 'eh_spawn_agent', args)).rejects.toThrow();
    await until(() => replicas.some((w) => w.role === 'host'), 'another window takes over');
    const next = replicas.find((w) => w.role === 'host')!;
    expect(await callTool(next, 'eh_spawn_agent', args)).toMatchObject({ status: 'spawned', agentId: 'worker-b-1' });
    expect(listed(next)).toEqual(['worker-b-1']);
    expect(replicas.flatMap((w) => w.startedWorkers)).toEqual(['worker-b-1']);
  });
});

// ── Token ───────────────────────────────────────────────────────────────────

describe('the token of an earlier version', () => {
  const OLD = 'a'.repeat(48);
  const status = async (token: string): Promise<number> => (await post('/events', agentEvent('agent.spawn'), token)).status;

  async function sessionWithOldToken(): Promise<void> {
    const window = await startHost('old');
    window.managers.signingToken.set(OLD);
    await window.session.stop();
  }

  it('is renewed once by the first host, and all windows have the new one', async () => {
    await sessionWithOldToken();
    const host = await startHost('a', { editor: 'old' });
    const token = tokenOf(host);
    expect(token).not.toBe(OLD);
    expect([await status(OLD), await status(token)]).toEqual([401, 200]);
    const replica = await startReplica('b');
    expect([tokenOf(replica), replica.server.getAuthToken()]).toEqual([token, token]);

    // Neither a takeover nor a later start renews it again.
    await host.session.stop();
    await replica.reaches('host');
    expect([tokenOf(replica), await status(token)]).toEqual([token, 200]);
    await replica.session.stop();
    for (const id of ['c', 'd']) {
      const next = await startHost(id, { editor: 'old' });
      expect([tokenOf(next), next.server.getAuthToken()]).toEqual([token, token]);
      await next.session.stop();
    }
  });

  it('reaches a replica that joins while the first host starts', async () => {
    await sessionWithOldToken();
    const windows = [await createWindow('a', { editor: 'old' }), await createWindow('b', { editor: 'old' })];
    for (const window of windows) window.session.start();
    await until(() => windows.map((w) => w.role).sort().join() === 'host,replica', 'one host and one replica');
    const token = tokenOf(windows.find((w) => w.role === 'host')!);
    expect(token).not.toBe(OLD);
    await until(() => windows.every((w) => tokenOf(w) === token && w.server.getAuthToken() === token), 'the new token everywhere');
  });

  it('is not renewed by a takeover, whose agents use it', async () => {
    const host = await startHost('a');
    const replica = await startReplica('b');
    host.managers.signingToken.set(OLD);
    await settled(host, replica);
    await until(() => tokenOf(replica) === OLD, 'the old token in the replica');
    await host.session.stop();
    await replica.reaches('host');
    expect([tokenOf(replica), await status(OLD)]).toEqual([OLD, 200]);
  });
});

// ── Old data ────────────────────────────────────────────────────────────────

describe('old data of the editors', () => {
  const tokenFrom = (name: string): string => Buffer.from(name.padEnd(24, '.')).toString('hex');

  async function oldEditor(name: string): Promise<WindowOptions> {
    const plans = new PlanBoardManager();
    plans.loadPlan(`# Plan of ${name}\n- [ ] 1.1 Old task\n`, `${name}.md`, 'orchestrator', root);
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const db = await EventHorizonDB.create();
    db.insertEvent({ ...agentEvent('agent.spawn', {}, `agent-${name}`), id: `old-${name}` });
    fs.writeFileSync(path.join(dir, DATABASE_FILE), db.save());
    db.close();
    return { editor: name, state: { planBoards: plans.serialize(), eventServerToken: tokenFrom(name) } };
  }

  const planNames = (window: Window) => window.managers.plans.getAllPlans().map((p) => p.name).sort();

  it('has the plans of the first editor and a new token before it serves agents, and its history later', async () => {
    const editor = await oldEditor('one');
    const oldFile = path.join(root, 'one', DATABASE_FILE);
    const before = fs.readFileSync(oldFile);
    const window = await createWindow('a', editor);
    const atServing: string[][] = [];
    const setServing = vi.fn((value: boolean) => {
      if (value) atServing.push([...planNames(window), window.server.getAuthToken()!]);
      window.server.setServing(value);
    });
    (window.session as unknown as { options: { server: object } }).options.server = { ...window.server, setServing };
    window.session.start();
    await window.reaches('host');
    expect(atServing).toEqual([['Plan of one', tokenOf(window)]]);
    expect(tokenOf(window)).toMatch(/^eh2_[0-9a-f]{48}$/);

    await until(() => path.basename(currentDir()) === 'generation-2', 'the old data is merged');
    await window.session.stop();
    expect(await storedEvents()).toEqual(['old-one']);
    expect(fs.readFileSync(oldFile).equals(before)).toBe(true);

    // A second start adds nothing again.
    const again = await (await startHost('again', editor)).opened();
    expect(planNames(again)).toEqual(['Plan of one']);
    expect(path.basename(currentDir())).toBe('generation-2');
  });

  it('adds the data of an editor that joins later', async () => {
    const host = await startHost('a', await oldEditor('one'));
    await until(() => path.basename(currentDir()) === 'generation-2', 'the data of the first editor');
    host.bus.handleAction('a', { type: 'ready' });
    host.shown.length = 0;
    await post('/events', agentEvent('agent.spawn'), tokenOf(host));
    const replica = await startReplica('b', await oldEditor('two'));
    await until(() => planNames(host).length === 2, 'the plan of the second editor');
    await until(() => planNames(replica).length === 2, 'the plan in the replica');
    expect(tokenOf(replica)).toBe(tokenOf(host));
    expect(tokenOf(host)).toMatch(/^eh2_/);
    await until(() => JSON.stringify(host.shown).includes('Plan of two'), 'the plan in the open tab');
    await host.session.stop();
    await (await replica.reaches('host')).opened();
    await replica.session.stop();
    expect((await storedEvents()).filter((id) => id.startsWith('old-'))).toEqual(['old-one', 'old-two']);
    expect(await storedEvents()).toHaveLength(3);
    expect(JSON.parse(fs.readFileSync(path.join(currentDir(), 'merged-sources.json'), 'utf8'))).toHaveLength(2);
  });
});

// ── Problems ────────────────────────────────────────────────────────────────

describe('problems', () => {
  it('serves agents without a database that it cannot open, and leaves the file alone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = await (await startHost('a')).opened();
    await first.session.stop();
    const file = path.join(currentDir(), DATABASE_FILE);
    fs.writeFileSync(file, 'damaged');

    const host = await startHost('b', { editor: 'a' });
    const event = agentEvent('agent.spawn');
    expect((await post('/events', event, tokenOf(host))).status).toBe(200);
    await until(() => messages.length > 0, 'a message');
    expect(messages).toEqual([expect.stringContaining('the saved history could not be read')]);
    await host.session.stop();
    expect(fs.readFileSync(file, 'utf8')).toBe('damaged');
    expect(fs.readFileSync(path.join(currentDir(), UNSAVED_FILE), 'utf8')).toContain(event.id);
  });

  it('does not become host when the shared folder is damaged, and recovers', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await (await startHost('a')).session.stop();
    const sources = path.join(currentDir(), 'merged-sources.json');
    const good = fs.readFileSync(sources);
    fs.writeFileSync(sources, '{');
    const window = await createWindow('b');
    window.bus.handleAction('b', { type: 'ready' });
    window.session.start();
    await window.reaches('blocked');
    expect(window.session.coordinator.blockedDetail).toContain('The shared data could not be opened');
    fs.writeFileSync(sources, good);
    await window.reaches('host');
    expect(window.shown.map((m) => m.type)).toContain('init-state');
  });

  it('serves its own tab while another program has the port', async () => {
    const other = http.createServer((_req, res) => res.end('hello'));
    await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => other.close(resolve)));
    const window = await createWindow('a');
    window.session.start();
    await window.reaches('blocked');
    expect(window.session.coordinator.blockedReason).toBe('other-program');
    window.bus.handleAction('a', { type: 'ready' });
    expect(window.shown.map((m) => m.type)).toContain('init-medals');
    await new Promise<void>((resolve) => {
      other.close(() => resolve());
      other.closeAllConnections();
    });
    await window.reaches('host');
  });
});

// ── Time ────────────────────────────────────────────────────────────────────

describe('with a large database', () => {
  async function createLargeDatabase(): Promise<void> {
    fs.mkdirSync(commonDir, { recursive: true });
    const created = await createGeneration(commonDir);
    const db = await EventHorizonDB.create();
    // Distinct words of few letters, so that the search index stays small.
    const filler = 'x'.repeat(50_000);
    db.atomically(() => {
      for (let i = 0; i * filler.length < LARGE_BYTES; i++) {
        db.insertEvent({ ...agentEvent('tool.call', { filler }), id: `large-${i}`, timestamp: Date.now() - 1000 });
      }
    });
    fs.writeFileSync(path.join(created.dir, DATABASE_FILE), db.save());
    db.close();
    useGeneration(commonDir, await completeGeneration(created, []));
  }

  it.each(['crash', 'close'] as const)('is taken over in less than a second after a %s', async (end) => {
    await createLargeDatabase();
    const file = path.join(currentDir(), DATABASE_FILE);
    expect(fs.statSync(file).size).toBeGreaterThan(LARGE_BYTES * 0.9);
    const host = await (await startHost('a')).opened();
    const replica = await startReplica('b');
    const event = agentEvent('agent.spawn', { costUsd: 3 });
    await post('/events', event, tokenOf(host));
    host.managers.costs.record({ agentId: 'agent-1', sessionId: 'agent-1', source: 'agent-reported', costUsd: 3, timestamp: Date.now() });
    // Merging the own editor has changed the folder.
    await until(() => path.basename(currentDir()) === 'generation-3', 'both editors are merged');
    await settled(host, replica);

    const ms = await measureTakeover(end === 'crash' ? host.crash : () => host.session.stop(), replica, tokenOf(replica));
    console.info(`takeover after a ${end}: ${Math.round(ms)} ms`);
    expect(replica.managers.costs.grandTotal()).toBe(3);
    expect(ms).toBeLessThan(1000);

    let slowest = 0;
    await Promise.all([replica.opened(), (async () => {
      while (!replica.session.services.database) {
        const sent = performance.now();
        await post('/events', agentEvent('task.progress'), tokenOf(replica));
        slowest = Math.max(slowest, performance.now() - sent);
      }
    })()]);
    console.info(`slowest answer while the database opens: ${Math.round(slowest)} ms`);
    await replica.session.stop();
    expect((await storedEvents()).filter((id) => id === event.id)).toHaveLength(1);
  });

  it('closes the only window fast, and the next one has everything once', async () => {
    await createLargeDatabase();
    const cost = { agentId: 'agent-1', sessionId: 'agent-1', source: 'agent-reported' as const };
    const ids: string[] = [];
    const times: number[] = [];
    for (let round = 1; round <= 3; round++) {
      const host = await (await startHost(`a${round}`, { editor: 'a' })).opened();
      await until(() => path.basename(currentDir()) === 'generation-2', 'the editor is merged');
      const event = agentEvent(round === 1 ? 'agent.spawn' : 'tool.call');
      ids.push(event.id);
      expect((await post('/events', event, tokenOf(host))).status).toBe(200);
      host.managers.costs.record({ ...cost, costUsd: round, timestamp: Date.now() });
      host.managers.knowledge.write(`note-${round}`, 'v', 'workspace', 'One', 'agent-1');

      const file = path.join(currentDir(), DATABASE_FILE);
      const before = fs.statSync(file);
      expect(before.size).toBeGreaterThan(LARGE_BYTES * 0.9);
      const from = performance.now();
      await host.session.stop();
      times.push(performance.now() - from);
      expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
    }
    const text = `close of the only window: ${times.map(Math.round).join(', ')} ms`;
    console.info(text);
    // One slow round on a busy computer does not count.
    expect([...times].sort((a, b) => a - b)[1], text).toBeLessThan(1000);

    const saved = await afterRestart(({ managers }, db) => ({
      events: db.queryEvents({ limit: 100_000 }).map((e) => e.id).filter((id) => !id.startsWith('large-')).sort(),
      sessions: db.getSessions().length,
      costs: db.queryCostTotals().map((total) => total.costUsd),
      shownCosts: managers.costs.grandTotal(),
      knowledge: db.queryKnowledge().map((row) => row.key).sort(),
      all: db.getEventCount(),
    }));
    expect(saved).toEqual({
      events: [...ids].sort(), sessions: 1, costs: [3], shownCosts: 3, knowledge: ['note-1', 'note-2', 'note-3'],
      all: ids.length + Math.ceil(LARGE_BYTES / 50_000),
    });
  });
});
