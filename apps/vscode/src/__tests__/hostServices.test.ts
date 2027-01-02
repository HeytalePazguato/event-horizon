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
import { HostMemory } from '../hostMemory';
import { createHostServices, type HookSetup, type HostManagers, type HostServices } from '../hostServices';
import { WindowRegistry } from '../session/windowRegistry';
import { LockManager } from '../lockManager';
import { FileActivityTracker } from '../mcpServer';
import { MessageQueue } from '../messageQueue';
import { ModelTierManager } from '../modelTierManager';
import { EventHorizonDB } from '../persistence';
import { PlanBoardManager } from '../planBoard';
import type { WatchHandle } from '../planFileWatcher';
import { RoleManager } from '../roleManager';
import { EventJournal } from '../session/eventJournal';
import { StateHolder } from '../session/slices';
import { DATABASE_FILE, TELEMETRY_FILE, UNSAVED_FILE } from '../session/stateStore';
import { readMedals, type SharedMessage } from '../session/webviewBus';
import { SessionStore } from '../sessionStore';
import { SharedKnowledgeStore } from '../sharedKnowledge';
import { SpawnRegistry } from '../spawnRegistry';
import { TokenAnalyzer } from '../tokenAnalyzer';
import { TraceStore } from '../traceStore';
import { NO_MCP_CLIENTS } from '../mcpClients';
import { NO_VERIFY_APPROVALS } from '../verifyApprovals';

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
  // A plan is stored with its real path.
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-host-')));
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
    hostMemory: new HostMemory(),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
  };
}

/** A window with the state in `managers`. Without the port it may not write shared files. */
function setup(managers = createManagers(), journal = new EventJournal(), windows?: WindowRegistry) {
  const port = { held: true };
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
  const update = vi.fn((_key: string, _value: unknown) => Promise.resolve());
  const globalState = { get: () => undefined, update } as Pick<vscode.Memento, 'get' | 'update'>;
  const created = createHostServices({
    managers,
    globalState,
    isHost: () => port.held,
    journal,
    folders: () => windows?.allFolders() ?? [dir],
    windows,
    bus: { isOpen: true, publish: (message) => { posted.push(message); }, sendEvent: (event) => { events.push(event); } },
    server: { broadcast, setEventSearch, setProjectGraph: vi.fn(), setGraphBridge: vi.fn() },
    fileReadCache: new FileReadCache(),
    hooks,
    watchPlanFile,
    readTelemetryBackup: async () => null,
  });
  services = created;
  return { services: created, managers, journal, port, posted, events, broadcast, setEventSearch, hooks, watchPlanFile, update };
}

let nextEvent = 0;
function event(type: AgentEvent['type'], payload: Record<string, unknown> = {}, agentId = 'claude-1'): AgentEvent {
  return { id: `ev-${nextEvent++}`, agentId, agentName: 'One', agentType: 'claude-code', type, timestamp: Date.now(), payload };
}

/** The same state in another window, as after a takeover or a restart. */
function successorOf(managers: HostManagers) {
  const next = createManagers();
  for (const id of ['agents', 'metrics', 'costs', 'knowledge', 'hostMemory'] as const) {
    (next[id] as { restore(data: unknown): void }).restore(JSON.parse(JSON.stringify(managers[id].serialize())));
  }
  return setup(next);
}

/** What the database contains after the next start with the state of `managers`, and again after one more. */
async function afterRestart<T>(managers: HostManagers, read: (db: EventHorizonDB) => T): Promise<T> {
  const results: T[] = [];
  for (let round = 0; round < 2; round++) {
    const next = successorOf(managers);
    await next.services.start({ dir });
    results.push(read(next.services.database!));
    await next.services.stop();
    managers = next.managers;
  }
  expect(results[1]).toEqual(results[0]);
  return results[0];
}

const unsavedEvents = (): unknown[] => JSON.parse(fs.readFileSync(path.join(dir, UNSAVED_FILE), 'utf8'));

/** Like the save that runs every minute. */
const saveDatabase = (services: HostServices): void => fs.writeFileSync(path.join(dir, DATABASE_FILE), services.database!.exportCopy());

