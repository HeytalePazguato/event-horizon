/** Graph files that Event Horizon did not write, and those that earlier versions wrote. */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { staleNote } from '../../projectGraph/freshness.js';
import { ProjectGraphLifecycle } from '../../projectGraph/lifecycle.js';
import { ProjectGraphDB } from '../../projectGraph/projectGraphDb.js';
import { runLimited } from '../limitedProcess.js';

/** As version 3.0.0 created it. Do not change it together with the schema: files like this exist. */
const SCHEMA_3_0_0 = `
CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  type TEXT NOT NULL,
  source_file TEXT,
  source_location TEXT,
  properties TEXT NOT NULL DEFAULT '{}',
  tag TEXT NOT NULL DEFAULT 'EXTRACTED',
  confidence REAL NOT NULL DEFAULT 1.0,
  workspace TEXT,
  content_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_type ON graph_nodes(type);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_file ON graph_nodes(source_file);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_workspace ON graph_nodes(workspace);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_label ON graph_nodes(label);

CREATE TABLE IF NOT EXISTS graph_edges (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT 'EXTRACTED',
  confidence REAL NOT NULL DEFAULT 1.0,
  source_file TEXT,
  source_location TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_edges_source ON graph_edges(source_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target ON graph_edges(target_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_relation ON graph_edges(relation_type);

CREATE TABLE IF NOT EXISTS graph_file_state (
  source_file TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  last_extracted INTEGER NOT NULL,
  extractor TEXT NOT NULL,
  node_count INTEGER NOT NULL DEFAULT 0
);
`;
const INSERT_NODE = `INSERT INTO graph_nodes VALUES ('a', 'a', 'function', 'a.ts', '1-2', '{}', 'EXTRACTED', 1, NULL, NULL, 1, 1);`;
/** What SQLite builds with FTS5 store for the search table of that version. */
const FTS_DEFINITIONS = [
  'CREATE VIRTUAL TABLE graph_nodes_fts USING fts5(\n  id, label, type, properties,\n  content=graph_nodes, content_rowid=rowid\n)',
  "CREATE TABLE 'graph_nodes_fts_data'(id INTEGER PRIMARY KEY, block BLOB)",
  "CREATE TABLE 'graph_nodes_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID",
  "CREATE TABLE 'graph_nodes_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)",
  "CREATE TABLE 'graph_nodes_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID",
];
const ENDLESS = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i AS id FROM n';

let SQL: SqlJsStatic;
let ws: string;
let file: string;

beforeAll(async () => { SQL = await initSqlJs(); });
beforeEach(() => {
  ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-graph-file-')));
  file = path.join(ws, '.eh', 'graph.db');
  fs.mkdirSync(path.dirname(file));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(ws, { recursive: true, force: true });
});

function bytesOf(fill: (db: Database) => void): Buffer {
  const db = new SQL.Database();
  try {
    fill(db);
    return Buffer.from(db.export());
  } finally {
    db.close();
  }
}

/** The definitions are right, but each page of `graph_nodes` refers 300 times to the next one. */
function endlessPages(): Buffer {
  const PAGE = 4096;
  const CELLS = 300;
  const LEVELS = 10;
  let root = 0;
  const own = bytesOf((db) => {
    db.run(SCHEMA_3_0_0 + INSERT_NODE);
    root = Number(db.exec(`SELECT rootpage FROM sqlite_master WHERE name = 'graph_nodes'`)[0].values[0][0]);
  });
  const count = own.length / PAGE;
  const rootAt = (root - 1) * PAGE;
  const leaf = Buffer.from(own.subarray(rootAt, rootAt + PAGE));
  const inner = (child: number): Buffer => {
    const page = Buffer.alloc(PAGE);
    page[0] = 5;
    page.writeUInt16BE(CELLS, 3);
    page.writeUInt16BE(PAGE - CELLS * 6, 5);
    page.writeUInt32BE(child, 8);
    for (let i = 0; i < CELLS; i++) {
      const cell = PAGE - 6 * (i + 1);
      page.writeUInt16BE(cell, 12 + 2 * i);
      page.writeUInt32BE(child, cell);
      page[cell + 4] = 1;
    }
    return page;
  };
  inner(count + 1).copy(own, rootAt);
  const added = Array.from({ length: LEVELS - 1 }, (_, i) => inner(count + i + 2));
  const all = Buffer.concat([own, ...added, leaf]);
  all.writeUInt32BE(all.length / PAGE, 28);
  return all;
}

