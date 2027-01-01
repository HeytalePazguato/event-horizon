import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentStateManager, MetricsEngine, type AgentEvent } from '@event-horizon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentProfiler } from '../../agentProfiler';
import { BudgetManager } from '../../budgetManager';
import { CostTracker } from '../../costTracker';
import { HeartbeatManager } from '../../heartbeatManager';
import { HostMemory } from '../../hostMemory';
import { KnowledgeStore } from '../../knowledgeStore';
import { LockManager } from '../../lockManager';
import { FileActivityTracker } from '../../mcpServer';
import { MessageQueue } from '../../messageQueue';
import { ModelTierManager } from '../../modelTierManager';
import { TelemetryStore } from '../../otlp/telemetryStore';
import { EventHorizonDB, type CostLedgerRow } from '../../persistence';
import { parsePlanMarkdown, PlanBoardManager, type PlanBoard } from '../../planBoard';
import { RoleManager } from '../../roleManager';
import {
  collectLegacySource, mergeLegacySource, type LegacySource, type MergeReport, type MergeTarget,
} from '../../session/legacyMerge';
import { registerSharedSlices, StateHolder, type MedalState, type SharedManagers } from '../../session/slices';
import { StateHub } from '../../session/stateHub';
import {
  DATABASE_FILE, openGeneration, SessionStateStore, TELEMETRY_FILE, type Generation,
} from '../../session/stateStore';
import { SessionStore } from '../../sessionStore';
import { SharedKnowledgeStore, type KnowledgeEntry, type SharedKnowledgeState } from '../../sharedKnowledge';
import { SpawnRegistry } from '../../spawnRegistry';
import { TokenAnalyzer } from '../../tokenAnalyzer';
import { TraceStore } from '../../traceStore';
import { WorktreeManager } from '../../worktreeManager';
import { NO_MCP_CLIENTS } from '../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../verifyApprovals';

/** Every step that changes the disk counts; from step `failFrom` on all of them fail, like after a crash. */
const disk = vi.hoisted(() => ({
  steps: 0,
  failFrom: Infinity,
  afterRead: undefined as undefined | ((file: string) => void),
}));

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const fails = (): boolean => ++disk.steps >= disk.failFrom;
  const step = <A extends unknown[], R>(work: (...args: A) => R) => (...args: A): R => {
    if (fails()) throw new Error('interrupted');
    return work(...args);
  };
  return {
    ...real,
    renameSync: step(real.renameSync),
    openSync: step(real.openSync),
    fsyncSync: step(real.fsyncSync),
    unlinkSync: step(real.unlinkSync),
    promises: {
      ...real.promises,
      mkdir: async (...args: Parameters<typeof real.promises.mkdir>) => step(real.promises.mkdir)(...args),
      rm: async (...args: Parameters<typeof real.promises.rm>) => step(real.promises.rm)(...args),
      readFile: async (...args: Parameters<typeof real.promises.readFile>) => {
        const data = await real.promises.readFile(...args);
        disk.afterRead?.(String(args[0]));
        return data;
      },
      open: async (...args: Parameters<typeof real.promises.open>) => {
        const handle = await step(real.promises.open)(...args);
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (data) => {
          if (!fails()) return write(data);
          const bytes = Buffer.from(data as Uint8Array);
          await write(bytes.subarray(0, bytes.length / 2));
          throw new Error('interrupted');
        };
        return handle;
      },
    },
  };
});

// ── A running session ───────────────────────────────────────────────────────