async function readDatabase<T>(read: (db: EventHorizonDB) => T): Promise<T> {
  const db = await EventHorizonDB.create(fs.readFileSync(path.join(dir, 'event-horizon.db')));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('agents in the tab', () => {
  it('does not count the temporary session of `claude --resume`', async () => {
    const { services, managers, events } = setup();
    await services.start({ dir });
    services.onAgentEvent(event('message.receive', { cwd: dir }, 'temporary'));
    services.onAgentEvent(event('agent.spawn', { cwd: dir, startSource: 'resume' }, 'resumed'));
    services.onAgentEvent(event('message.receive', { cwd: dir }, 'resumed'));
    expect(managers.agents.getAllAgents().map((a) => a.id)).toEqual(['resumed']);
    expect(events.map((e) => e.agentId)).toEqual(['resumed', 'resumed']);
  });

  it('names an agent after its project while it works in a subfolder', async () => {
    const { services, managers, events } = setup();
    await services.start({ dir });
    const sub = path.join(dir, 'apps', 'vscode');
    services.onAgentEvent(event('agent.spawn', { cwd: sub }));
    expect(events[0].payload.cwd).toBe(dir);
    expect(managers.agents.getAgent('claude-1')?.cwd).toBe(sub);
  });
});

describe('start and stop', () => {
  it('leaves no timer, watcher or listener behind', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers } = setup();
    managers.plans.loadPlan(PLAN, path.join(dir, 'plan.md'), 'orchestrator', dir);
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '');

    for (let round = 0; round < 3; round++) {
      await services.start({ dir });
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
    await services.start({ dir });
    await services.stop();
    await services.start({ dir });
    const call = event('tool.call', { toolName: 'Read' });
    services.onAgentEvent(call);

    expect(events.map((e) => e.id)).toEqual([call.id]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(managers.metrics.getMetrics('claude-1')?.toolCalls).toBe(1);
    await services.stop();
    expect(await afterRestart(managers, (db) => db.queryEvents().map((e) => e.id))).toEqual([call.id]);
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
    const { services, managers, setEventSearch } = setup();
    const first = services.start({ dir });
    const stopped = services.stop();
    const second = services.start({ dir });
    await Promise.all([first, stopped, second]);
    expect(services.database).not.toBeNull();
    services.onAgentEvent(event('agent.spawn'));
    await services.stop();
    expect(services.database).toBeNull();
    expect(setEventSearch).toHaveBeenLastCalledWith(undefined);
    expect(await afterRestart(managers, (db) => db.getEventCount())).toBe(1);
  });

  it('starts after a start that failed halfway', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers, watchPlanFile, events } = setup();
    managers.plans.loadPlan(PLAN, path.join(dir, 'plan.md'), 'orchestrator', dir);
    watchPlanFile.mockImplementationOnce(() => { throw new Error('no watcher'); });
    await expect(services.start({ dir })).rejects.toThrow('no watcher');
    expect(vi.getTimerCount()).toBe(0);
    expect(open.size).toBe(0);

    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    expect(events).toHaveLength(1);
  });
});