describe('a graph file from elsewhere', () => {
  const OPEN = `
    import { ProjectGraphLifecycle } from '../projectGraph/lifecycle';
    console.error = () => {};
    void new ProjectGraphLifecycle().attachIfExists(process.argv[2]).then((store) => {
      // What the tab asks for when it shows a project.
      console.log(store ? JSON.stringify([store.getStats(), store.searchNodes('a').length]) : 'refused');
    });`;

  it.each([
    ['a view without end', () => bytesOf((db) => db.run(SCHEMA_3_0_0.replace(/CREATE TABLE IF NOT EXISTS graph_nodes [^;]*;/, `CREATE VIEW graph_nodes AS ${ENDLESS};`).replace(/CREATE INDEX IF NOT EXISTS idx_graph_nodes[^;]*;/g, '')))],
    ['pages that refer to each other', endlessPages],
  ])('does not block with %s', (_what, build) => {
    const data = build();
    fs.writeFileSync(file, data);
    expect(runLimited(OPEN, [ws])).toBe('refused');
    expect(fs.readFileSync(file).equals(data)).toBe(true);
  }, 60_000);

  it.skipIf(process.platform === 'win32')('does not wait for a pipe', () => {
    expect(spawnSync('mkfifo', [file]).status).toBe(0);
    expect(runLimited(OPEN, [ws])).toBe('refused');
  }, 60_000);

  const define = (db: Database, type: string, name: string, sql: string): void => {
    db.run('PRAGMA writable_schema = ON');
    db.run('INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES (?, ?, ?, 0, ?)', [type, name, name, sql]);
  };
  it.each<[string, (db: Database) => void, RegExp]>([
    ['a further view', (db) => db.run(`${SCHEMA_3_0_0} CREATE VIEW v AS SELECT 1;`), /unexpected view "v"/],
    ['a trigger', (db) => db.run(`${SCHEMA_3_0_0} CREATE TRIGGER t AFTER INSERT ON graph_nodes BEGIN DELETE FROM graph_edges; END;`), /unexpected trigger "t"/],
    ['a computed column', (db) => db.run(SCHEMA_3_0_0.replace('content_hash TEXT,', 'content_hash TEXT AS (hex(zeroblob(400000000))),')), /unexpected table "graph_nodes"/],
    ['a view that is listed as a table', (db) => {
      db.run(SCHEMA_3_0_0.replace(/CREATE TABLE IF NOT EXISTS graph_file_state [^;]*;/, ''));
      define(db, 'table', 'graph_file_state', `CREATE VIEW graph_file_state AS ${ENDLESS}`);
    }, /malformed|unexpected table "graph_file_state"/],
    ['a missing table', (db) => db.run(SCHEMA_3_0_0.replace(/CREATE TABLE IF NOT EXISTS graph_file_state [^;]*;/, '')), /no table "graph_file_state"/],
  ])('refuses %s', async (_what, fill, error) => {
    await expect(ProjectGraphDB.create(bytesOf(fill))).rejects.toThrow(error);
  });

  it.each([
    ['too large', () => { fs.writeFileSync(file, ''); fs.truncateSync(file, 200 * 1024 * 1024 + 1); }, /too large/],
    ['a folder', () => fs.mkdirSync(file), /Not a regular file/],
  ])('refuses one that is %s, and says so once', async (_what, create, reason) => {
    create();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lifecycle = new ProjectGraphLifecycle();
    expect(await lifecycle.attachIfExists(ws)).toBeNull();
    expect(await lifecycle.attachIfExists(ws)).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][1])).toMatch(reason);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('a graph file of an earlier version', () => {
  it('opens', async () => {
    fs.writeFileSync(file, bytesOf((db) => db.run(SCHEMA_3_0_0 + INSERT_NODE)));
    const lifecycle = new ProjectGraphLifecycle();
    const store = await lifecycle.attachIfExists(ws);
    expect(store?.getStats()).toEqual({ nodeCount: 1, edgeCount: 0, fileCount: 0 });
    expect(store?.searchNodes('a')).toHaveLength(1);
    expect(store && staleNote(store, new Set(), [])).toMatch(/older version.*eh:optimize-context/);
    const built = await lifecycle.build(ws, async (fresh) => staleNote(fresh, new Set(), []) ?? 'current');
    expect(built).toBe('current');
    lifecycle.closeAll();
    expect((await lifecycle.attachIfExists(ws))?.isCurrent).toBe(true);
    lifecycle.closeAll();
  });

  it('opens with the tables of an FTS5 search', async () => {
    const data = bytesOf((db) => {
      db.run(SCHEMA_3_0_0 + INSERT_NODE);
      for (const sql of FTS_DEFINITIONS.slice(1)) db.run(sql);
      db.run('PRAGMA writable_schema = ON');
      db.run(`INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', 'graph_nodes_fts', 'graph_nodes_fts', 0, ?)`, [FTS_DEFINITIONS[0]]);
    });
    const graph = await ProjectGraphDB.create(data);
    expect(graph.getStore().getStats().nodeCount).toBe(1);
    graph.close();
  });
});
