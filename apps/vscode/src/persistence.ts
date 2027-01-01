/**
 * SQLite persistence layer for Event Horizon.
 * Uses sql.js (WASM-based SQLite) for zero-native-dependency, cross-platform storage.
 * Stores events, knowledge entries, and agent sessions verbatim (MemPalace principle:
 * never summarize — filter at retrieval time).
 */

import initSqlJs, { type Database, type SqlValue } from 'sql.js';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Resolve the path to sql.js's WASM binary.
 *
 * Tried in order:
 *   1. Alongside the compiled extension output (`<out>/sql-wasm.wasm`) — populated by
 *      the `copy-sql-wasm.mjs` build step and shipped in the VSIX.
 *   2. `node_modules/sql.js/dist/sql-wasm.wasm` via `require.resolve` — works in dev
 *      (tsc compile) and unit tests (vitest) where node_modules is available.
 *   3. Whatever sql.js's default is — last-resort fallback.
 *
 * Without this, packaged extensions crash on activation with
 * `ENOENT: no such file or directory, open '<install>/out/sql-wasm.wasm'`
 * because sql.js looks next to its own JS file, which gets inlined into
 * `out/extension.js` by esbuild and leaves the WASM orphaned.
 */
export function locateSqlWasm(file: string): string {
  const nearby = path.join(__dirname, file);
  if (fs.existsSync(nearby)) return nearby;
  try {
    return require.resolve(`sql.js/dist/${file}`);
  } catch {
    return file;
  }
}
import type { AgentEvent } from '@event-horizon/core';
import { GRAPH_SCHEMA_DROP_SQL } from './projectGraph/schema.js';
import type { CostSource } from './costResolver.js';

// ── Types ──────────────────────────────────────────────────────────────────

export interface PersistedKnowledgeEntry {
  id: string;
  key: string;
  value: string;
  scope: 'workspace' | 'plan';
  planId?: string;
  author: string;
  timestamp: number;
  tags?: string[];
  validFrom: number;
  validUntil?: number;
  /** Agent ID or 'user'. Columns from here on were added later — see ensureKnowledgeColumns. */
  authorId?: string;
  createdAt?: number;
  tier?: string;
  source?: string;
  projectRoot?: string;
  assignment?: string;
}

export interface AgentSession {
  agentId: string;
  agentName?: string;
  agentType: string;
  sessionStart: number;
  sessionEnd?: number;
  cwd?: string;
  totalTokensIn: number;
  totalTokensOut: number;
  totalCostUsd: number;
  eventCount: number;
}

/** One durable cost record. Survives the owning agent being terminated or purged. */
export interface CostLedgerRow {
  id: string;
  agentId: string;
  sessionId?: string;
  planId?: string;
  model?: string;
  source: CostSource;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  timestamp: number;
}

export interface CostTotal {
  agentId: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  entryCount: number;
}

export interface EventQueryOptions {
  agentId?: string;
  type?: string;
  since?: number;
  until?: number;
  workspace?: string;
  category?: string;
  limit?: number;
  offset?: number;
}

export interface EventSearchOptions {
  agentId?: string;
  type?: string;
  since?: number;
  /** Working folders as stored with the events; null stands for events without one. */
  workspaces?: Array<string | null>;
  /** Leaves out tool calls that were saved with shared knowledge in their input or output. */
  hideKnowledge?: boolean;
  limit?: number;
  offset?: number;
}

/** More words than this do not make a search more exact. */
const MAX_SEARCH_WORDS = 12;

// ── Schema ─────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_name TEXT,
  agent_type TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload TEXT NOT NULL,
  workspace TEXT,
  category TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_workspace ON events(workspace);

CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  scope TEXT NOT NULL,
  plan_id TEXT,
  author TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  tags TEXT,
  valid_from INTEGER NOT NULL,
  valid_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_knowledge_scope ON knowledge(scope, plan_id);

