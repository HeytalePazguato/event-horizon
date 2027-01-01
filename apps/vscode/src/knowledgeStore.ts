/**
 * KnowledgeStore — SQLite-backed system of record for shared knowledge.
 *
 * Wraps the knowledge methods on EventHorizonDB. SharedKnowledgeStore keeps its
 * Maps as a read cache hydrated from here once at startup; every write/delete it
 * performs is forwarded here, so there is a single writer path.
 */

import type { EventHorizonDB, PersistedKnowledgeEntry } from './persistence.js';
import { pathKey } from './projectRoot.js';
import type { KnowledgeAssignment, KnowledgeEntry, KnowledgeScope, KnowledgeSource, KnowledgeTier } from './sharedKnowledge.js';

/** globalState key holding the legacy (pre-3.3.0) workspace knowledge blob. */
export const LEGACY_KNOWLEDGE_KEY = 'sharedKnowledge';
/** globalState flag set once the legacy blob has been imported into SQLite. */
export const KNOWLEDGE_MIGRATED_FLAG = 'knowledgeMigratedToSqlite';

/** In place of a project root: every agent receives the entry. */
export const ALL_PROJECTS = 'all';
/** In place of a project root: no agent receives the entry. */
export const UNASSIGNED = 'unassigned';

/** The project of a workspace entry: a root, `ALL_PROJECTS` or `UNASSIGNED`. */
export function projectOf({ assignment, projectRoot }: Pick<KnowledgeEntry, 'assignment' | 'projectRoot'>): string {
  if (assignment === 'all') return ALL_PROJECTS;
  return assignment === 'project' && projectRoot ? projectRoot : UNASSIGNED;
}

/** The same text for every spelling of a project. Roots are absolute, so none looks like the other two. */
export function bucketOf(project: string): string {
  if (project === UNASSIGNED) return '';
  return project === ALL_PROJECTS ? '*' : pathKey(project);
}

const ASSIGNMENTS: readonly unknown[] = ['project', 'all', 'unassigned'] satisfies KnowledgeAssignment[];

/** A cache entry tagged with the plan it belongs to (undefined for workspace scope). */
export interface StoredKnowledgeEntry {
  entry: KnowledgeEntry;
  planId?: string;
}

/** Plan-scoped entries written without a planId are filed under this bucket. */
const DEFAULT_PLAN_ID = '_default';

export class KnowledgeStore {
  constructor(private readonly db: EventHorizonDB) {}

  /**
   * Stable row id — one row per (project, key) or (plan, key), matching the cache's
   * upsert semantics. Unassigned entries have the ids of versions without projects.
   */
  static rowId(entry: Pick<KnowledgeEntry, 'scope' | 'key' | 'assignment' | 'projectRoot'>, planId = DEFAULT_PLAN_ID): string {
    if (entry.scope === 'plan') return `plan:${planId}:${entry.key}`;
    const bucket = bucketOf(projectOf(entry)).replace(/%/g, '%25').replace(/:/g, '%3A');
    return `workspace:${bucket}:${entry.key}`;
  }

  upsert(entry: KnowledgeEntry, planId?: string): void {
    const pid = entry.scope === 'plan' ? (planId ?? DEFAULT_PLAN_ID) : undefined;
    this.db.insertKnowledge({
      id: KnowledgeStore.rowId(entry, pid),
      key: entry.key,
      value: entry.value,
      scope: entry.scope,
      planId: pid,
      author: entry.author,
      authorId: entry.authorId,
      timestamp: entry.updatedAt,
      createdAt: entry.createdAt,
      validFrom: entry.validFrom ?? entry.createdAt,
      validUntil: entry.validUntil,
      tier: entry.tier,
      source: entry.source,
      projectRoot: entry.projectRoot,
      assignment: entry.assignment,
    });
  }

  delete(entry: KnowledgeEntry, planId?: string): void {
    this.db.deleteKnowledge(KnowledgeStore.rowId(entry, planId));
  }

  /** Load entries. Expired entries are filtered unless includeExpired is set. */
  load(opts: { scope?: KnowledgeScope; planId?: string; includeExpired?: boolean } = {}): StoredKnowledgeEntry[] {
    // queryKnowledge returns newest first; reverse so cache insertion order is oldest → newest.
    return this.db.queryKnowledge(opts).reverse().map(fromRow);
  }

  /**
   * Import legacy entries, skipping any the store already holds at the same or a
   * newer updatedAt (so a re-import can never clobber fresher SQLite data).
   */
  importEntries(entries: KnowledgeEntry[], planId?: string): number {
    const current = new Map<string, number>();
    for (const { entry, planId: pid } of this.load({ includeExpired: true })) {
      current.set(KnowledgeStore.rowId(entry, pid), entry.updatedAt);
    }
    let imported = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.key !== 'string' || typeof entry.value !== 'string') continue;
      const id = KnowledgeStore.rowId(entry, planId);
      const existing = current.get(id);
      if (existing !== undefined && existing >= entry.updatedAt) continue;
      this.upsert(entry, planId);
      imported++;
    }
    return imported;
  }
}

function fromRow(row: PersistedKnowledgeEntry): StoredKnowledgeEntry {
  const entry: KnowledgeEntry = {
    key: row.key,
    value: row.value,
    scope: row.scope,
    author: row.author,
    authorId: row.authorId ?? row.author,
    createdAt: row.createdAt ?? row.validFrom,
    updatedAt: row.timestamp,
    validFrom: row.validFrom,
    validUntil: row.validUntil,
    tier: row.tier as KnowledgeTier | undefined,
    source: row.source as KnowledgeSource | undefined,
    ...(row.projectRoot && { projectRoot: row.projectRoot }),
    ...(ASSIGNMENTS.includes(row.assignment) && { assignment: row.assignment as KnowledgeAssignment }),
  };
  return { entry, planId: row.scope === 'plan' ? row.planId : undefined };
}