describe('saving', () => {
  it('saves before stop returns when nothing else runs', async () => {
    const { services, managers } = setup();
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    const stopped = services.stop();
    expect(unsavedEvents()).toHaveLength(1);
    await stopped;
    expect(await afterRestart(managers, (db) => db.getEventCount())).toBe(1);
  });

  it('replaces a save that is still running', async () => {
    vi.useFakeTimers(FAKE_TIMERS as never);
    const { services, managers } = setup();
    await services.start({ dir });
    const opened = vi.spyOn(fs.promises, 'open');
    services.onAgentEvent(event('agent.spawn'));
    vi.advanceTimersByTime(60_000);
    expect(opened).toHaveBeenCalled();
    services.onAgentEvent(event('tool.call', { toolName: 'Read' }));
    await services.stop();
    vi.useRealTimers();
    await vi.waitFor(() => expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]));
    expect(fs.existsSync(path.join(dir, DATABASE_FILE))).toBe(false);
    expect(await afterRestart(managers, (db) => db.getEventCount())).toBe(2);
  });

  it('writes only a small file on close, and the next window adds the events once', async () => {
    const first = setup();
    await first.services.start({ dir });
    first.services.onAgentEvent(event('agent.spawn'));
    saveDatabase(first.services);
    await first.services.stop();
    await first.services.start({ dir });
    const before = fs.statSync(path.join(dir, DATABASE_FILE)).mtimeMs;
    first.services.onAgentEvent(event('tool.call', { toolName: 'Read' }));
    first.services.onAgentEvent(event('task.complete', { inputTokens: 5 }));
    await first.services.stop();
    expect(fs.statSync(path.join(dir, DATABASE_FILE)).mtimeMs).toBe(before);
    expect(unsavedEvents()).toHaveLength(3);

    // The next window has received the same events before.
    const next = setup(createManagers(), first.journal);
    const starting = next.services.start({ dir, takeover: true });
    next.services.onAgentEvent(event('task.start'));
    await starting;
    await next.services.stop();
    const all = ['agent.spawn', 'task.complete', 'task.start', 'tool.call'];
    const types = (db: EventHorizonDB) => db.queryEvents().map((e) => e.type).sort();
    expect(await afterRestart(next.managers, types)).toEqual(all);

    vi.useFakeTimers(FAKE_TIMERS as never);
    const last = successorOf(next.managers);
    await last.services.start({ dir });
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, UNSAVED_FILE))).toBe(false), { timeout: 10_000 });
    expect(await readDatabase(types)).toEqual(all);
    expect(last.journal.entries()).toEqual([]);
  });

  it('writes the whole database when the small file cannot be written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { services, managers } = setup();
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    services.onStatusLine({ sessionId: 's', costUsd: 2 } as Parameters<HostServices['onStatusLine']>[0]);
    managers.knowledge.write('key', 'value', 'workspace', 'One', 'claude-1');
    // No file can take the place of a folder.
    fs.mkdirSync(path.join(dir, UNSAVED_FILE));
    const stopped = services.stop();
    const contents = (db: EventHorizonDB) => [db.getEventCount(), db.queryCostTotals().map((t) => t.costUsd), db.queryKnowledge().map((e) => e.key)];
    expect(await readDatabase(contents)).toEqual([1, [2], ['key']]);
    await stopped;
    fs.rmdirSync(path.join(dir, UNSAVED_FILE));
    expect(await afterRestart(managers, contents)).toEqual([1, [2], ['key']]);
  });

  it('has the same sessions after a restart', async () => {
    const { services, managers } = setup();
    const cost = (costUsd: number) =>
      managers.costs.record({ agentId: 'claude-1', sessionId: 'claude-1', source: 'agent-reported', costUsd, timestamp: Date.now() });
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    cost(1);
    services.onAgentEvent(event('agent.idle', { inputTokens: 5, outputTokens: 2 }));
    services.onAgentEvent(event('agent.terminate', { inputTokens: 1 }));
    // Too late for the session that has ended.
    cost(3);
    const sessions = services.database!.getSessions();
    expect(sessions).toEqual([expect.objectContaining({ sessionEnd: expect.any(Number), totalCostUsd: 1, totalTokensIn: 6, eventCount: 3 })]);
    await services.stop();
    expect(await afterRestart(managers, (db) => db.getSessions())).toEqual(sessions);
  });

  it('ends a session of the last start when the agent ends before the saved events are read', async () => {
    const first = setup();
    await first.services.start({ dir });
    first.services.onAgentEvent({ ...event('agent.spawn'), timestamp: Date.now() - 1000 });
    await first.services.stop();
    const next = successorOf(first.managers);
    const starting = next.services.start({ dir });
    next.services.onAgentEvent(event('agent.terminate'));
    await starting;
    const sessions = next.services.database!.getSessions();
    expect(sessions).toEqual([expect.objectContaining({ sessionEnd: expect.any(Number) })]);
    await next.services.stop();
    expect(await afterRestart(next.managers, (db) => db.getSessions())).toEqual(sessions);
  });

  it('opens the history also when an event cannot be stored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { services } = setup();
    const good = event('agent.spawn');
    fs.writeFileSync(path.join(dir, UNSAVED_FILE), JSON.stringify([{ event: { id: 'bad', agentId: 'a', type: 'tool.call' } }, { event: good }]));
    await services.start({ dir });
    expect(services.database!.queryEvents().map((e) => e.id)).toEqual([good.id]);
  });

  it.each([['all', 1024 * 1024, true], ['no large', 9 * 1024 * 1024, false]] as const)('writes %s telemetry on close', async (_what, bytes, written) => {
    const { services } = setup();
    await services.start({ dir });
    services.onOtlpMetrics([{
      metric: 'cost', sessionId: 's', value: 1, temporality: 'delta', startTimeMs: 1, timeMs: Date.now(), attributes: {},
    }], '', '');
    vi.spyOn(services.telemetry!, 'sizeBytes').mockReturnValue(bytes);
    await services.stop();
    expect(fs.existsSync(path.join(dir, TELEMETRY_FILE))).toBe(written);
  });

  it('keeps the unsaved events when it is stopped while it opens the database', async () => {
    const { services, managers, journal } = setup();
    fs.writeFileSync(path.join(dir, UNSAVED_FILE), JSON.stringify([{ event: event('agent.spawn') }]));
    const starting = services.start({ dir });
    services.onAgentEvent(event('tool.call', { toolName: 'Read' }));
    await services.stop();
    await starting;
    expect(journal.entries()).toHaveLength(2);
    await services.start({ dir });
    await services.stop();
    expect(await afterRestart(managers, (db) => db.getEventCount())).toBe(2);
  });

  it('writes nothing without the port', async () => {
    const { services, port } = setup();
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    port.held = false;
    await services.stop();
    expect(fs.readdirSync(dir).filter((name) => !name.startsWith('.'))).toEqual([]);
  });

  it('saves to another folder after a move', async () => {
    const { services, managers } = setup();
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn'));
    const old = dir;
    dir = path.join(old, 'next');
    fs.mkdirSync(dir);
    services.moveTo(dir);
    await services.stop();
    expect(await afterRestart(managers, (db) => db.getEventCount())).toBe(1);
    expect(fs.readdirSync(old).filter((name) => !name.startsWith('.'))).toEqual(['next']);
    dir = old;
  });

  it('neither replaces nor forgets a database that it cannot read', async () => {
    fs.writeFileSync(path.join(dir, DATABASE_FILE), 'not a database');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const message = vi.spyOn(vscode.window, 'showErrorMessage');
    const { services, managers } = setup();
    await services.start({ dir });
    expect(services.database).toBeNull();
    expect(services.databaseProblem).toBe('The saved history is not available.');
    expect(message).toHaveBeenCalledTimes(1);
    services.onAgentEvent(event('agent.spawn'));
    managers.knowledge.write('new', 'value', 'workspace', 'One', 'claude-1');
    await services.stop();
    expect(fs.readFileSync(path.join(dir, DATABASE_FILE), 'utf8')).toBe('not a database');
    expect(JSON.parse(fs.readFileSync(path.join(dir, UNSAVED_FILE), 'utf8'))).toHaveLength(1);
    expect(managers.knowledge.serializeWorkspace()).toHaveLength(1);
  });

  it('stores costs and telemetry again after a restart', async () => {
    const { services, managers } = setup();
    for (const [round, costUsd] of [1, 2].entries()) {
      await services.start({ dir });
      services.onStatusLine({ sessionId: `s${round}`, costUsd } as Parameters<HostServices['onStatusLine']>[0]);
      services.onOtlpMetrics([{
        metric: 'cost', sessionId: 'otel', value: costUsd, temporality: 'delta', startTimeMs: round, timeMs: Date.now(), attributes: {},
      }], '', '');
      await services.stop();
    }
    const totals = await afterRestart(managers, (db) => db.queryCostTotals().map((t) => [t.agentId, t.costUsd]).sort());
    expect(totals).toEqual([['otel', 3], ['s0', 1], ['s1', 2]]);
    expect(managers.costs.ledger.totalForAgent('otel')).toBe(3);

    await services.start({ dir });
    expect(services.telemetry!.queryRollups().reduce((sum, row) => sum + row.costUsd, 0)).toBe(3);
  });

});