CREATE TABLE IF NOT EXISTS agent_sessions (
  agent_id TEXT NOT NULL,
  agent_name TEXT,
  agent_type TEXT NOT NULL,
  session_start INTEGER NOT NULL,
  session_end INTEGER,
  cwd TEXT,
  total_tokens_in INTEGER DEFAULT 0,
  total_tokens_out INTEGER DEFAULT 0,
  total_cost_usd REAL DEFAULT 0,
  event_count INTEGER DEFAULT 0,
  PRIMARY KEY (agent_id, session_start)
);
CREATE INDEX IF NOT EXISTS sessions_agent_open ON agent_sessions(agent_id, session_end);

CREATE TABLE IF NOT EXISTS cost_ledger (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_id TEXT,
  plan_id TEXT,
  model TEXT,
  source TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_agent ON cost_ledger(agent_id, timestamp);

CREATE TABLE IF NOT EXISTS eh_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// FTS5 virtual table — created separately since it can fail on some builds
const FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  id, type, agent_id, payload,
  content=events, content_rowid=rowid
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(id, type, agent_id, payload)
  VALUES (new.id, new.type, new.agent_id, new.payload);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, id, type, agent_id, payload)
  VALUES ('delete', old.id, old.type, old.agent_id, old.payload);
END;
`;

/** Columns the knowledge table gained in 3.3.0, when it became the system of record, and in 3.5.0 for projects. */
const KNOWLEDGE_ADDED_COLUMNS: Array<[name: string, type: string]> = [
  ['author_id', 'TEXT'],
  ['created_at', 'INTEGER'],
  ['tier', 'TEXT'],
  ['source', 'TEXT'],
  ['project_root', 'TEXT'],
  ['assignment', 'TEXT'],
];

/**
 * Idempotently add any missing knowledge columns. Databases of older versions
 * already have the table without them, so `CREATE TABLE IF NOT EXISTS`
 * alone can't introduce them. Returns true if the schema changed.
 */
function ensureKnowledgeColumns(db: Database): boolean {
  const info = db.exec('PRAGMA table_info(knowledge)');
  const existing = new Set(info.length > 0 ? info[0].values.map((row) => row[1] as string) : []);
  let changed = false;
  for (const [name, type] of KNOWLEDGE_ADDED_COLUMNS) {
    if (existing.has(name)) continue;
    db.run(`ALTER TABLE knowledge ADD COLUMN ${name} ${type}`);
    changed = true;
  }
  return changed;
}

// ── Several databases ──────────────────────────────────────────────────────

/**
 * Runs `work` in one transaction of `db`, with the tables of `source` readable
 * as `source.<table>`. All sql.js databases of a process share one file system,
 * so no row has to pass through JavaScript.
 */
export function withAttached(db: Database, source: Database, work: () => void): void {
  const file = source.exec('PRAGMA database_list')[0].values[0][2];
  db.run('ATTACH ? AS source', [file]);
  try {
    inTransaction(db, work);
  } finally {
    db.run('DETACH source');
  }
}

export function inTransaction(db: Database, work: () => void): void {
  db.run('BEGIN');
  try {
    work();
    db.run('COMMIT');
  } catch (err) {
    db.run('ROLLBACK');
    throw err;
  }
}

/**
 * Opens a copy of `data`. With `verify`, a damaged or incomplete file is
 * refused; otherwise SQLite reports the damage only when it reads that part.
 */
export async function openDatabase(data?: ArrayLike<number>, verify = false): Promise<Database> {
  const SQL = await initSqlJs({ locateFile: locateSqlWasm });
  const db = new SQL.Database(data && (data instanceof Uint8Array ? data : new Uint8Array(data)));
  try {
    if (verify) {
      const result = db.exec('PRAGMA quick_check(1)')[0]?.values[0]?.[0];
      if (result !== 'ok') throw new Error(`Damaged database: ${String(result)}`);
    }
    // Enable WAL-like performance (pragmas)
    db.run('PRAGMA journal_mode = MEMORY');
    db.run('PRAGMA synchronous = OFF');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Bytes of the file that an export writes, without making one. */
export function databaseBytes(db: Database): number {
  const pragma = (name: string): number => db.exec(`PRAGMA ${name}`)[0].values[0][0] as number;
  return pragma('page_count') * pragma('page_size');
}

interface SearchClause {
  where: string;
  params: SqlValue[];
}

/** Each word must occur in the payload, the agent's name or the event type. */
function wordsClause(query: string): SearchClause {
  const words = query.split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_WORDS);
  return {
    where: words.map(() => `(payload LIKE ? ESCAPE '^' OR agent_name LIKE ? ESCAPE '^' OR type LIKE ? ESCAPE '^')`).join(' AND ') || '1',
    // Payloads are stored as JSON, which writes the backslashes of a Windows path twice.
    params: words.flatMap((word) => Array<string>(3).fill(`%${JSON.stringify(word).slice(1, -1).replace(/[%_^]/g, '^$&')}%`)),
  };
}

/** The cheap conditions come first, because SQLite checks them in this order. */
function searchClause(match: SearchClause, opts: EventSearchOptions): SearchClause {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (opts.agentId) { where.push('agent_id = ?'); params.push(opts.agentId); }
  if (opts.type) { where.push('type = ?'); params.push(opts.type); }
  if (opts.since) { where.push('timestamp >= ?'); params.push(opts.since); }
  if (opts.workspaces) {
    where.push(`(workspace IN (SELECT value FROM json_each(?))${opts.workspaces.includes(null) ? ' OR workspace IS NULL' : ''})`);
    params.push(JSON.stringify(opts.workspaces));
  }
  where.push(match.where);
  params.push(...match.params);
  if (opts.hideKnowledge) {
    const names = ['read_shared', 'write_shared', 'get_shared_summary'].map((name) => `%eh^_${name.replace(/_/g, '^_')}%`);
    const contains = (text: string): string => names.map(() => `${text} LIKE ? ESCAPE '^'`).join(' OR ');
    // The name of the tool alone is no content.
    where.push(`NOT (payload LIKE '%eh^_%^_shared%' ESCAPE '^' AND (${contains("json_remove(payload, '$.toolName')")}))`);
    params.push(...names);
  }
  return { where: where.join(' AND '), params };
}

/** Rows per step of `copyEventsFrom`; a step takes well under 100 ms. */
const COPY_BATCH_ROWS = 1000;

// ── Database class ─────────────────────────────────────────────────────────

export class EventHorizonDB {
  private db: Database;
  private ftsEnabled = false;
  private _dirty = false;

  // Batching — inserts are queued and flushed inside a single transaction
  // every FLUSH_WINDOW_MS so bursty ingestion (transcript watcher, hook
  // storms) doesn't pay the per-INSERT overhead of sql.js + FTS triggers.
  private static readonly FLUSH_WINDOW_MS = 250;
  private pendingInserts: Array<{ event: AgentEvent; workspace?: string; category?: string }> = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(db: Database) {
    this.db = db;
  }

  /**
   * Create or load a database.
   * @param data Optional existing database buffer to load from.
   * @param options.verify Refuse a damaged database instead of opening it.
   */
  static async create(data?: ArrayLike<number>, options: { verify?: boolean } = {}): Promise<EventHorizonDB> {
    const db = await openDatabase(data, options.verify);

    // Create schema
    db.run(SCHEMA_SQL);

    // One-time migration from v3.0.0-dev: graph tables previously lived in
    // this DB; v3.0.0 release moves them to per-workspace `<folder>/.eh/graph.db`.
    // The marker row makes the DROP idempotent on subsequent loads.
    let droppedGraph = false;
    const markerCheck = db.exec(`SELECT 1 FROM eh_meta WHERE key = 'graph_dropped'`);
    if (markerCheck.length === 0 || markerCheck[0].values.length === 0) {
      try {
        db.run(GRAPH_SCHEMA_DROP_SQL);
      } catch {
        /* tables already absent on a fresh install — DROP IF EXISTS is a no-op */
      }
      db.run(`INSERT INTO eh_meta (key, value) VALUES ('graph_dropped', '1')`);
      droppedGraph = true;
    }

    const addedKnowledgeColumns = ensureKnowledgeColumns(db);

    const instance = new EventHorizonDB(db);
    if (droppedGraph || addedKnowledgeColumns) instance._dirty = true;

    // Try to enable FTS5 — may not be available in all sql.js builds
    try {
      db.run(FTS_SQL);
      instance.ftsEnabled = true;
    } catch {
      // FTS5 not available — full-text search will fall back to LIKE queries
    }

    return instance;
  }

  /** Check if the database has unsaved changes. */
  isDirty(): boolean {
    return this._dirty;
  }

  // ── Events ─────────────────────────────────────────────────────────────

  /** False when an event with this ID is already stored. */
  insertEvent(event: AgentEvent, workspace?: string, category?: string): boolean {
    this._insertEventRaw(event, workspace, category);
    return this.db.getRowsModified() > 0;
  }

  /**
   * Queue an event for batched insertion. Inserts are coalesced into a single
   * BEGIN/COMMIT transaction that fires every 250ms, yielding ~3× throughput
   * on event bursts. Call `flushSync()` before shutdown to avoid losing
   * queued events.
   */
  queueInsert(event: AgentEvent, workspace?: string, category?: string): void {
    this.pendingInserts.push({ event, workspace, category });
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => this.flush(), EventHorizonDB.FLUSH_WINDOW_MS);
    }
  }

  /** Flush any queued inserts immediately (e.g. on dispose/deactivate). */
  flushSync(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }

  /** Stop the flush timer and drain the queue. */
  dispose(): void {
    this.flushSync();
  }

  private flush(): void {
    this.flushTimer = null;
    if (this.pendingInserts.length === 0) return;

    const batch = this.pendingInserts;
    this.pendingInserts = [];

    this.db.exec('BEGIN TRANSACTION');
    try {
      for (const { event, workspace, category } of batch) {
        this._insertEventRaw(event, workspace, category);
      }
      this.db.exec('COMMIT');
      this._dirty = true;
    } catch {
      try { this.db.exec('ROLLBACK'); } catch { /* rollback best-effort */ }
    }
  }

  private _insertEventRaw(event: AgentEvent, workspace?: string, category?: string): void {
    this.db.run(
      `INSERT OR IGNORE INTO events (id, type, agent_id, agent_name, agent_type, timestamp, payload, workspace, category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id,
        event.type,
        event.agentId,
        event.agentName ?? null,
        event.agentType,
        event.timestamp,
        JSON.stringify(event.payload),
        workspace ?? event.workspace ?? null,
        category ?? event.category ?? null,
      ]
    );
    this._dirty = true;
  }

  queryEvents(opts: EventQueryOptions = {}): AgentEvent[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (opts.agentId) { conditions.push('agent_id = ?'); params.push(opts.agentId); }
    if (opts.type) { conditions.push('type = ?'); params.push(opts.type); }
    if (opts.since) { conditions.push('timestamp >= ?'); params.push(opts.since); }
    if (opts.until) { conditions.push('timestamp <= ?'); params.push(opts.until); }
    if (opts.workspace) { conditions.push('workspace = ?'); params.push(opts.workspace); }
    if (opts.category) { conditions.push('category = ?'); params.push(opts.category); }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = opts.limit ?? 1000;
    const offset = opts.offset ?? 0;

    const sql = `SELECT id, type, agent_id, agent_name, agent_type, timestamp, payload, workspace, category
                 FROM events ${where}
                 ORDER BY timestamp DESC
                 LIMIT ? OFFSET ?`;

    return this.readEvents(sql, [...params, limit, offset]);
  }

  private readEvents(sql: string, params: SqlValue[]): AgentEvent[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);

    const results: AgentEvent[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      results.push({
        id: row['id'] as string,
        type: row['type'] as AgentEvent['type'],
        agentId: row['agent_id'] as string,
        agentName: (row['agent_name'] as string) ?? '',
        agentType: (row['agent_type'] as string) as AgentEvent['agentType'],
        timestamp: row['timestamp'] as number,
        payload: JSON.parse(row['payload'] as string),
        workspace: (row['workspace'] as string) ?? undefined,
        category: (row['category'] as string) ?? undefined,
      });
    }
    stmt.free();

    return results;
  }

  /** The newest events that contain all words of the query, in any order and case. */
  searchEvents(query: string, options: number | EventSearchOptions = {}): AgentEvent[] {
    const opts = typeof options === 'number' ? { limit: options } : options;
    const run = (match: SearchClause): AgentEvent[] => {
      const { where, params } = searchClause(match, opts);
      return this.readEvents(
        `SELECT id, type, agent_id, agent_name, agent_type, timestamp, payload, workspace, category
         FROM events WHERE ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
        [...params, opts.limit ?? 50, opts.offset ?? 0],
      );
    };
    if (this.ftsEnabled) {
      try {
        return run({ where: 'id IN (SELECT id FROM events_fts WHERE events_fts MATCH ?)', params: [query] });
      } catch { /* the query is not valid in the syntax of FTS */ }
    }
    return run(wordsClause(query));
  }

  /** The working folders of all events that `searchEvents` would find without a limit. */
  searchWorkspaces(query: string, opts: EventSearchOptions = {}): Array<string | null> {
    const { where, params } = searchClause(wordsClause(query), opts);
    const rows = this.db.exec(`SELECT DISTINCT workspace FROM events WHERE ${where}`, params)[0]?.values ?? [];
    return rows.map(([folder]) => folder as string | null);
  }

  /** The working folders of all events; null if some have none. Reads only the index, one step for each folder. */
  eventWorkspaces(): Array<string | null> {
    this.flushSync();
    const rows = this.db.exec(
      `WITH RECURSIVE folder(name) AS (
         SELECT MIN(workspace) FROM events
         UNION ALL SELECT (SELECT MIN(workspace) FROM events WHERE workspace > folder.name) FROM folder WHERE folder.name IS NOT NULL
       )
       SELECT name FROM folder WHERE name IS NOT NULL
       UNION ALL SELECT NULL WHERE EXISTS (SELECT 1 FROM events WHERE workspace IS NULL)`,
    )[0]?.values ?? [];
    return rows.map(([folder]) => folder as string | null);
  }

  /**
   * For each agent and time, the folder that the agent's events named last before
   * it, else first after it. Null if none did.
   */
  findAgentFolders(questions: Array<{ agentId: string; at: number }>): Array<string | null> {
    this.flushSync();
    // Events of an agent are in the index in the order of their rowid, so each
    // search ends at the first match and does not read the whole history.
    const folder = (time: string, order: string): string => `(
      SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.cwd') END AS cwd
      FROM events INDEXED BY idx_events_agent
      WHERE agent_id = asked.agent AND ${time}
        -- Shorter ones are the root of a disk, which some agents report when they know no folder.
        AND CASE WHEN json_valid(payload) THEN length(json_extract(payload, '$.cwd')) > 3 END
      ORDER BY rowid ${order} LIMIT 1)`;
    const rows = this.db.exec(
      `WITH asked AS MATERIALIZED (
         SELECT key AS position, json_extract(value, '$.agentId') AS agent, json_extract(value, '$.at') AS at FROM json_each(?)
       )
       SELECT COALESCE(${folder('timestamp <= asked.at', 'DESC')}, ${folder('timestamp > asked.at', 'ASC')})
       FROM asked ORDER BY position`,
      [JSON.stringify(questions)],
    )[0]?.values ?? [];
    return rows.map(([cwd]) => (typeof cwd === 'string' ? cwd : null));
  }

  getEventCount(): number {
    const result = this.db.exec('SELECT COUNT(*) as cnt FROM events');
    if (result.length === 0) return 0;
    return result[0].values[0][0] as number;
  }

  // ── Knowledge ──────────────────────────────────────────────────────────

  insertKnowledge(entry: PersistedKnowledgeEntry): void {
    this.db.run(
      `INSERT OR REPLACE INTO knowledge (id, key, value, scope, plan_id, author, timestamp, tags, valid_from, valid_until,
                                         author_id, created_at, tier, source, project_root, assignment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.key,
        entry.value,
        entry.scope,
        entry.planId ?? null,
        entry.author,
        entry.timestamp,
        entry.tags ? JSON.stringify(entry.tags) : null,
        entry.validFrom,
        entry.validUntil ?? null,
        entry.authorId ?? null,
        entry.createdAt ?? null,
        entry.tier ?? null,
        entry.source ?? null,
        entry.projectRoot ?? null,
        entry.assignment ?? null,
      ]
    );
    this._dirty = true;
  }

  queryKnowledge(opts: {
    scope?: 'workspace' | 'plan';
    planId?: string;
    includeExpired?: boolean;
  } = {}): PersistedKnowledgeEntry[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (opts.scope) { conditions.push('scope = ?'); params.push(opts.scope); }
    if (opts.planId) { conditions.push('plan_id = ?'); params.push(opts.planId); }
    if (!opts.includeExpired) {
      conditions.push('(valid_until IS NULL OR valid_until > ?)');
      params.push(Date.now());
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM knowledge ${where} ORDER BY timestamp DESC`;

    const stmt = this.db.prepare(sql);
    stmt.bind(params);

    const results: PersistedKnowledgeEntry[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      results.push({
        id: row['id'] as string,
        key: row['key'] as string,
        value: row['value'] as string,
        scope: row['scope'] as 'workspace' | 'plan',
        planId: (row['plan_id'] as string) ?? undefined,
        author: row['author'] as string,
        timestamp: row['timestamp'] as number,
        tags: row['tags'] ? JSON.parse(row['tags'] as string) : undefined,
        validFrom: row['valid_from'] as number,
        validUntil: (row['valid_until'] as number) ?? undefined,
        authorId: (row['author_id'] as string) ?? undefined,
        createdAt: (row['created_at'] as number) ?? undefined,
        tier: (row['tier'] as string) ?? undefined,
        source: (row['source'] as string) ?? undefined,
        projectRoot: (row['project_root'] as string) ?? undefined,
        assignment: (row['assignment'] as string) ?? undefined,
      });
    }
    stmt.free();

    return results;
  }

  deleteKnowledge(id: string): void {
    this.db.run('DELETE FROM knowledge WHERE id = ?', [id]);
    this._dirty = true;
  }

  // ── Agent Sessions ─────────────────────────────────────────────────────

  upsertSession(session: AgentSession): void {
    this.db.run(
      `INSERT OR REPLACE INTO agent_sessions
       (agent_id, agent_name, agent_type, session_start, session_end, cwd, total_tokens_in, total_tokens_out, total_cost_usd, event_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.agentId,
        session.agentName ?? null,
        session.agentType,
        session.sessionStart,
        session.sessionEnd ?? null,
        session.cwd ?? null,
        session.totalTokensIn,
        session.totalTokensOut,
        session.totalCostUsd,
        session.eventCount,
      ]
    );
    this._dirty = true;
  }

  getSessions(since?: number): AgentSession[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (since) { conditions.push('session_start >= ?'); params.push(since); }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM agent_sessions ${where} ORDER BY session_start DESC`;

    const stmt = this.db.prepare(sql);
    stmt.bind(params);

    const results: AgentSession[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      results.push({
        agentId: row['agent_id'] as string,
        agentName: (row['agent_name'] as string) ?? undefined,
        agentType: row['agent_type'] as string,
        sessionStart: row['session_start'] as number,
        sessionEnd: (row['session_end'] as number) ?? undefined,
        cwd: (row['cwd'] as string) ?? undefined,
        totalTokensIn: row['total_tokens_in'] as number,
        totalTokensOut: row['total_tokens_out'] as number,
        totalCostUsd: row['total_cost_usd'] as number,
        eventCount: row['event_count'] as number,
      });
    }
    stmt.free();

    return results;
  }

  getOpenSession(agentId: string): AgentSession | null {
    const stmt = this.db.prepare(
      `SELECT * FROM agent_sessions WHERE agent_id = ? AND session_end IS NULL LIMIT 1`
    );
    stmt.bind([agentId]);
    const found = stmt.step();
    const row = found ? stmt.getAsObject() : null;
    stmt.free();
    if (!row) return null;
    return {
      agentId: row['agent_id'] as string,
      agentName: (row['agent_name'] as string) ?? undefined,
      agentType: row['agent_type'] as string,
      sessionStart: row['session_start'] as number,
      sessionEnd: (row['session_end'] as number) ?? undefined,
      cwd: (row['cwd'] as string) ?? undefined,
      totalTokensIn: row['total_tokens_in'] as number,
      totalTokensOut: row['total_tokens_out'] as number,
      totalCostUsd: row['total_cost_usd'] as number,
      eventCount: row['event_count'] as number,
    };
  }

  // ── Cost ledger ────────────────────────────────────────────────────────

  /** Insert or replace a cost entry by id. */
  upsertCostEntry(entry: CostLedgerRow): void {
    this.db.run(
      `INSERT OR REPLACE INTO cost_ledger
       (id, agent_id, session_id, plan_id, model, source, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.agentId,
        entry.sessionId ?? null,
        entry.planId ?? null,
        entry.model ?? null,
        entry.source,
        entry.costUsd,
        entry.inputTokens ?? null,
        entry.outputTokens ?? null,
        entry.cacheReadTokens ?? null,
        entry.cacheCreationTokens ?? null,
        entry.timestamp,
      ]
    );
    this._dirty = true;
  }

  /** All ledger entries for an agent, oldest first. */
  queryCostByAgent(agentId: string): CostLedgerRow[] {
    const stmt = this.db.prepare(
      `SELECT * FROM cost_ledger WHERE agent_id = ? ORDER BY timestamp ASC`
    );
    stmt.bind([agentId]);
    const results: CostLedgerRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      results.push({
        id: row['id'] as string,
        agentId: row['agent_id'] as string,
        sessionId: (row['session_id'] as string) ?? undefined,
        planId: (row['plan_id'] as string) ?? undefined,
        model: (row['model'] as string) ?? undefined,
        source: row['source'] as CostSource,
        costUsd: row['cost_usd'] as number,
        inputTokens: (row['input_tokens'] as number) ?? undefined,
        outputTokens: (row['output_tokens'] as number) ?? undefined,
        cacheReadTokens: (row['cache_read_tokens'] as number) ?? undefined,
        cacheCreationTokens: (row['cache_creation_tokens'] as number) ?? undefined,
        timestamp: row['timestamp'] as number,
      });
    }
    stmt.free();
    return results;
  }

  /** Per-agent cost totals, optionally restricted to entries since a time and/or a plan. */
  queryCostTotals(opts: { since?: number; planId?: string } = {}): CostTotal[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (opts.since !== undefined) { conditions.push('timestamp >= ?'); params.push(opts.since); }
    if (opts.planId) { conditions.push('plan_id = ?'); params.push(opts.planId); }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const stmt = this.db.prepare(
      `SELECT agent_id,
              SUM(cost_usd) AS cost,
              COALESCE(SUM(input_tokens), 0) AS tin,
              COALESCE(SUM(output_tokens), 0) AS tout,
              COALESCE(SUM(cache_read_tokens), 0) AS tcr,
              COALESCE(SUM(cache_creation_tokens), 0) AS tcc,
              COUNT(*) AS n
       FROM cost_ledger ${where}
       GROUP BY agent_id
       ORDER BY cost DESC`
    );
    stmt.bind(params);
    const results: CostTotal[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      results.push({
        agentId: row['agent_id'] as string,
        costUsd: row['cost'] as number,
        inputTokens: row['tin'] as number,
        outputTokens: row['tout'] as number,
        cacheReadTokens: row['tcr'] as number,
        cacheCreationTokens: row['tcc'] as number,
        entryCount: row['n'] as number,
      });
    }
    stmt.free();
    return results;
  }

  /**
   * Delete ledger entries older than `Date.now() - olderThanMs`.
   * @returns Number of entries deleted.
   */
  pruneCostLedger(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    this.db.run('DELETE FROM cost_ledger WHERE timestamp < ?', [cutoff]);
    const result = this.db.exec('SELECT changes()');
    const count = result.length > 0 ? (result[0].values[0][0] as number) : 0;
    if (count > 0) this._dirty = true;
    return count;
  }

  /** All ledger entries. */
  getCostEntries(): CostLedgerRow[] {
    const agentIds = this.db.exec('SELECT DISTINCT agent_id FROM cost_ledger')[0]?.values ?? [];
    return agentIds.flatMap(([agentId]) => this.queryCostByAgent(agentId as string));
  }

  // ── Merging another database ───────────────────────────────────────────

  /** All changes made by `work`, or none when it throws. */
  atomically(work: () => void): void {
    inTransaction(this.db, work);
    this._dirty = true;
  }

  /**
   * Adds the events whose ID is not stored yet, in steps, so that other work of
   * the process can run in between. Repeating an interrupted copy completes it.
   * @returns Number of events added.
   */
  async copyEventsFrom(source: EventHorizonDB): Promise<number> {
    let added = 0;
    let after = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const last = source.db.exec(
        'SELECT MAX(r) FROM (SELECT rowid AS r FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?)',
        [after, COPY_BATCH_ROWS],
      )[0].values[0][0] as number | null;
      if (last === null) return added;
      withAttached(this.db, source.db, () => {
        // queryEvents would fail on a payload that is not JSON.
        this.db.run(
          `INSERT OR IGNORE INTO main.events (id, type, agent_id, agent_name, agent_type, timestamp, payload, workspace, category)
           SELECT id, type, agent_id, agent_name, agent_type, timestamp, payload, workspace, category
           FROM source.events
           WHERE rowid > ? AND rowid <= ? AND id IS NOT NULL AND typeof(timestamp) = 'integer' AND json_valid(payload)
           ORDER BY rowid`,
          [after, last],
        );
        added += this.db.getRowsModified();
      });
      this._dirty = true;
      after = last;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** Adds sessions. Of two rows for the same session the one that saw more events stays. */
  mergeSessions(sessions: AgentSession[]): void {
    for (const session of sessions) {
      const held = this.db.exec(
        'SELECT event_count FROM agent_sessions WHERE agent_id = ? AND session_start = ?',
        [session.agentId, session.sessionStart],
      )[0]?.values[0][0] as number | undefined;
      if (held === undefined || held < session.eventCount) this.upsertSession(session);
    }
  }

  /** Adds cost entries. They are cumulative, so of two entries with one ID the newer one stays. */
  mergeCostEntries(entries: CostLedgerRow[]): void {
    for (const entry of entries) {
      const held = this.db.exec('SELECT timestamp FROM cost_ledger WHERE id = ?', [entry.id])[0]?.values[0][0] as
        number | undefined;
      if (held === undefined || held < entry.timestamp) this.upsertCostEntry(entry);
    }
  }

  // ── Maintenance ────────────────────────────────────────────────────────

  /**
   * Delete events older than the given threshold.
   * @param olderThanMs Milliseconds — events older than `Date.now() - olderThanMs` are removed.
   * @returns Number of events deleted.
   */
  pruneEvents(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    this.db.run('DELETE FROM events WHERE timestamp < ?', [cutoff]);
    const result = this.db.exec('SELECT changes()');
    const count = result.length > 0 ? (result[0].values[0][0] as number) : 0;
    if (count > 0) {
      this._dirty = true;
    }
    return count;
  }

  /** Export the full database as a binary buffer for persistence to disk. */
  save(): Uint8Array {
    const data = this.db.export();
    this._dirty = false;
    return data;
  }

  /** The full database with queued events. Unlike `save()`, unsaved changes still count as unsaved. */
  exportCopy(): Uint8Array {
    this.flushSync();
    return this.db.export();
  }

  /** Size of the database file that `save()` would write. */
  getDbSizeBytes(): number {
    return databaseBytes(this.db);
  }

  /** Close the database connection. */
  close(): void {
    this.flushSync();
    this.db.close();
  }
}
