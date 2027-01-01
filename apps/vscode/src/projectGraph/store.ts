/**
 * Project Graph store — CRUD over graph_nodes, graph_edges, graph_file_state.
 *
 * Wraps a sql.js Database. The schema (`GRAPH_SCHEMA_SQL`) must already be
 * applied; `ProjectGraphDB` does this and exposes the store.
 *
 * Notable behaviors:
 * - upsertNode / upsertEdge use INSERT OR REPLACE keyed on id.
 * - searchNodes builds an index of all names at the first search and keeps it up
 *   to date from then on.
 * - replaceFileNodes runs atomically per-file with a "shrink guard": if the
 *   new node count would be less than half the existing count it aborts
 *   without committing (the extractor probably crashed mid-file). Pass
 *   `force: true` to bypass.
 * - When the nodes of a file are replaced or removed, edges from other files go
 *   back to the placeholder they started with, so that the resolution pass can
 *   find the new target. Edges that had none are removed.
 */

import type { Database, SqlValue } from 'sql.js';
import type {
  GraphNode,
  GraphEdge,
  GraphFileState,
  GraphNodeType,
  GraphTag,
  RelationType,
} from './index.js';
import { pathKey } from '../projectRoot.js';
import { GRAPH_VERSION, ORIGINAL_TARGET } from './schema.js';
import { SearchIndex, type NodeFilter } from './searchIndex.js';
import { makePlaceholder, refText } from './typeChain.js';