describe('tabs', () => {
  it('gives a new tab all periodic updates and open tabs only what has changed', async () => {
    const { services, managers, posted } = setup();
    await services.start({ dir });
    const types = ['traces-update', 'cost-insights-update', 'wormhole-update', 'heartbeat-update'];
    expect(services.periodicUpdates().map((m) => m.type)).toEqual(types);
    posted.length = 0;
    managers.heartbeats.beat('claude-1');
    expect(services.periodicUpdates().map((m) => m.type)).toEqual(types);
    expect(posted.map((m) => m.type)).toEqual(['heartbeat-update']);
  });
});

describe('projects', () => {
  it('lists those of the folders of all windows, each once', async () => {
    const [a, b] = ['a', 'b'].map((name) => path.join(dir, name));
    for (const folder of [a, b]) fs.mkdirSync(folder);
    const windows = new WindowRegistry();
    windows.set({ windowId: 'w1', editorName: '', extensionVersion: '', folders: [a, b] });
    windows.set({ windowId: 'w2', editorName: '', extensionVersion: '', folders: [a, path.join(dir, 'gone')] });

    const projects = await setup(undefined, undefined, windows).services.openProjects();
    expect(projects.map((root) => path.basename(root)).sort()).toEqual(['a', 'b']);
  });
});