function createManagers(): SharedManagers {
  return {
    agents: new AgentStateManager(),
    metrics: new MetricsEngine(),
    plans: new PlanBoardManager(),
    messages: new MessageQueue(),
    locks: new LockManager(),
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
    medals: new StateHolder<MedalState>({ unlockedAchievements: [], achievementTiers: {}, achievementCounts: {} }),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
}

const closers: Array<() => void> = [];

/** The host as it is after a start; without `databases`, before it has opened them. */
class Session implements MergeTarget {
  readonly managers = createManagers();
  readonly hub = new StateHub();
  database: EventHorizonDB | null = null;
  telemetry: TelemetryStore | null = null;
  host = true;
  generation!: Generation;
  onSwitched: () => void = () => {};

  private constructor(readonly commonDir: string) {
    registerSharedSlices(this.hub, this.managers);
  }

  static async open(commonDir: string, databases = true): Promise<Session> {
    const session = new Session(commonDir);
    const store = new SessionStateStore(async () => {
      session.generation = await openGeneration(commonDir, session.isHost);
      return session.generation.dir;
    }, session.isHost);
    const saved = await store.load();
    if (saved) session.hub.restore(saved);
    if (databases) await session.openDatabases();
    return session;
  }

  isHost = (): boolean => this.host;

  onSwitch(generation: Generation): void {
    this.generation = generation;
    this.onSwitched();
  }

  async openDatabases(): Promise<void> {
    const read = (name: string) => {
      const file = path.join(this.generation.dir, name);
      return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    };
    const database = await EventHorizonDB.create(read(DATABASE_FILE), { verify: true });
    const telemetry = await TelemetryStore.create(read(TELEMETRY_FILE), { verify: true });
    closers.push(() => database.close(), () => telemetry.close());
    this.managers.costs.ledger.attach(database);
    this.managers.knowledge.attachStore(new KnowledgeStore(database));
    this.database = database;
    this.telemetry = telemetry;
  }

  merge(source: LegacySource): Promise<MergeReport> {
    return mergeLegacySource(source, this);
  }

  /** Everything that a second merge of the same data would change. */
  content() {
    const { slices } = this.hub.snapshot();
    const { workspace, plans } = slices.knowledge as SharedKnowledgeState;
    // Rows of equal age come back from the database in any order.
    const byId = <T>(rows: T[], id: (row: T) => string): T[] => [...rows].sort((a, b) => (id(a) < id(b) ? -1 : 1));
    return {
      slices: { ...slices, knowledge: { workspace: byId(workspace, (e) => e.key), plans: byId(plans, ([id]) => id) } },
      events: this.database!.queryEvents().map((e) => e.id).sort(),
      sessions: this.database!.getSessions(),
      costs: byId(this.database!.getCostEntries(), (c) => c.id),
      knowledge: byId(this.database!.queryKnowledge({ includeExpired: true }), (e) => e.id),
      rollups: this.telemetry!.queryRollups(),
      logs: this.telemetry!.countLogs(),
    };
  }
}

// ── Old data ────────────────────────────────────────────────────────────────

const T0 = 1_700_000_040_000; // start of a minute, in the past
const PLAN_FILE = path.resolve('/projects/a/docs/PLAN.md');
const OTHER_PLAN_FILE = path.resolve('/projects/b/docs/PLAN.md');

const event = (id: string, timestamp = T0): AgentEvent => ({
  id, timestamp, agentId: 'claude-1', agentName: 'Claude Code', agentType: 'claude-code', type: 'tool.call', payload: { cwd: '/projects/a' },
});
const cost = (agentId: string, costUsd: number, timestamp = T0, planId?: string): CostLedgerRow => ({
  id: `${agentId}|${agentId}|otel`, agentId, sessionId: agentId, source: 'otel', costUsd, timestamp, planId,
});
const note = (key: string, value: string, updatedAt = T0, over: Partial<KnowledgeEntry> = {}): KnowledgeEntry => ({
  key, value, updatedAt, createdAt: T0 - 5, validFrom: T0 - 5, scope: 'workspace', author: 'Claude', authorId: 'claude-1', source: 'agent', ...over,
});
const plan = (sourceFile: string, title: string, lastUpdatedAt: number, tasks = 1): PlanBoard => ({
  ...parsePlanMarkdown(`# ${title}\n${Array.from({ length: tasks }, (_, i) => `- [ ] 1.${i + 1} Task`).join('\n')}`, sourceFile),
  createdAt: T0,
  lastUpdatedAt,
});

interface OldData {
  state?: Record<string, unknown>;
  events?: AgentEvent[];
  costs?: CostLedgerRow[];
  knowledge?: Array<[KnowledgeEntry, string?]>;
  sessionEvents?: number;
  telemetry?: { costUsd: number; logs: number[] };
}

let root: string;
const common = () => path.join(root, 'common');

async function oldEditor(name: string, data: OldData): Promise<LegacySource> {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (data.events || data.costs || data.knowledge) {
    const db = await EventHorizonDB.create();
    for (const e of data.events ?? []) db.insertEvent(e);
    for (const c of data.costs ?? []) db.upsertCostEntry(c);
    const store = new KnowledgeStore(db);
    for (const [entry, planId] of data.knowledge ?? []) store.upsert(entry, planId);
    if (data.sessionEvents) {
      db.upsertSession({
        agentId: 'claude-1', agentType: 'claude-code', sessionStart: T0, totalTokensIn: 1, totalTokensOut: 1, totalCostUsd: 0,
        eventCount: data.sessionEvents,
      });
    }
    fs.writeFileSync(path.join(dir, DATABASE_FILE), db.save());
    db.close();
  }
  if (data.telemetry) {
    const store = await TelemetryStore.create();
    store.enqueueMetrics([{
      metric: 'cost', sessionId: 'claude-1', model: 'opus', querySource: 'main', value: data.telemetry.costUsd,
      temporality: 'delta', startTimeMs: T0, timeMs: T0, attributes: {},
    }]);
    store.enqueueLogs(data.telemetry.logs.map((timeMs) => ({ name: name, sessionId: 'claude-1', timeMs, attributes: {} })));
    store.flush();
    fs.writeFileSync(path.join(dir, TELEMETRY_FILE), store.save());
    store.close();
  }
  return collectLegacySource((key) => data.state?.[key], dir);
}

const TOKEN = 'a'.repeat(48);

const codeData = (): OldData => ({
  events: [event('e1'), event('e2'), event('shared')],
  costs: [cost('claude-1', 2, T0, 'plan'), cost('both', 1, T0)],
  knowledge: [[note('stack', 'old', T0)], [note('only-code', 'x')], [note('finding', 'of plan a', T0, { scope: 'plan' }), 'plan']],
  sessionEvents: 5,
  telemetry: { costUsd: 0.25, logs: [T0 + 1, T0 + 3] },
  state: {
    planBoards: [plan(PLAN_FILE, 'Older', T0 + 1)],
    agentRoles: { customRoles: [{ id: 'ops', name: 'Ops', description: '', skills: [], instructions: 'code', builtIn: false }], assignments: [] },
    agentHandles: { v: 2, entries: [{ route: 'a::@lead', agentId: 'claude-1' }] },
    agentAliases: { v: 2, entries: [{ agentId: 'claude-1', alias: 'a-claude-1' }] },
    agentProfiles: [{ taskId: '1.1', planId: 'plan', agentId: 'claude-1', agentType: 'unknown', status: 'done', completedAt: T0, estimatedCostUsd: -1 }],
    modelTierStats: { stats: [{ key: { model: 'opus', role: 'x', complexity: 'high' }, entry: { attempts: 1, successes: 1, failures: 0, avgCostUsd: 2, totalCostUsd: 2 } }] },
    sessionStore: { '/projects/a': 'session-code' },
    budgetState: { limits: { plan: 5 }, entries: [{ planId: 'plan', agentId: 'claude-1', costUsd: 2, tokens: 10, timestamp: T0 }] },
    knowledgeMigratedToSqlite: true,
    sharedKnowledge: [note('deleted-since', 'x', T0 - 100)],
    medals: { unlockedAchievements: ['first', 'code'], achievementTiers: { ships: 2 }, achievementCounts: { ships: 30 } },
    singularityStats: { eventsWitnessed: 100, firstEventAt: T0 - 50, totalTokens: -1, totalCostUsd: 3 },
    eventServerToken: TOKEN,
  },
});

const cursorData = (): OldData => ({
  events: [event('shared'), event('e3')],
  costs: [cost('cursor-1', 4, T0, 'plan'), cost('both', 1.5, T0 + 1)],
  knowledge: [[note('stack', 'new', T0 + 9)], [note('finding', 'of plan b', T0, { scope: 'plan' }), 'plan']],
  sessionEvents: 8,
  telemetry: { costUsd: 0.5, logs: [T0 + 2] },
  state: {
    planBoards: [
      plan(OTHER_PLAN_FILE, 'Other project', T0),
      { ...plan(PLAN_FILE, 'Newer', T0 + 2, 2), id: 'plan-2' },
    ],
    agentRoles: { customRoles: [{ id: 'ops', name: 'Ops', description: '', skills: [], instructions: 'cursor', builtIn: false }], assignments: [] },
    agentHandles: { v: 2, entries: [{ route: 'a::@lead', agentId: 'cursor-1' }, { route: 'b::@lead', agentId: 'cursor-1' }] },
    agentAliases: [{ agentId: 'cursor-1', alias: 'from-the-first-format' }],
    modelTierStats: { stats: [{ key: { model: 'opus', role: 'x', complexity: 'high' }, entry: { attempts: 3, successes: 1, failures: 2, avgCostUsd: 2, totalCostUsd: 6 } }] },
    sessionStore: { '/projects/a': 'session-cursor', '/projects/b': 'session-b' },
    budgetState: { limits: { plan: 7 }, entries: [{ planId: 'plan', agentId: 'cursor-1', costUsd: 4, tokens: 1, timestamp: T0 }] },
    knowledgeMigratedToSqlite: true,
    medals: { unlockedAchievements: ['first', 'cursor'], achievementTiers: { ships: 1, cows: 3 }, achievementCounts: { ships: 40 } },
    singularityStats: { eventsWitnessed: 11, firstEventAt: T0 - 90, totalTokens: 7, totalCostUsd: 5.5 },
    eventServerToken: 'b'.repeat(48),
  },
});

const editors = async () => [await oldEditor('Code', codeData()), await oldEditor('Cursor', cursorData())];

/** Path and hash of every file below the folder, with the time of its last change. */
function fingerprint(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    const hash = stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '';
    return `${name} ${stat.mtimeMs} ${hash}`;
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-merge-'));
});

