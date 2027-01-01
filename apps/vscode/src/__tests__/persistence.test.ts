/**
 * EventHorizonDB tests — SQLite persistence CRUD, FTS search, pruning, temporal validity.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import initSqlJs from 'sql.js';
import { EventHorizonDB } from '../persistence.js';
import type { AgentEvent } from '@event-horizon/core';
import type { PersistedKnowledgeEntry, AgentSession, CostLedgerRow } from '../persistence.js';
import { GRAPH_SCHEMA_SQL } from '../projectGraph/schema.js';

function makeEvent(overrides?: Partial<AgentEvent>): AgentEvent {
  return {
    id: `evt-${Math.random().toString(36).slice(2, 8)}`,
    agentId: 'agent-1',
    agentName: 'Agent 1',
    agentType: 'claude-code',
    type: 'tool.call',
    timestamp: Date.now(),
    payload: { tool: 'Read', file: 'src/main.ts' },
    ...overrides,
  };
}

function makeKnowledge(overrides?: Partial<PersistedKnowledgeEntry>): PersistedKnowledgeEntry {
  return {
    id: `k-${Math.random().toString(36).slice(2, 8)}`,
    key: 'test-key',
    value: 'test-value',
    scope: 'workspace',
    author: 'tester',
    timestamp: Date.now(),
    validFrom: Date.now(),
    ...overrides,
  };
}

describe('EventHorizonDB', () => {
  let db: EventHorizonDB;

  beforeEach(async () => {
    db = await EventHorizonDB.create();
  });

  afterEach(() => {
    db.close();
  });

  // ── Schema ─────────────────────────────────────────────────────────────

  describe('schema creation', () => {
    it('initializes tables and indexes', () => {
      // Should not throw — tables exist
      expect(db.getEventCount()).toBe(0);
      expect(db.queryEvents()).toEqual([]);
      expect(db.queryKnowledge()).toEqual([]);
      expect(db.getSessions()).toEqual([]);
    });
  });

  // ── Event CRUD ─────────────────────────────────────────────────────────

  describe('event CRUD', () => {
    it('inserts and queries event by agentId', () => {
      const event = makeEvent({ agentId: 'a1' });
      db.insertEvent(event);

      const results = db.queryEvents({ agentId: 'a1' });
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(event.id);
      expect(results[0].agentId).toBe('a1');
      expect(results[0].payload).toEqual({ tool: 'Read', file: 'src/main.ts' });
    });

    it('queries by event type', () => {
      db.insertEvent(makeEvent({ type: 'tool.call' }));
      db.insertEvent(makeEvent({ type: 'agent.spawn' }));
      db.insertEvent(makeEvent({ type: 'tool.call' }));

      const results = db.queryEvents({ type: 'tool.call' });
      expect(results).toHaveLength(2);
    });

    it('queries by time range', () => {
      const now = Date.now();
      db.insertEvent(makeEvent({ timestamp: now - 60000 }));
      db.insertEvent(makeEvent({ timestamp: now - 30000 }));
      db.insertEvent(makeEvent({ timestamp: now }));

      const results = db.queryEvents({ since: now - 45000, until: now - 15000 });
      expect(results).toHaveLength(1);
    });

    it('queries by workspace and category', () => {
      db.insertEvent(makeEvent(), '/project-a', 'tool');
      db.insertEvent(makeEvent(), '/project-b', 'agent');
      db.insertEvent(makeEvent(), '/project-a', 'agent');

      expect(db.queryEvents({ workspace: '/project-a' })).toHaveLength(2);
      expect(db.queryEvents({ category: 'agent' })).toHaveLength(2);
      expect(db.queryEvents({ workspace: '/project-a', category: 'tool' })).toHaveLength(1);
    });

    it('respects limit and offset', () => {
      for (let i = 0; i < 10; i++) {
        db.insertEvent(makeEvent({ timestamp: Date.now() + i }));
      }

      expect(db.queryEvents({ limit: 3 })).toHaveLength(3);
      expect(db.queryEvents({ limit: 5, offset: 8 })).toHaveLength(2);
    });

    it('ignores duplicate event IDs', () => {
      const event = makeEvent({ id: 'dup-1' });
      db.insertEvent(event);
      db.insertEvent(event); // duplicate — should be ignored

      expect(db.getEventCount()).toBe(1);
    });

    it('returns correct event count', () => {
      db.insertEvent(makeEvent());
      db.insertEvent(makeEvent());
      db.insertEvent(makeEvent());

      expect(db.getEventCount()).toBe(3);
    });
  });

  // ── FTS Search ─────────────────────────────────────────────────────────

  describe('FTS search', () => {
    it('searches events by payload content', () => {
      db.insertEvent(makeEvent({ payload: { tool: 'Read', file: 'auth.ts' } }));
      db.insertEvent(makeEvent({ payload: { tool: 'Write', file: 'utils.ts' } }));

      const results = db.searchEvents('auth');
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].payload).toEqual({ tool: 'Read', file: 'auth.ts' });
    });

    it('returns empty for non-matching queries', () => {
      db.insertEvent(makeEvent({ payload: { tool: 'Read', file: 'main.ts' } }));

      const results = db.searchEvents('nonexistent_xyz');
      expect(results).toHaveLength(0);
    });
  });

  it('finds the folder in which an agent worked at a time', () => {
    const add = (id: string, agentId: string, timestamp: number, payload: Record<string, unknown>) =>
      db.insertEvent({ id, agentId, agentName: agentId, agentType: 'claude-code', type: 'tool.call', timestamp, payload });
    add('1', 'a', 10, { cwd: '/work/one' });
    add('2', 'a', 20, { cwd: '/' });
    add('3', 'a', 30, {});
    add('4', 'a', 40, { cwd: '/work/two' });
    add('5', 'b', 10, { cwd: 5 });
    const at = (agentId: string, time: number) => ({ agentId, at: time });
    expect(db.findAgentFolders([at('a', 35), at('a', 45), at('a', 5), at('b', 50), at('c', 50)]))
      .toEqual(['/work/one', '/work/two', '/work/one', null, null]);
    expect(db.findAgentFolders([])).toEqual([]);
  });

  // ── Knowledge CRUD ─────────────────────────────────────────────────────

  describe('knowledge CRUD', () => {
    it('inserts and queries knowledge', () => {
      const entry = makeKnowledge({ key: 'api-endpoint', value: '/v1/users' });
      db.insertKnowledge(entry);

      const results = db.queryKnowledge({ scope: 'workspace' });
      expect(results).toHaveLength(1);
      expect(results[0].key).toBe('api-endpoint');
      expect(results[0].value).toBe('/v1/users');
    });

    it('queries by scope', () => {
      db.insertKnowledge(makeKnowledge({ scope: 'workspace' }));
      db.insertKnowledge(makeKnowledge({ scope: 'plan', planId: 'plan-1' }));

      expect(db.queryKnowledge({ scope: 'workspace' })).toHaveLength(1);
      expect(db.queryKnowledge({ scope: 'plan', planId: 'plan-1' })).toHaveLength(1);
    });

    it('deletes knowledge', () => {
      const entry = makeKnowledge({ id: 'k-del' });
      db.insertKnowledge(entry);
      expect(db.queryKnowledge()).toHaveLength(1);

      db.deleteKnowledge('k-del');
      expect(db.queryKnowledge()).toHaveLength(0);
    });

    it('upserts on same id', () => {
      db.insertKnowledge(makeKnowledge({ id: 'k-1', value: 'original' }));
      db.insertKnowledge(makeKnowledge({ id: 'k-1', value: 'updated' }));

      const results = db.queryKnowledge();
      expect(results).toHaveLength(1);
      expect(results[0].value).toBe('updated');
    });
  });

  // ── Temporal Validity ──────────────────────────────────────────────────

  describe('temporal validity', () => {
    it('excludes expired entries by default', () => {
      const now = Date.now();
      db.insertKnowledge(makeKnowledge({ id: 'k-active', validFrom: now, validUntil: now + 100000 }));
      db.insertKnowledge(makeKnowledge({ id: 'k-expired', validFrom: now - 200000, validUntil: now - 100000 }));

      const defaultResults = db.queryKnowledge();
      expect(defaultResults).toHaveLength(1);
      expect(defaultResults[0].id).toBe('k-active');
    });

    it('includes expired entries when requested', () => {
      const now = Date.now();
      db.insertKnowledge(makeKnowledge({ id: 'k-active', validFrom: now }));
      db.insertKnowledge(makeKnowledge({ id: 'k-expired', validFrom: now - 200000, validUntil: now - 100000 }));

      const allResults = db.queryKnowledge({ includeExpired: true });
      expect(allResults).toHaveLength(2);
    });

    it('entries with null validUntil never expire', () => {
      db.insertKnowledge(makeKnowledge({ validFrom: Date.now() - 1000000 }));

      const results = db.queryKnowledge();
      expect(results).toHaveLength(1);
    });
  });

  // ── Agent Sessions ─────────────────────────────────────────────────────

  describe('agent sessions', () => {
    it('inserts and queries sessions', () => {
      const session: AgentSession = {
        agentId: 'a1',
        agentName: 'Claude',
        agentType: 'claude-code',
        sessionStart: Date.now() - 60000,
        cwd: '/workspace',
        totalTokensIn: 5000,
        totalTokensOut: 2000,
        totalCostUsd: 0.05,
        eventCount: 42,
      };
      db.upsertSession(session);

      const results = db.getSessions();
      expect(results).toHaveLength(1);
      expect(results[0].agentId).toBe('a1');
      expect(results[0].totalTokensIn).toBe(5000);
      expect(results[0].eventCount).toBe(42);
    });

    it('updates session end on upsert', () => {
      const start = Date.now() - 60000;
      db.upsertSession({
        agentId: 'a1', agentType: 'claude-code', sessionStart: start,
        totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount: 0,
      });

      db.upsertSession({
        agentId: 'a1', agentType: 'claude-code', sessionStart: start,
        sessionEnd: Date.now(), totalTokensIn: 5000, totalTokensOut: 2000, totalCostUsd: 0.1, eventCount: 100,
      });

      const results = db.getSessions();
      expect(results).toHaveLength(1);
      expect(results[0].sessionEnd).toBeDefined();
      expect(results[0].eventCount).toBe(100);
    });

    it('filters sessions by since', () => {
      const now = Date.now();
      db.upsertSession({
        agentId: 'a1', agentType: 'claude-code', sessionStart: now - 100000,
        totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount: 0,
      });
      db.upsertSession({
        agentId: 'a2', agentType: 'opencode', sessionStart: now - 10000,
        totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount: 0,
      });

      expect(db.getSessions(now - 50000)).toHaveLength(1);
    });
  });

  // ── Pruning ────────────────────────────────────────────────────────────

  describe('pruning', () => {
    it('deletes events older than threshold', () => {
      const now = Date.now();
      db.insertEvent(makeEvent({ id: 'old', timestamp: now - 40 * 24 * 60 * 60 * 1000 })); // 40 days ago
      db.insertEvent(makeEvent({ id: 'recent', timestamp: now - 5 * 24 * 60 * 60 * 1000 })); // 5 days ago

      const deleted = db.pruneEvents(30 * 24 * 60 * 60 * 1000); // prune > 30 days
      expect(deleted).toBe(1);
      expect(db.getEventCount()).toBe(1);

      const remaining = db.queryEvents();
      expect(remaining[0].id).toBe('recent');
    });

    it('returns 0 when nothing to prune', () => {
      db.insertEvent(makeEvent({ timestamp: Date.now() }));
      const deleted = db.pruneEvents(30 * 24 * 60 * 60 * 1000);
      expect(deleted).toBe(0);
    });
  });

  // ── Persistence (save/load) ────────────────────────────────────────────

  describe('save and reload', () => {
    it('exports and reimports database', async () => {
      // Insert data
      db.insertEvent(makeEvent({ id: 'persist-1', agentId: 'a1' }));
      db.insertKnowledge(makeKnowledge({ id: 'k-persist', key: 'saved-key', value: 'saved-value' }));

      // Export
      const buffer = db.save();
      expect(buffer).toBeInstanceOf(Uint8Array);
      expect(buffer.length).toBeGreaterThan(0);

      // Close and reload
      db.close();
      const db2 = await EventHorizonDB.create(buffer);

      // Verify data survived
      const events = db2.queryEvents({ agentId: 'a1' });
      expect(events).toHaveLength(1);
      expect(events[0].id).toBe('persist-1');

      const knowledge = db2.queryKnowledge();
      expect(knowledge).toHaveLength(1);
      expect(knowledge[0].key).toBe('saved-key');

      db2.close();
    });
  });

  // ── Cost ledger + dirty-flag ───────────────────────────────────────────

  describe('cost ledger', () => {
    const DAY = 24 * 60 * 60 * 1000;
    function makeCost(overrides?: Partial<CostLedgerRow>): CostLedgerRow {
      return {
        id: `c-${Math.random().toString(36).slice(2, 8)}`,
        agentId: 'agent-1',
        source: 'otel',
        costUsd: 1,
        timestamp: Date.now(),
        ...overrides,
      };
    }

    it('creates the table on a fresh DB and keeps it after reopen', async () => {
      expect(db.queryCostByAgent('agent-1')).toEqual([]);
      db.upsertCostEntry(makeCost({ id: 'c1' }));
      const buffer = db.save();
      db.close();
      db = await EventHorizonDB.create(buffer);
      expect(db.queryCostByAgent('agent-1')).toHaveLength(1);
    });

    it('adds the table to an existing DB file that lacks it', async () => {
      const SQL = await initSqlJs();
      const old = new SQL.Database();
      old.run('CREATE TABLE eh_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const buffer = old.export();
      old.close();
      db.close();
      db = await EventHorizonDB.create(buffer);
      db.upsertCostEntry(makeCost({ id: 'c1' }));
      expect(db.queryCostByAgent('agent-1')).toHaveLength(1);
    });

    it('round-trips an entry and upserts by id', () => {
      const entry = makeCost({
        id: 'c1', sessionId: 's1', planId: 'p1', model: 'claude-opus-5-5', source: 'statusline',
        costUsd: 0.5, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreationTokens: 40,
      });
      db.upsertCostEntry(entry);
      expect(db.queryCostByAgent('agent-1')).toEqual([entry]);

      db.upsertCostEntry({ ...entry, costUsd: 0.75 });
      const rows = db.queryCostByAgent('agent-1');
      expect(rows).toHaveLength(1);
      expect(rows[0].costUsd).toBe(0.75);
    });

    it('marks the DB dirty on write', () => {
      db.save();
      expect(db.isDirty()).toBe(false);
      db.upsertCostEntry(makeCost());
      expect(db.isDirty()).toBe(true);
    });

    it('computes per-agent totals with since and plan filters', () => {
      const now = Date.now();
      db.upsertCostEntry(makeCost({ id: 'a', agentId: 'a1', costUsd: 1, inputTokens: 5, planId: 'p1', timestamp: now }));
      db.upsertCostEntry(makeCost({ id: 'b', agentId: 'a1', costUsd: 2, inputTokens: 7, planId: 'p2', timestamp: now - 10 * DAY }));
      db.upsertCostEntry(makeCost({ id: 'c', agentId: 'a2', costUsd: 4, planId: 'p1', timestamp: now }));

      const all = db.queryCostTotals();
      expect(all.map((t) => [t.agentId, t.costUsd])).toEqual([['a2', 4], ['a1', 3]]);
      expect(all.find((t) => t.agentId === 'a1')).toMatchObject({ inputTokens: 12, entryCount: 2 });

      expect(db.queryCostTotals({ since: now - DAY }).map((t) => t.agentId).sort()).toEqual(['a1', 'a2']);
      expect(db.queryCostTotals({ since: now - DAY }).find((t) => t.agentId === 'a1')?.costUsd).toBe(1);
      expect(db.queryCostTotals({ planId: 'p2' })).toHaveLength(1);
    });

    it('prunes entries older than the threshold', () => {
      const now = Date.now();
      db.upsertCostEntry(makeCost({ id: 'old', timestamp: now - 40 * DAY }));
      db.upsertCostEntry(makeCost({ id: 'new', timestamp: now }));
      expect(db.pruneCostLedger(30 * DAY)).toBe(1);
      expect(db.queryCostByAgent('agent-1').map((r) => r.id)).toEqual(['new']);
      expect(db.pruneCostLedger(30 * DAY)).toBe(0);
    });
  });

  describe('merging another database', () => {
    let other: EventHorizonDB;
    beforeEach(async () => { other = await EventHorizonDB.create(); });
    afterEach(() => other.close());

    const session = (eventCount: number): AgentSession => ({
      agentId: 'a', agentType: 'x', sessionStart: 1, totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount,
    });
    const costEntry = (costUsd: number, timestamp: number): CostLedgerRow =>
      ({ id: 'a|a|otel', agentId: 'a', source: 'otel', costUsd, timestamp });

    it('copies events in several steps, skips known ones and can be repeated', async () => {
      other.atomically(() => {
        for (let i = 0; i < 2500; i++) other.insertEvent(makeEvent({ id: `e${i}` }));
      });
      db.insertEvent(makeEvent({ id: 'e7', agentId: 'kept' }));
      db.insertEvent(makeEvent({ id: 'own' }));
      db.save();

      expect(await db.copyEventsFrom(other)).toBe(2499);
      expect(db.isDirty()).toBe(true);
      expect(await db.copyEventsFrom(other)).toBe(0);
      expect(db.getEventCount()).toBe(2501);
      expect(db.queryEvents({ agentId: 'kept' })).toHaveLength(1);
    });

    it('goes on when the target is used and saved between two steps', async () => {
      other.atomically(() => {
        for (let i = 0; i < 2500; i++) other.insertEvent(makeEvent({ id: `e${i}` }));
      });
      const copied = db.copyEventsFrom(other);
      db.insertEvent(makeEvent({ id: 'own' }));
      db.save();
      expect(await copied).toBe(2500);
      expect(db.getEventCount()).toBe(2501);
    });

    it('keeps the session with more events and the newer cost entry', () => {
      db.upsertSession(session(3));
      db.mergeSessions([session(2)]);
      expect(db.getSessions()[0].eventCount).toBe(3);
      db.mergeSessions([session(4)]);
      expect(db.getSessions()[0].eventCount).toBe(4);

      db.upsertCostEntry(costEntry(5, 10));
      db.mergeCostEntries([costEntry(9, 9)]);
      expect(db.getCostEntries()[0].costUsd).toBe(5);
      db.mergeCostEntries([costEntry(4, 11)]);
      expect(db.getCostEntries()).toHaveLength(1);
      expect(db.getCostEntries()[0].costUsd).toBe(4);
    });

    it('takes back all changes when the work fails', () => {
      expect(() => db.atomically(() => {
        db.upsertCostEntry(costEntry(1, 1));
        throw new Error('no');
      })).toThrow('no');
      expect(db.getCostEntries()).toEqual([]);
    });

    it('refuses a damaged database when asked to verify it', async () => {
      other.insertEvent(makeEvent());
      const data = other.save();
      await expect(EventHorizonDB.create(data, { verify: true }).then((d) => d.close())).resolves.toBeUndefined();
      data.fill(7, 4096);
      await expect(EventHorizonDB.create(data, { verify: true })).rejects.toThrow();
    });
  });

  describe('search', () => {
    const ids = (events: AgentEvent[]): string[] => events.map((e) => e.id);
    const add = (id: string, timestamp: number, payload: Record<string, unknown>, workspace?: string): void => {
      db.insertEvent(makeEvent({ id, timestamp, payload }), workspace);
    };

    it('looks through all events, not only the newest', () => {
      add('old', 1, { command: 'needle' });
      for (let i = 0; i < 200; i++) add(`new-${i}`, 10 + i, { command: 'hay' });
      expect(ids(db.searchEvents('needle', 5))).toEqual(['old']);
    });

    it('wants all words in any order and case, and takes signs as they are', () => {
      add('both', 1, { command: 'Run TESTS 100% of a_b' });
      add('one', 2, { command: 'run 1000 of aXb' });
      expect(ids(db.searchEvents('tests run'))).toEqual(['both']);
      expect(ids(db.searchEvents('100%'))).toEqual(['both']);
      expect(ids(db.searchEvents('a_b'))).toEqual(['both']);
    });

    it('finds the path of a Windows file', () => {
      add('file', 1, { filePath: 'C:\\Work\\shop\\index.ts' });
      expect(ids(db.searchEvents('C:\\Work\\shop'))).toEqual(['file']);
    });

    it('applies the folders before the limit, and knows the folders of the rest', () => {
      add('a', 1, { x: 'needle' }, '/a');
      add('none', 2, { x: 'needle' });
      for (let i = 0; i < 10; i++) add(`b${i}`, 3 + i, { x: 'needle' }, '/b');
      expect(ids(db.searchEvents('needle', { workspaces: ['/a'], limit: 1 }))).toEqual(['a']);
      expect(ids(db.searchEvents('needle', { workspaces: [null], limit: 1 }))).toEqual(['none']);
      expect(db.searchEvents('needle', { workspaces: [] })).toEqual([]);
      expect(db.eventWorkspaces()).toEqual(['/a', '/b', null]);
      expect(db.searchWorkspaces('needle', { workspaces: ['/b', null] }).sort()).toEqual(['/b', null].sort());
      expect(db.searchWorkspaces('nothing')).toEqual([]);
    });
  });

  describe('getDbSizeBytes', () => {
    it('does not reset the dirty flag', () => {
      db.insertEvent(makeEvent());
      expect(db.isDirty()).toBe(true);
      expect(db.getDbSizeBytes()).toBeGreaterThan(0);
      expect(db.isDirty()).toBe(true);

      db.save();
      expect(db.isDirty()).toBe(false);
      db.getDbSizeBytes();
      expect(db.isDirty()).toBe(false);
    });
  });

  // ── v3.0.0-dev → v3.0.0 graph migration ──────────────────────────────────

  describe('graph table migration', () => {
    async function buildBufferWithGraphTables(): Promise<Uint8Array> {
      const SQL = await initSqlJs();
      const fixture = new SQL.Database();
      try {
        fixture.run(GRAPH_SCHEMA_SQL);
      } catch {
        /* FTS may be unavailable; non-FTS graph tables still land */
      }
      const buf = fixture.export();
      fixture.close();
      return buf;
    }

    async function tableExists(buf: Uint8Array, name: string): Promise<boolean> {
      const SQL = await initSqlJs();
      const tmp = new SQL.Database(buf);
      const res = tmp.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]);
      tmp.close();
      return res.length > 0 && res[0].values.length > 0;
    }

    async function metaValue(buf: Uint8Array, key: string): Promise<string | null> {
      const SQL = await initSqlJs();
      const tmp = new SQL.Database(buf);
      const res = tmp.exec(`SELECT value FROM eh_meta WHERE key = ?`, [key]);
      tmp.close();
      if (res.length === 0 || res[0].values.length === 0) return null;
      return res[0].values[0][0] as string;
    }

    it('drops graph_* tables and writes the marker on first load of a v3.0.0-dev DB', async () => {
      const fixture = await buildBufferWithGraphTables();
      expect(await tableExists(fixture, 'graph_nodes')).toBe(true);

      const migratedDb = await EventHorizonDB.create(fixture);
      const after = migratedDb.save();
      migratedDb.close();

      expect(await tableExists(after, 'graph_nodes')).toBe(false);
      expect(await tableExists(after, 'graph_edges')).toBe(false);
      expect(await tableExists(after, 'graph_file_state')).toBe(false);
      expect(await metaValue(after, 'graph_dropped')).toBe('1');
    });

    it('is idempotent: re-loading the migrated DB does not flag dirty', async () => {
      const fixture = await buildBufferWithGraphTables();
      const dbA = await EventHorizonDB.create(fixture);
      const migrated = dbA.save();
      dbA.close();

      const dbB = await EventHorizonDB.create(migrated);
      // Marker is already present — DROP is skipped, no fresh writes happen.
      expect(dbB.isDirty()).toBe(false);
      const reloaded = dbB.save();
      dbB.close();

      expect(await metaValue(reloaded, 'graph_dropped')).toBe('1');
      expect(await tableExists(reloaded, 'graph_nodes')).toBe(false);
    });

    it('a fresh DB (no fixture) gets the marker without errors', async () => {
      const dbFresh = await EventHorizonDB.create();
      const buf = dbFresh.save();
      dbFresh.close();
      expect(await metaValue(buf, 'graph_dropped')).toBe('1');
    });
  });
});