describe('knowledge', () => {
  const keys = (managers: HostManagers) => managers.knowledge.serializeWorkspace().map((e) => e.key).sort();
  const write = (managers: HostManagers, key: string) => managers.knowledge.write(key, 'value', 'workspace', 'One', 'claude-1');

  /** A database as 3.4 wrote it. */
  async function writeOldDatabase(events: Array<[agentId: string, cwd: string]>, rows: Array<Partial<Record<string, string | number>> & { key: string }>) {
    const SQL = await (await import('sql.js')).default();
    const db = new SQL.Database();
    db.run(`CREATE TABLE events (id TEXT PRIMARY KEY, type TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT, agent_type TEXT NOT NULL,
      timestamp INTEGER NOT NULL, payload TEXT NOT NULL, workspace TEXT, category TEXT)`);
    db.run(`CREATE TABLE knowledge (id TEXT PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, scope TEXT NOT NULL, plan_id TEXT,
      author TEXT NOT NULL, timestamp INTEGER NOT NULL, tags TEXT, valid_from INTEGER NOT NULL, valid_until INTEGER,
      author_id TEXT, created_at INTEGER, tier TEXT, source TEXT)`);
    const now = Date.now();
    for (const [i, [agentId, cwd]] of events.entries()) {
      db.run('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)', [`old-${i}`, 'tool.call', agentId, agentId, 'claude-code', now - 1000, JSON.stringify({ cwd })]);
    }
    for (const { key, scope = 'workspace', plan_id = null, author_id = 'user', source = null } of rows) {
      const id = scope === 'workspace' ? `workspace::${key}` : `plan:${plan_id}:${key}`;
      db.run('INSERT INTO knowledge VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, NULL, ?)',
        [id, key, `value of ${key}`, scope, plan_id, author_id, now, now, author_id, now, source]);
    }
    fs.writeFileSync(path.join(dir, DATABASE_FILE), db.export());
    db.close();
  }

  it('assigns the entries of a 3.4 database to the projects of their authors, also a second time', async () => {
    const root = fs.realpathSync.native(dir);
    const [a, b] = ['a', 'b'].map((name) => {
      fs.mkdirSync(path.join(root, name, '.git'), { recursive: true });
      return path.join(root, name);
    });
    await writeOldDatabase([['in-a', a], ['in-removed-worktree', path.join(b, '.eh-worktrees', 'x')], ['in-removed-project', path.join(root, 'c')]], [
      { key: 'of a', author_id: 'in-a' },
      { key: 'of b', author_id: 'in-removed-worktree' },
      { key: 'of c', author_id: 'in-removed-project' },
      { key: 'of user' },
      { key: 'auto:CLAUDE.md', author_id: 'system', source: 'auto' },
      { key: 'plan note', scope: 'plan', plan_id: 'p1', author_id: 'in-a' },
      { key: 'note', scope: 'plan', plan_id: '_default', author_id: 'in-a' },
    ]);
    const expected = {
      'of a': a, 'of b': b, 'of c': 'unassigned', 'of user': 'unassigned', note: 'unassigned',
    };
    const places = (managers: HostManagers) =>
      Object.fromEntries(managers.knowledge.serializeWorkspace().map((e) => [e.key, e.projectRoot ?? e.assignment]));
    const windows = new WindowRegistry();
    windows.set({ windowId: 'w', editorName: '', extensionVersion: '', folders: [a] });

    const state = createManagers();
    for (let round = 0; round < 2; round++) {
      const { services, managers } = setup(state, undefined, windows);
      await services.start({ dir });
      await vi.waitFor(() => expect(places(managers)).toEqual(expected), { timeout: 5000 });
      expect(managers.knowledge.serializePlan('p1')).toHaveLength(1);
      expect(managers.knowledge.getPlanIds()).toEqual(['p1']);
      await services.stop();
    }
    const rows = await afterRestart(state, (db) => db.queryKnowledge().map((row) => [row.key, row.projectRoot ?? row.assignment]).sort());
    expect(Object.fromEntries(rows)).toEqual({ ...expected, 'plan note': undefined });
    expect(rows).toHaveLength(6);

    // The old data of another editor is added while the services run.
    const { services, managers } = setup(state, undefined, windows);
    await services.start({ dir });
    const { workspace, plans } = managers.knowledge.serialize();
    const late = { key: 'late', value: 'v', scope: 'workspace' as const, author: 'A', authorId: 'in-a', createdAt: 1, updatedAt: Date.now() };
    managers.knowledge.restore({ workspace: [...workspace, late], plans });
    services.moveTo(dir);
    await vi.waitFor(() => expect(places(managers)).toEqual({ ...expected, late: a }), { timeout: 5000 });
  });

  it('keeps changes made while stopped', async () => {
    const { services, managers } = setup();
    await services.start({ dir });
    write(managers, 'kept');
    write(managers, 'deleted');
    managers.knowledge.write('plan-note', 'value', 'plan', 'One', 'claude-1', 'p1');
    await services.stop();

    managers.knowledge.delete('deleted', 'workspace', 'user');
    write(managers, 'new');
    await services.start({ dir });
    expect(keys(managers)).toEqual(['kept', 'new']);
    expect(managers.knowledge.serializePlan('p1')).toHaveLength(1);
    await services.stop();
    expect(await afterRestart(managers, (db) => db.queryKnowledge().map((e) => e.key).sort())).toEqual(['kept', 'new', 'plan-note']);
  });

  it('follows the running session at a takeover, and the database otherwise', async () => {
    const first = setup();
    await first.services.start({ dir });
    write(first.managers, 'deleted-later');
    saveDatabase(first.services);
    await first.services.stop();

    const other = setup();
    await other.services.start({ dir });
    expect(keys(other.managers)).toEqual(['deleted-later']);
    await other.services.stop();

    // A new session without any state keeps what the database has.
    const fresh = setup();
    write(fresh.managers, 'of-the-session');
    await fresh.services.start({ dir, takeover: true });
    expect(keys(fresh.managers)).toEqual(['deleted-later', 'of-the-session']);
    saveDatabase(fresh.services);
    await fresh.services.stop();

    const successor = setup();
    successor.managers.hostMemory.restore(fresh.managers.hostMemory.serialize());
    write(successor.managers, 'of-the-session');
    await successor.services.start({ dir, takeover: true });
    expect(keys(successor.managers)).toEqual(['of-the-session']);
  });

});

