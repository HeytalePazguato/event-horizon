/**
 * Project Graph schema — code & knowledge graph tables.
 * Lives alongside the existing events/knowledge schema in EventHorizonDB.
 *
 * - graph_nodes: typed entities (function, class, module, doc_section, ...)
 * - graph_edges: typed relations between nodes (calls, imports, references, ...)
 * - graph_file_state: per-file extraction state for hash-based skip
 *
 * Searches use an index in memory, see `searchIndex`.
 */

export const GRAPH_SCHEMA_SQL = `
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

/**
 * Which extractor and resolution pass built a graph, in `PRAGMA user_version`.
 * Raise it when they give other nodes or edges: graphs with a lower number still
 * open, and agents are told that a new build would know more. Versions 3.0 to
 * 3.4 left it at 0.
 */
export const GRAPH_VERSION = 1;

/**
 * In the id of an edge, before the id of its first target. That was a
 * placeholder such as `func_ref:Store.save`, and the edge points to it again
 * when its real target goes away.
 */
export const ORIGINAL_TARGET = '=>';

/** The search table of versions 3.0 to 3.4, and what SQLite creates itself for it. */
const FTS_TABLES_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS graph_nodes_fts USING fts5(
  id, label, type, properties,
  content=graph_nodes, content_rowid=rowid
);
CREATE TABLE 'graph_nodes_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
CREATE TABLE 'graph_nodes_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
CREATE TABLE 'graph_nodes_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);
CREATE TABLE 'graph_nodes_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
`;

/** As in `sqlite_master`, apart from white space. */
const normalizeSql = (sql: string): string => sql.replace('IF NOT EXISTS ', '').replace(/\s+/g, ' ').trim();

/**
 * Every definition that a graph file may contain. When the schema changes, the
 * definitions of earlier versions have to stay in this list.
 */
const KNOWN_DEFINITIONS = new Set(`${GRAPH_SCHEMA_SQL}${FTS_TABLES_SQL}`.split(';').map(normalizeSql).filter(Boolean));

export const isKnownDefinition = (sql: string): boolean => KNOWN_DEFINITIONS.has(normalizeSql(sql));

/**
 * Idempotent DROP for the four graph tables. Used once during the upgrade
 * from v3.0.0-dev (graph stored in the global EventHorizonDB) to v3.0.0
 * release (graph stored per-project at `<workspace>/.eh/graph.db`).
 *
 * Safe to run on a DB that doesn't have these tables — the `IF EXISTS`
 * clauses make every statement a no-op when the table is absent.
 */
export const GRAPH_SCHEMA_DROP_SQL = `
DROP TABLE IF EXISTS graph_nodes_fts;
DROP TABLE IF EXISTS graph_file_state;
DROP TABLE IF EXISTS graph_edges;
DROP TABLE IF EXISTS graph_nodes;
`;