const INSERT_NODE = `INSERT OR REPLACE INTO graph_nodes
  (id, label, type, source_file, source_location, properties, tag, confidence, workspace, content_hash, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_EDGE = `INSERT OR REPLACE INTO graph_edges
  (id, source_id, target_id, relation_type, tag, confidence, source_file, source_location, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const nodeValues = (node: GraphNode): SqlValue[] => [
  node.id,
  node.label,
  node.type,
  node.sourceFile ?? null,
  node.sourceLocation ?? null,
  JSON.stringify(node.properties ?? {}),
  node.tag,
  node.confidence,
  node.workspace ?? null,
  node.contentHash ?? null,
  node.createdAt,
  node.updatedAt,
];
const edgeValues = (edge: GraphEdge): SqlValue[] => [
  edge.id,
  edge.sourceId,
  edge.targetId,
  edge.relationType,
  edge.tag,
  edge.confidence,
  edge.sourceFile ?? null,
  edge.sourceLocation ?? null,
  edge.createdAt,
];

export class ProjectGraphStore {
  private db: Database;
  private index: SearchIndex | null = null;
  private onMutate?: () => void;

  /**
   * @param db sql.js database with `GRAPH_SCHEMA_SQL` already applied.
   * @param onMutate Optional callback fired after every write (upsert/delete/clear).
   *   Used by `ProjectGraphDB` to flag the wrapping DB as dirty so the auto-save
   *   loop knows to flush. Existing call sites (where the global EventHorizonDB
   *   tracked dirty via event ingestion) can omit this argument.
   */
  constructor(db: Database, onMutate?: () => void) {
    this.db = db;
    this.onMutate = onMutate;
  }

  /** False for a graph of an earlier version, which a new build would improve. */
  get isCurrent(): boolean {
    return Number(this.db.exec('PRAGMA user_version')[0]?.values[0]?.[0] ?? 0) >= GRAPH_VERSION;
  }

  // ── Node CRUD ──────────────────────────────────────────────────────────

  upsertNode(node: GraphNode): void {
    this.db.run(INSERT_NODE, nodeValues(node));
    this.index?.add(node);
    this.onMutate?.();
  }

  upsertEdge(edge: GraphEdge): void {
    this.db.run(INSERT_EDGE, edgeValues(edge));
    this.onMutate?.();
  }

  // ── Per-file atomic replace with shrink guard ──────────────────────────

  replaceFileNodes(
    file: string,
    extractor: string,
    nodes: GraphNode[],
    edges: GraphEdge[],
    contentHash: string,
    opts?: { force?: boolean },
  ): { committed: boolean; deleted: number; reason?: string } {
    const existingIds = this.idsOfFile(file);
    if (existingIds.length > 0 && nodes.length < existingIds.length * 0.5 && !opts?.force) {
      return { committed: false, deleted: 0, reason: 'shrink-guard' };
    }

    this.inTransaction(() => {
      const incoming = this.removeFile(file);
      this.runEach(INSERT_NODE, nodes.map(nodeValues));
      this.runEach(INSERT_EDGE, edges.map(edgeValues));
      this.reconnect(incoming, nodes);
      this.db.run(
        `INSERT OR REPLACE INTO graph_file_state
         (source_file, content_hash, last_extracted, extractor, node_count)
         VALUES (?, ?, ?, ?, ?)`,
        [file, contentHash, Date.now(), extractor, nodes.length],
      );
    });
    for (const id of existingIds) this.index?.remove(id);
    for (const node of nodes) this.index?.add(node);
    return { committed: true, deleted: existingIds.length };
  }

  deleteFile(file: string): void {
    const ids = this.idsOfFile(file);
    this.inTransaction(() => {
      this.reconnect(this.removeFile(file), []);
      this.db.run(`DELETE FROM graph_file_state WHERE source_file = ?`, [file]);
    });
    for (const id of ids) this.index?.remove(id);
  }

  /** Removes the nodes of a file with their edges, and returns those that came from elsewhere. */
  private removeFile(file: string): GraphEdge[] {
    const ofFile = `(SELECT id FROM graph_nodes WHERE source_file = ?)`;
    const incoming = this.query(
      `SELECT * FROM graph_edges WHERE target_id IN ${ofFile} AND source_id NOT IN ${ofFile} AND source_file IS NOT ?`,
      [file, file, file],
    ).map(rowToEdge);
    this.db.run(`DELETE FROM graph_edges WHERE source_id IN ${ofFile} OR target_id IN ${ofFile} OR source_file = ?`, [file, file, file]);
    this.db.run(`DELETE FROM graph_nodes WHERE source_file = ?`, [file]);
    return incoming;
  }

  private reconnect(incoming: GraphEdge[], nodes: GraphNode[]): void {
    const ids = new Set(nodes.map((node) => node.id));
    for (const edge of incoming) {
      if (!ids.has(edge.targetId)) {
        const at = edge.id.indexOf(ORIGINAL_TARGET);
        const original = at < 0 ? '' : edge.id.slice(at + ORIGINAL_TARGET.length);
        if (!refText(original)) continue;
        edge.targetId = original;
        edge.tag = 'EXTRACTED';
        if (!this.getNodeById(original)) this.upsertNode(makePlaceholder(original, Date.now()));
      }
      this.upsertEdge(edge);
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  getFileState(file: string): GraphFileState | null {
    const stmt = this.db.prepare(
      `SELECT source_file, content_hash, last_extracted, extractor, node_count
       FROM graph_file_state WHERE source_file = ?`,
    );
    stmt.bind([file]);
    const found = stmt.step();
    const row = found ? stmt.getAsObject() : null;
    stmt.free();
    if (!row) return null;
    return {
      sourceFile: row['source_file'] as string,
      contentHash: row['content_hash'] as string,
      lastExtracted: row['last_extracted'] as number,
      extractor: row['extractor'] as string,
      nodeCount: row['node_count'] as number,
    };
  }

  getNodesByFile(file: string): GraphNode[] {
    return this.query(`SELECT * FROM graph_nodes WHERE source_file = ? ORDER BY created_at ASC`, [file]).map(rowToNode);
  }

  /** Nodes with exactly this name, real ones before placeholders. */
  getNodesByLabel(label: string, type?: GraphNodeType): GraphNode[] {
    const nodes = this.query(`SELECT * FROM graph_nodes WHERE label = ?`, [label]).map(rowToNode);
    const isPlaceholder = (node: GraphNode): number => (refText(node.id) ? 1 : 0);
    return nodes.filter((node) => !type || node.type === type).sort((a, b) => isPlaceholder(a) - isPlaceholder(b));
  }

  /** The file as the graph spells it, by its `pathKey`. */
  findTrackedFile(key: string): string | null {
    return this.getTrackedFiles().find((file) => pathKey(file) === key) ?? null;
  }

  /** When each file was read. */
  getScanTimes(): Array<{ file: string; scannedAt: number }> {
    return this.query(`SELECT source_file, last_extracted FROM graph_file_state`, [])
      .map((row) => ({ file: row['source_file'] as string, scannedAt: row['last_extracted'] as number }));
  }

  getNodeById(id: string): GraphNode | null {
    const [row] = this.query(`SELECT * FROM graph_nodes WHERE id = ?`, [id]);
    return row ? rowToNode(row) : null;
  }

  getEdges(opts: {
    sourceId?: string;
    targetId?: string;
    relationType?: string;
    limit?: number;
  } = {}): GraphEdge[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (opts.sourceId) {
      conditions.push('source_id = ?');
      params.push(opts.sourceId);
    }
    if (opts.targetId) {
      conditions.push('target_id = ?');
      params.push(opts.targetId);
    }
    if (opts.relationType) {
      // SQLite would search all edges of the relation instead of the few of the node. The plus sign hides that index.
      conditions.push(`${conditions.length > 0 ? '+' : ''}relation_type = ?`);
      params.push(opts.relationType);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = opts.limit ?? 1000;
    const sql = `SELECT * FROM graph_edges ${where} ORDER BY created_at ASC LIMIT ?`;

    const stmt = this.db.prepare(sql);
    stmt.bind([...params, limit]);

    const edges: GraphEdge[] = [];
    while (stmt.step()) edges.push(rowToEdge(stmt.getAsObject()));
    stmt.free();
    return edges;
  }

  /** Nodes that match the words of the query, best first. */
  searchNodes(query: string, opts: NodeFilter & { limit?: number } = {}): GraphNode[] {
    return this.findNodes(query, opts).nodes;
  }

  /** As `searchNodes`, from `offset` on and with the number of all matches. */
  findNodes(query: string, { limit = 50, offset = 0, ...filter }: NodeFilter & { limit?: number; offset?: number } = {}): { nodes: GraphNode[]; total: number } {
    const ids = this.searchIndex().search(query, filter);
    return {
      nodes: ids.slice(offset, offset + limit).flatMap((id) => this.getNodeById(id) ?? []),
      total: ids.length,
    };
  }

  private searchIndex(): SearchIndex {
    if (!this.index || this.index.isWorn) {
      const index = new SearchIndex();
      const stmt = this.db.prepare(`SELECT id, label, type, tag, source_file, properties FROM graph_nodes`);
      while (stmt.step()) {
        const [id, label, type, tag, sourceFile, properties] = stmt.get() as string[];
        index.add({
          id, label, type: type as GraphNodeType, tag: tag as GraphTag, sourceFile, properties: parseProperties(properties),
        });
      }
      stmt.free();
      this.index = index;
    }
    return this.index;
  }

  getStats(): { nodeCount: number; edgeCount: number; fileCount: number } {
    const nodeCount = countOf(this.db, 'graph_nodes');
    const edgeCount = countOf(this.db, 'graph_edges');
    const fileCount = countOf(this.db, 'graph_file_state');
    return { nodeCount, edgeCount, fileCount };
  }

  /** Count nodes grouped by type. Used by the browse handler to compute
   *  a balanced sampling quota that reflects the actual type distribution
   *  of the project (docs-heavy projects shouldn't get a code-heavy mix). */
  countByType(opts?: { tag?: GraphTag }): Map<GraphNodeType, number> {
    const result = new Map<GraphNodeType, number>();
    const where = opts?.tag ? `WHERE tag = ?` : '';
    const sql = `SELECT type, COUNT(*) as c FROM graph_nodes ${where} GROUP BY type`;
    const stmt = this.db.prepare(sql);
    if (opts?.tag) stmt.bind([opts.tag]);
    while (stmt.step()) {
      const row = stmt.getAsObject();
      result.set(row['type'] as GraphNodeType, (row['c'] as number) ?? 0);
    }
    stmt.free();
    return result;
  }

  getTrackedFiles(): string[] {
    const stmt = this.db.prepare(`SELECT source_file FROM graph_file_state`);
    const files: string[] = [];
    while (stmt.step()) files.push(stmt.getAsObject()['source_file'] as string);
    stmt.free();
    return files;
  }

  listNodes(opts: { type?: GraphNodeType; tag?: GraphTag; offset: number; limit: number; orderBy?: 'created' | 'degree' }): { nodes: GraphNode[]; total: number } {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (opts.type) { conditions.push('n.type = ?'); params.push(opts.type); }
    if (opts.tag) { conditions.push('n.tag = ?'); params.push(opts.tag); }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countStmt = this.db.prepare(`SELECT COUNT(*) as c FROM graph_nodes n ${where}`);
    if (params.length > 0) countStmt.bind(params);
    const countFound = countStmt.step();
    const total = countFound ? ((countStmt.getAsObject()['c'] as number) ?? 0) : 0;
    countStmt.free();

    // Default to ordering by degree (in + out edge count) DESC. The
    // alternative ordering ("created") returns whatever was scanned
    // first — markdown doc_sections always win that race. Degree
    // ordering surfaces the actual knowledge backbone of the codebase
    // (hub functions, central modules) which is what the visualization
    // needs to be useful at all.
    const orderBy = opts.orderBy ?? 'degree';
    const orderClause = orderBy === 'degree'
      ? `ORDER BY (
          (SELECT COUNT(*) FROM graph_edges WHERE source_id = n.id)
          + (SELECT COUNT(*) FROM graph_edges WHERE target_id = n.id)
        ) DESC, n.created_at ASC`
      : `ORDER BY n.created_at ASC`;

    const stmt = this.db.prepare(`SELECT n.* FROM graph_nodes n ${where} ${orderClause} LIMIT ? OFFSET ?`);
    stmt.bind([...params, opts.limit, opts.offset]);
    const nodes: GraphNode[] = [];
    while (stmt.step()) nodes.push(rowToNode(stmt.getAsObject()));
    stmt.free();
    return { nodes, total };
  }

  /** Drop every row from every graph table. Used by force rebuilds to recover
   *  from polluted scans (e.g. wrong workspace folder). */
  clearAll(): void {
    this.db.run(`DELETE FROM graph_nodes`);
    this.db.run(`DELETE FROM graph_edges`);
    this.db.run(`DELETE FROM graph_file_state`);
    this.index = null;
    this.onMutate?.();
  }

  /** Phase 12 — used by the resolution pass to walk the full graph in
   *  one shot. Returns every node currently in the store. Called once
   *  per scan finalization, not on the hot browse path. */
  allNodes(): GraphNode[] {
    const stmt = this.db.prepare(`SELECT * FROM graph_nodes`);
    const out: GraphNode[] = [];
    while (stmt.step()) out.push(rowToNode(stmt.getAsObject()));
    stmt.free();
    return out;
  }

  /** Phase 12 — same as allNodes() for edges. */
  allEdges(): GraphEdge[] {
    const stmt = this.db.prepare(`SELECT * FROM graph_edges`);
    const out: GraphEdge[] = [];
    while (stmt.step()) out.push(rowToEdge(stmt.getAsObject()));
    stmt.free();
    return out;
  }

  /**
   * Phase 12 — merge a placeholder ref node into a canonical extracted
   * node. Rewrites every edge that touched `fromId` to touch `toId`,
   * deduplicates self-loops created by the rewrite, and deletes the
   * `fromId` row. Idempotent: a second call with the same `fromId`
   * is a no-op since the row is already gone.
   */
  mergeNodes(fromId: string, toId: string): void {
    if (fromId === toId) return;
    // Rewrite outgoing edges (sourceId = fromId) → sourceId = toId.
    // Then rewrite incoming edges (targetId = fromId) → targetId = toId.
    // Edges where rewriting would create a self-loop (toId → toId) are
    // dropped instead — the resolution pass treats those as redundant.
    this.db.run(
      `DELETE FROM graph_edges WHERE source_id = ? AND target_id = ?`,
      [fromId, toId],
    );
    this.db.run(
      `DELETE FROM graph_edges WHERE source_id = ? AND target_id = ?`,
      [toId, fromId],
    );
    this.db.run(
      `UPDATE graph_edges SET source_id = ? WHERE source_id = ?`,
      [toId, fromId],
    );
    this.db.run(
      `UPDATE graph_edges SET target_id = ? WHERE target_id = ?`,
      [toId, fromId],
    );
    this.deleteNode(fromId);
  }

  deleteNode(id: string): void {
    this.db.run(`DELETE FROM graph_nodes WHERE id = ?`, [id]);
    this.index?.remove(id);
    this.onMutate?.();
  }

  /** Points edges to other nodes. */
  retargetEdges(changes: Array<{ edgeId: string; targetId: string; tag: GraphTag }>): void {
    if (changes.length === 0) return;
    this.inTransaction(() => {
      this.runEach(
        `UPDATE graph_edges SET target_id = ?, tag = ?, confidence = ? WHERE id = ?`,
        changes.map(({ edgeId, targetId, tag }) => [targetId, tag, tag === 'EXTRACTED' ? 1 : 0.6, edgeId]),
      );
      // A function that calls itself needs no edge.
      this.db.run(`DELETE FROM graph_edges WHERE source_id = target_id`);
    });
  }

  deleteEdge(id: string): void {
    this.db.run(`DELETE FROM graph_edges WHERE id = ?`, [id]);
    this.onMutate?.();
  }

  // ── SQL helpers ────────────────────────────────────────────────────────

  private idsOfFile(file: string): string[] {
    return this.query(`SELECT id FROM graph_nodes WHERE source_file = ?`, [file]).map((row) => row['id'] as string);
  }

  private query(sql: string, params: SqlValue[]): Array<Record<string, SqlValue>> {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows: Array<Record<string, SqlValue>> = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  private runEach(sql: string, rows: SqlValue[][]): void {
    const stmt = this.db.prepare(sql);
    try {
      for (const row of rows) stmt.run(row);
    } finally {
      stmt.free();
    }
  }

  private inTransaction(work: () => void): void {
    this.db.exec('BEGIN TRANSACTION');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* rollback best-effort */
      }
      // It may have nodes that the database has not.
      this.index = null;
      throw err;
    }
    this.onMutate?.();
  }
}

// ── Row mappers ──────────────────────────────────────────────────────────

function parseProperties(json: string | null): Record<string, unknown> {
  try {
    return JSON.parse(json ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

function rowToNode(row: Record<string, SqlValue>): GraphNode {
  return {
    id: row['id'] as string,
    label: row['label'] as string,
    type: row['type'] as GraphNodeType,
    sourceFile: (row['source_file'] as string) ?? undefined,
    sourceLocation: (row['source_location'] as string) ?? undefined,
    properties: parseProperties(row['properties'] as string),
    tag: row['tag'] as GraphTag,
    confidence: row['confidence'] as number,
    workspace: (row['workspace'] as string) ?? undefined,
    contentHash: (row['content_hash'] as string) ?? undefined,
    createdAt: row['created_at'] as number,
    updatedAt: row['updated_at'] as number,
  };
}

function rowToEdge(row: Record<string, SqlValue>): GraphEdge {
  return {
    id: row['id'] as string,
    sourceId: row['source_id'] as string,
    targetId: row['target_id'] as string,
    relationType: row['relation_type'] as RelationType,
    tag: row['tag'] as GraphTag,
    confidence: row['confidence'] as number,
    sourceFile: (row['source_file'] as string) ?? undefined,
    sourceLocation: (row['source_location'] as string) ?? undefined,
    createdAt: row['created_at'] as number,
  };
}

function countOf(db: Database, table: string): number {
  const res = db.exec(`SELECT COUNT(*) FROM ${table}`);
  if (res.length === 0) return 0;
  return res[0].values[0][0] as number;
}