afterEach(() => {
  disk.failFrom = Infinity;
  disk.afterRead = undefined;
  for (const close of closers.splice(0)) close();
  fs.rmSync(root, { recursive: true, force: true });
});

// ── Tests ───────────────────────────────────────────────────────────────────

describe.each([['before the databases are open', false], ['into open databases', true]])('mergeLegacySource %s', (_name, databases) => {
  /** Merges, then checks that the running session and a restarted one hold the same. */
  async function mergeAll(sources: LegacySource[]): Promise<Session> {
    const session = await Session.open(common(), databases);
    for (const source of sources) expect(await session.merge(source)).toMatchObject({ status: 'merged' });
    if (!databases) await session.openDatabases();
    const restarted = await Session.open(common());
    expect(restarted.content()).toEqual(session.content());
    return restarted;
  }

  it('combines two editors with overlapping data', async () => {
    const { database, telemetry, managers } = await mergeAll(await editors());

    expect(database!.queryEvents().map((e) => e.id).sort()).toEqual(['e1', 'e2', 'e3', 'shared']);
    expect(database!.getSessions()).toEqual([expect.objectContaining({ agentId: 'claude-1', eventCount: 8 })]);

    // 'both' is one cumulative cost that two editors recorded; the newer sample counts.
    expect(Object.fromEntries(managers.costs.ledger.allTotals())).toEqual({ 'claude-1': 2, 'cursor-1': 4, both: 1.5 });
    expect(database!.queryCostTotals().reduce((sum, t) => sum + t.costUsd, 0)).toBe(7.5);

    expect(telemetry!.queryRollups()).toEqual([expect.objectContaining({ agentId: 'claude-1', costUsd: 0.75 })]);
    expect(telemetry!.countLogs()).toBe(3);

    const plans = managers.plans.getAllPlans();
    expect(plans.map((p) => [p.id, p.name, p.sourceFile])).toEqual([
      ['plan', 'Newer', PLAN_FILE],
      ['plan-3', 'Other project', OTHER_PLAN_FILE],
    ]);
    expect(plans[0].tasks).toHaveLength(2);
    expect(database!.getCostEntries().map((c) => [c.agentId, c.planId])).toEqual(
      expect.arrayContaining([['claude-1', 'plan'], ['cursor-1', 'plan-3']]),
    );

    expect(managers.knowledge.read('stack')).toEqual([expect.objectContaining({ value: 'new', authorId: 'claude-1', source: 'agent' })]);
    expect(managers.knowledge.read('only-code')).toHaveLength(1);
    expect(managers.knowledge.read('deleted-since')).toEqual([]);
    expect(managers.knowledge.read('finding', 'plan')[0].value).toBe('of plan a');
    expect(managers.knowledge.read('finding', 'plan-3')[0].value).toBe('of plan b');

    expect(managers.medals.get()).toEqual({
      unlockedAchievements: ['first', 'code', 'cursor'],
      achievementTiers: { ships: 2, cows: 3 },
      achievementCounts: { ships: 40 },
    });
    expect(managers.singularity.get()).toEqual({ eventsWitnessed: 111, firstEventAt: T0 - 90, totalTokens: 7, totalCostUsd: 7.5 });
    expect(managers.signingToken.get()).toBe(TOKEN);
  });

  it('combines roles, addresses, profiles, models, sessions and budgets', async () => {
    const { managers } = await mergeAll(await editors());

    expect(managers.roles.getInstructionsForRole('ops')).toBe('code');
    expect(managers.messages.serializeHandles()).toEqual([
      { route: 'a::@lead', agentId: 'claude-1' },
      { route: 'b::@lead', agentId: 'cursor-1' },
    ]);
    expect(managers.messages.serializeAliases()).toEqual([{ agentId: 'claude-1', alias: 'a-claude-1' }]);
    expect(managers.profiles.serialize()).toEqual([expect.objectContaining({ agentType: 'claude-code', estimatedCostUsd: 0 })]);
    expect(managers.modelTiers.serialize().stats[0].entry).toEqual({ attempts: 4, successes: 2, failures: 2, totalCostUsd: 8, avgCostUsd: 2 });
    expect(managers.sessions.serialize()).toEqual({ '/projects/a': 'session-code', '/projects/b': 'session-b' });
    expect(managers.budgets.serialize().limits).toEqual({ plan: 5, 'plan-3': 7 });
    expect(managers.budgets.serialize().entries.map((e) => [e.planId, e.costUsd])).toEqual([['plan', 2], ['plan-3', 4]]);
  });

  it('changes nothing in a second run and leaves the old files as they are', async () => {
    const sources = await editors();
    const before = sources.map((s) => fingerprint(s.storageDir));
    const session = await mergeAll(sources);
    const content = session.content();
    const shared = fingerprint(common());

    for (const source of sources) expect((await session.merge(source)).status).toBe('already-merged');

    expect(session.content()).toEqual(content);
    expect(fingerprint(common())).toEqual(shared);
    expect(sources.map((s) => fingerprint(s.storageDir))).toEqual(before);
  });

  it('can be repeated after an interruption at every step', async () => {
    const sources = await editors();
    const expected = (await mergeAll(sources)).content();

    for (let failAt = 1; ; failAt++) {
      fs.rmSync(common(), { recursive: true });
      const session = await Session.open(common(), databases);
      await session.merge(sources[0]);

      disk.steps = 0;
      disk.failFrom = failAt;
      const { status } = await session.merge(sources[1]);
      disk.failFrom = Infinity;
      if (status === 'merged') {
        expect(failAt).toBeGreaterThan(15);
        break;
      }

      // The window crashed, and the next host reads the disk.
      const next = await Session.open(common(), databases);
      expect(next.generation.mergedSources).toHaveLength(1);
      await next.merge(sources[0]);
      await next.merge(sources[1]);
      if (!databases) await next.openDatabases();
      expect(next.content(), `crash at step ${failAt}`).toEqual(expected);

      // The window goes on, and the disk has space again.
      fs.rmSync(common(), { recursive: true });
      const same = await Session.open(common(), databases);
      await same.merge(sources[0]);
      disk.steps = 0;
      disk.failFrom = failAt;
      expect((await same.merge(sources[1])).status).toBe('failed');
      disk.failFrom = Infinity;
      expect((await same.merge(sources[1])).status).toBe('merged');
      if (!databases) await same.openDatabases();
      expect(same.content(), `error at step ${failAt}`).toEqual(expected);
    }
  }, 120_000);
});