describe('agents', () => {
  it('ends an agent once and keeps the payload of its last event', async () => {
    const { services, managers, events } = setup();
    await services.start({ dir });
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
    await services.start({ dir, takeover: true });
    vi.advanceTimersByTime(60_000);
    expect(stopWorker).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_000);
    expect(stopWorker).toHaveBeenCalledWith('worker');
  });
});

describe('a host that continues a session', () => {
  it('goes on adding up telemetry costs', async () => {
    const send = (services: HostServices, value: number, temporality: 'delta' | 'cumulative', startTimeMs: number) => services.onOtlpMetrics([{
      metric: 'cost', sessionId: temporality, value, temporality, startTimeMs, timeMs: Date.now(), attributes: {},
    }], '', '');
    const first = setup();
    await first.services.start({ dir });
    send(first.services, 1, 'delta', 1);
    send(first.services, 1, 'cumulative', 1);
    await first.services.stop();

    const next = successorOf(first.managers);
    await next.services.start({ dir, takeover: true });
    send(next.services, 2, 'delta', 2);
    send(next.services, 3, 'cumulative', 1);
    expect(next.managers.costs.ledger.totalForAgent('delta')).toBe(3);
    expect(next.managers.costs.ledger.totalForAgent('cumulative')).toBe(3);
  });

  it('does not process a transcript again, but what was added meanwhile', async () => {
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const turn = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 10 } } });
    fs.writeFileSync(transcriptPath, `${turn}\n`);
    const fromTranscript = (events: AgentEvent[]) => events.filter((e) => e.id.startsWith('ev-tw-'));
    const first = setup();
    await first.services.start({ dir });
    first.services.onAgentEvent(event('agent.spawn', { transcriptPath }));
    await vi.waitFor(() => expect(fromTranscript(first.events).length).toBeGreaterThan(0));
    const perTurn = fromTranscript(first.events).length;
    await first.services.stop();

    fs.appendFileSync(transcriptPath, `${turn}\n`);
    const next = successorOf(first.managers);
    await next.services.start({ dir, takeover: true });
    next.services.onAgentEvent(event('tool.call', { transcriptPath, toolName: 'Read' }));
    await vi.waitFor(() => expect(fromTranscript(next.events).length).toBeGreaterThan(0));
    expect(fromTranscript(next.events)).toHaveLength(perTurn);
    expect(fromTranscript(next.events).at(-1)!.payload.inputTokens).toBe(20);
  });

  it('writes the checkboxes that the host before could not write', async () => {
    const planFile = path.join(dir, 'plan.md');
    fs.writeFileSync(planFile, PLAN);
    const first = setup();
    const { id } = first.managers.plans.loadPlan(PLAN, planFile, 'orchestrator', dir);
    await first.services.start({ dir });
    first.managers.plans.claimTask('1.1', 'claude-1', 'One');
    first.managers.plans.updateTask('1.1', 'claude-1', 'done');
    await first.services.stop();
    expect(first.managers.hostMemory.unwrittenPlans.keys()).toEqual([id]);

    await first.services.start({ dir, takeover: true });
    await vi.waitFor(() => expect(fs.readFileSync(planFile, 'utf8')).toContain('[x] 1.1'), { timeout: 8000 });
    await vi.waitFor(() => expect(first.managers.hostMemory.unwrittenPlans.keys()).toEqual([]));
  }, 15_000);

  it('takes a plan whose folder was replaced by a link as missing, until the file is back', async () => {
    const docs = path.join(dir, 'docs');
    const target = path.join(dir, 'elsewhere');
    const planFile = path.join(docs, 'plan.md');
    fs.mkdirSync(docs);
    fs.writeFileSync(planFile, PLAN);
    const { services, managers, watchPlanFile } = setup();
    let change = (): void => {};
    watchPlanFile.mockImplementation(() => ({ ...planFileHandle(), onDidChange: (cb: () => void) => { change = cb; } }));
    const { id } = managers.plans.loadPlan(PLAN, planFile, 'orchestrator', dir);
    await services.start({ dir });
    const finishTask = (): void => {
      managers.plans.claimTask('1.1', 'claude-1', 'One');
      managers.plans.updateTask('1.1', 'claude-1', 'done');
    };
    const isMissing = (): boolean | undefined => managers.plans.getPlan(id)?.sourceMissing;

    fs.renameSync(docs, target);
    fs.symlinkSync(target, docs, 'junction');
    finishTask();
    await vi.waitFor(() => expect(isMissing()).toBe(true), { timeout: 8000 });
    expect(fs.readFileSync(path.join(target, 'plan.md'), 'utf8')).toBe(PLAN);

    fs.unlinkSync(docs);
    fs.renameSync(target, docs);
    change();
    await vi.waitFor(() => expect(isMissing()).toBe(false), { timeout: 8000 });
    // The file decides, and the task is still open in it.
    finishTask();
    await vi.waitFor(() => expect(fs.readFileSync(planFile, 'utf8')).toContain('[x] 1.1'), { timeout: 8000 });

    // Missing again, and back with exactly what the last write left.
    fs.renameSync(planFile, `${planFile}.away`);
    change();
    await vi.waitFor(() => expect(isMissing()).toBe(true), { timeout: 8000 });
    fs.renameSync(`${planFile}.away`, planFile);
    change();
    await vi.waitFor(() => expect(isMissing()).toBe(false), { timeout: 8000 });
  }, 40_000);

  it('asks only an OpenCode on this computer for the costs of a session', async () => {
    const fetched = vi.fn(async (_url: string) => new Response('[]'));
    vi.stubGlobal('fetch', fetched);
    try {
      const { services } = setup();
      await services.start({ dir });
      const report = (serverUrl: unknown, agentId: string): void => services.onAgentEvent({ ...event('agent.spawn', { serverUrl }, agentId), agentType: 'opencode' });
      const refused = [
        'http://example.com:4096', 'http://192.168.0.5:4096', 'http://169.254.169.254/latest', 'http://localhost.example.com', 'http://127.0.0.1.example.com',
        'http://127.0.0.1@example.com', 'http://0.0.0.0:4096', 'http://[2001:db8::1]:4096', 'file:///etc/passwd', 'localhost:4096', 'text', 5, { href: 'http://127.0.0.1' },
      ];
      refused.forEach((url, i) => report(url, `opencode-refused-${i}`));
      expect(fetched).not.toHaveBeenCalled();
      const allowed = ['http://127.0.0.1:4096', 'http://localhost:4096/', 'http://[::1]:4096', 'https://127.1.2.3:4096'];
      allowed.forEach((url, i) => report(url, `opencode-allowed-${i}`));
      expect(fetched.mock.calls.map(([url]) => new URL(url).origin)).toEqual(allowed.map((url) => new URL(url).origin));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not bring back an agent that has ended', async () => {
    const first = setup();
    await first.services.start({ dir });
    first.services.onAgentEvent(event('agent.spawn'));
    first.services.onAgentEvent(event('agent.terminate'));
    await first.services.stop();
    const next = successorOf(first.managers);
    await next.services.start({ dir, takeover: true });
    next.services.onAgentEvent(event('agent.terminate'));
    expect(next.events).toEqual([]);
  });
});