describe('mergeLegacySource', () => {
  it('keeps what a running session did before and during the merge', async () => {
    const session = await Session.open(common());
    const { managers } = session;
    session.database!.insertEvent(event('live-1'));
    managers.plans.loadPlan('# Live\n- [ ] 1.1 Task', path.resolve('/projects/c/PLAN.md'));
    managers.signingToken.set('c'.repeat(48));
    let during = false;
    disk.afterRead = (file) => {
      // Once the files of the new generation are being written.
      if (during || !file.endsWith(TELEMETRY_FILE)) return;
      during = true;
      const timer = setInterval(() => {
        if (!fs.existsSync(path.join(common(), 'generation-2', DATABASE_FILE))) return;
        clearInterval(timer);
        session.database!.queueInsert(event('live-2'));
        managers.knowledge.write('stack', 'live', 'workspace', 'user', 'user');
        managers.costs.record({ agentId: 'live', sessionId: 'live', source: 'otel', costUsd: 9, timestamp: T0 });
      }, 0);
      closers.push(() => clearInterval(timer));
    };
    const [source] = await editors();

    expect(await session.merge(source)).toMatchObject({ status: 'merged', addedEvents: 3 });

    session.database!.flushSync();
    expect(session.database!.getEventCount()).toBe(5);
    expect(session.database!.isDirty()).toBe(true);
    expect(session.telemetry!.isDirty()).toBe(true);
    expect(managers.knowledge.read('stack')[0].value).toBe('live');
    expect(managers.knowledge.read('only-code')).toHaveLength(1);
    expect(Object.fromEntries(managers.costs.ledger.allTotals())).toEqual({ live: 9, 'claude-1': 2, both: 1 });
    expect(managers.plans.getAllPlans().map((p) => p.name)).toEqual(['Live', 'Older']);
    expect(managers.plans.getActivePlanId()).toBe('plan');
    expect(managers.signingToken.get()).toBe('c'.repeat(48));
  });

  it('makes replicas ask for the merged state', async () => {
    const session = await Session.open(common());
    const replica = new StateHub();
    registerSharedSlices(replica, createManagers());
    replica.restore(session.hub.snapshot());
    const [source] = await editors();
    await session.merge(source);

    const changes = session.hub.flush();
    expect(changes).toHaveLength(1);
    expect(replica.apply(changes[0])).toBe('gap');
    replica.restore(session.hub.snapshot());
    expect(replica.snapshot()).toEqual(session.hub.snapshot());
  });

  it('merges sources that arrive at the same time one after another', async () => {
    const session = await Session.open(common());
    const sources = await editors();
    const reports = await Promise.all([...sources, ...sources].map((s) => session.merge(s)));
    expect(reports.map((r) => r.status)).toEqual(['merged', 'merged', 'already-merged', 'already-merged']);
    expect(session.telemetry!.queryRollups()[0].costUsd).toBe(0.75);
    expect(session.generation.mergedSources).toHaveLength(2);
  });

  it.each([
    ['is cut off', (data: Buffer) => data.subarray(0, data.length - 4096)],
    ['is empty', () => Buffer.alloc(0)],
    ['has damaged pages', (data: Buffer) => Buffer.concat([data.subarray(0, 4096), Buffer.alloc(data.length - 4096, 7)])],
  ])('reports a database that %s, and merges the other editor', async (_name, damage) => {
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 200 });
    const [code, cursor] = await editors();
    const file = path.join(code.storageDir, DATABASE_FILE);
    const intact = fs.readFileSync(file);
    fs.writeFileSync(file, damage(intact));
    const session = await Session.open(common());

    const report = await session.merge(code);
    expect(report).toMatchObject({ status: 'failed', reason: 'unreadable-source', storageDir: code.storageDir });
    expect(JSON.stringify(report)).toContain(DATABASE_FILE);
    expect((await session.merge(cursor)).status).toBe('merged');
    expect(session.generation.mergedSources).toHaveLength(1);
    expect(session.managers.medals.get().unlockedAchievements).not.toContain('code');

    fs.writeFileSync(file, intact);
    expect((await session.merge(code)).status).toBe('merged');
    vi.useRealTimers();
  });

  it('treats a path that cannot be read as an error, not as missing', async () => {
    const source = await oldEditor('Code', { state: codeData().state });
    fs.mkdirSync(path.join(source.storageDir, DATABASE_FILE));
    const session = await Session.open(common());
    expect(await session.merge(source)).toMatchObject({ status: 'failed', reason: 'unreadable-source' });
    expect(session.managers.plans.getAllPlans()).toEqual([]);
  });

  it('reads again when an older version writes the file meanwhile', async () => {
    const [source] = await editors();
    const file = path.join(source.storageDir, DATABASE_FILE);
    const db = await EventHorizonDB.create(fs.readFileSync(file));
    db.insertEvent(event('written-later'));
    const newer = db.save();
    db.close();
    let reads = 0;
    disk.afterRead = (name) => {
      if (name === file && ++reads === 1) fs.writeFileSync(file, newer);
    };
    const session = await Session.open(common());
    expect(await session.merge(source)).toMatchObject({ status: 'merged', addedEvents: 4 });
    expect(reads).toBe(2);
  });

  it('merges an editor that has only saved values', async () => {
    const source = await oldEditor('Old', {
      state: {
        planBoard: { ...plan(PLAN_FILE, 'Single', T0), id: undefined },
        sharedKnowledge: [note('stack', 'from globalState')],
        agentHandles: { v: 1, entries: [{ route: 'a::@lead', agentId: 'x' }] },
      },
    });
    const session = await Session.open(common());
    expect((await session.merge(source)).status).toBe('merged');
    expect(session.managers.plans.getPlan('legacy-plan')).toMatchObject({ name: 'Single', status: 'active' });
    expect(session.database!.queryKnowledge()[0]).toMatchObject({ key: 'stack', value: 'from globalState', authorId: 'claude-1' });
    expect(session.managers.messages.serializeHandles()).toEqual([]);
  });

  it('takes saved entries that were written while the database was off', async () => {
    const data = codeData();
    data.state!.sharedKnowledge = [note('written-later', 'x', T0 + 50), note('deleted-since', 'x', T0 - 1)];
    const session = await Session.open(common());
    await session.merge(await oldEditor('Code', data));
    expect(session.managers.knowledge.read('written-later')).toHaveLength(1);
    expect(session.managers.knowledge.read('deleted-since')).toEqual([]);
  });

  it('refuses invalid sources and leaves out invalid items', async () => {
    const session = await Session.open(common());
    const state = {};
    for (const source of [
      null, {}, { storageDir: 'relative', state }, { storageDir: path.join(root, 'x\0'), state }, { storageDir: root },
      { storageDir: common(), state }, { storageDir: path.join(common(), 'generation-1'), state },
    ]) {
      expect(await session.merge(source as LegacySource)).toMatchObject({ status: 'failed', reason: 'invalid-source' });
    }

    const hostile = JSON.parse(`{
      "planBoards": [null, 7, { "id": 3 }, { "id": "ok", "sourceFile": "inline", "tasks": [null, { "id": "1", "notes": "x", "blockedBy": 4 }] }],
      "agentRoles": [], "agentProfiles": { "a": 1 }, "modelTierStats": { "stats": [{}] }, "sessionStore": { "__proto__": "x", "a": 1 },
      "budgetState": { "limits": { "__proto__": 4, "a": "x" }, "entries": [{}] }, "sharedKnowledge": [{ "key": "a" }],
      "medals": { "unlockedAchievements": "x", "achievementTiers": { "a": "x" } }, "singularityStats": [1], "eventServerToken": 5
    }`) as LegacySource['state'];
    expect((await session.merge({ storageDir: path.join(root, 'none'), state: hostile })).status).toBe('merged');
    const [board] = session.managers.plans.getAllPlans();
    expect(board).toMatchObject({ id: 'ok', status: 'active', tasks: [{ id: '1', status: 'pending', notes: [], blockedBy: [] }] });
    expect(({} as Record<string, unknown>).a).toBeUndefined();
    expect(session.managers.medals.get().unlockedAchievements).toEqual([]);
    expect(session.managers.singularity.get()).toBeNull();
    expect(session.managers.signingToken.get()).toBeNull();
  });

  it('ends without effect when the window loses the host role', async () => {
    const [source] = await editors();
    const session = await Session.open(common());
    const content = session.hub.snapshot();
    disk.afterRead = (file) => {
      if (file.endsWith(TELEMETRY_FILE)) session.host = false;
    };
    expect(await session.merge(source)).toMatchObject({ status: 'failed', reason: 'not-host' });
    expect(session.hub.snapshot()).toEqual(content);
    expect(fs.readdirSync(common()).sort()).toEqual(['current.json', 'generation-1']);
  });

  it('never reports the signing token', async () => {
    const session = await Session.open(common());
    const reports = [];
    for (const source of await editors()) reports.push(await session.merge(source));
    expect(JSON.stringify(reports)).not.toMatch(/a{48}|b{48}/);
  });
});