describe('hooks', () => {
  it('updates installed hooks at every start and looks for other agents once', async () => {
    const { services, hooks } = setup();
    await services.start({ dir, takeover: true });
    await vi.waitFor(() => expect(hooks.nudgeAgents).toHaveBeenCalledTimes(1));
    expect(hooks.findUnconfigured).not.toHaveBeenCalled();
    for (let starts = 2; starts <= 3; starts++) {
      await services.stop();
      await services.start({ dir });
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
    await services.start({ dir });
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

describe('several windows', () => {
  /** A registry with one window per list of project names. */
  function registry(...windows: string[][]): WindowRegistry {
    const result = new WindowRegistry();
    windows.forEach((names, i) => result.set({
      windowId: `w${i}`, editorName: 'Editor', extensionVersion: '1', folders: names.map(project),
    }));
    return result;
  }

  function project(name: string): string {
    const folder = path.join(fs.realpathSync.native(dir), name);
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
    fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
    return folder;
  }

  it('gives an agent without a folder the only project, and none when there are several', async () => {
    for (const [windows, expected] of [
      [registry(['a']), project('a')],
      [registry(['a'], ['b']), undefined],
    ] as const) {
      const { services, managers } = setup(createManagers(), new EventJournal(), windows);
      await services.start({ dir });
      services.onAgentEvent(event('agent.spawn', {}, 'claude-1'));
      services.onAgentEvent(event('agent.spawn', { cwd: '/' }, 'claude-2'));

      expect(managers.agents.getAgent('claude-1')?.cwd).toBe(expected);
      expect(managers.agents.getAgent('claude-2')?.cwd).toBe(expected);
      await services.stop();
    }
  });

  it('records with file activity and trace spans in which folder the agent worked', async () => {
    const { services, managers } = setup(createManagers(), new EventJournal(), registry(['a'], ['b']));
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn', { cwd: project('b') }, 'claude-b'));
    services.onAgentEvent(event('tool.call', { toolName: 'Edit', filePath: 'src/x.ts', cwd: project('b') }, 'claude-b'));
    services.onAgentEvent(event('tool.result', { toolName: 'Edit', cwd: project('b') }, 'claude-b'));

    expect(managers.fileActivity.query()).toMatchObject([{ filePath: path.join(project('b'), 'src', 'x.ts'), cwd: project('b') }]);
    expect(managers.traces.finished()).toMatchObject([{ name: 'Edit', metadata: { cwd: project('b') } }]);
    expect(managers.traces.open()).toMatchObject([{ spanType: 'agent_session', metadata: { cwd: project('b') } }]);
    await services.stop();
  });

  async function shipsBetween(windows: WindowRegistry) {
    const sameWorkspace = vi.spyOn(windows, 'sameWorkspace');
    const { services, events } = setup(createManagers(), new EventJournal(), windows);
    await services.start({ dir });
    services.onAgentEvent(event('agent.spawn', { cwd: path.join(project('a'), 'src') }, 'claude-a'));
    services.onAgentEvent(event('agent.spawn', { cwd: project('b') }, 'claude-b'));
    return { sameWorkspace, ships: () => events.filter((e) => e.type === 'data.transfer') };
  }

  it('sends no ship between the projects of two windows', async () => {
    const { sameWorkspace, ships } = await shipsBetween(registry(['a'], ['b']));

    await vi.waitFor(() => expect(sameWorkspace).toHaveBeenCalledWith(project('a'), project('b')), { timeout: 5000 });
    expect(ships()).toEqual([]);
  });

  it('sends ships between two projects of one window', async () => {
    const { ships } = await shipsBetween(registry(['a', 'b']));

    await vi.waitFor(() => expect(ships().length).toBeGreaterThan(0), { timeout: 5000 });
  });
});
