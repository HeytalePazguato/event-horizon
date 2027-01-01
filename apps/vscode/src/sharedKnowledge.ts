/**
 * Shared Knowledge Store — layered knowledge base for multi-agent coordination.
 *
 * Two scopes:
 *   - workspace: persistent across plans/sessions (tech stack, conventions, constraints)
 *   - plan: scoped to active plan (task findings, decisions, corrections)
 *
 * Both humans and agents can read/write. A workspace entry belongs to one
 * project, to all projects, or to none. An agent receives those of its own
 * project and of all projects; an entry without a project waits for the user to
 * assign it. The same key can exist once in each project.
 */

import type { GraphSink } from './projectGraph/eventBridge.js';
import { ALL_PROJECTS, bucketOf, KnowledgeStore, projectOf, UNASSIGNED } from './knowledgeStore.js';

export type KnowledgeScope = 'workspace' | 'plan';

export type KnowledgeTier = 'L0' | 'L1' | 'L2';

export type KnowledgeSource = 'auto' | 'user' | 'agent';

export type KnowledgeAssignment = 'project' | 'all' | 'unassigned';

export interface KnowledgeEntry {
  key: string;
  value: string;
  scope: KnowledgeScope;
  author: string;        // agent name or 'user'
  authorId: string;      // agent ID or 'user'
  createdAt: number;
  updatedAt: number;
  /** Timestamp when the entry becomes valid (defaults to createdAt). */
  validFrom?: number;
  /** Timestamp when the entry expires. Undefined = never expires. */
  validUntil?: number;
  /** MemPalace-inspired loading tier. Defaults: workspace = L1, plan = L2. L0 = critical identity. */
  tier?: KnowledgeTier;
  /** Origin of the entry. 'auto' = scanned from instruction files; 'user' = human-authored via UI; 'agent' = eh_write_shared. */
  source?: KnowledgeSource;
  /** Root of the project. For a plan entry, that of its plan. */
  projectRoot?: string;
  /** Who receives a workspace entry. Undefined in entries of versions before 3.5.0, which no agent receives. */
  assignment?: KnowledgeAssignment;
}

export interface SharedKnowledgeState {
  workspace: KnowledgeEntry[];
  /** Plan ID → entries. */
  plans: Array<[string, KnowledgeEntry[]]>;
}

/** Bucket of plan entries that were written without a plan. */
const DEFAULT_PLAN_ID = '_default';
/** Per project, so that a busy one does not push out the entries of another. */
const MAX_WORKSPACE_ENTRIES = 200;
const MAX_PLAN_ENTRIES = 300;
const SUMMARY_TRUNCATE = 200;

function copyEntries(entries: Iterable<KnowledgeEntry>): KnowledgeEntry[] {
  return Array.from(entries, (e) => ({ ...e }));
}

function entryMap(entries: KnowledgeEntry[] | null | undefined): Map<string, KnowledgeEntry> {
  return new Map(copyEntries(entries ?? []).map((e) => [e.key, e]));
}

/** The map with this ID, added if it is missing. */
function mapIn(maps: Map<string, Map<string, KnowledgeEntry>>, id: string): Map<string, KnowledgeEntry> {
  let entries = maps.get(id);
  if (!entries) {
    entries = new Map();
    maps.set(id, entries);
  }
  return entries;
}

/** A copy of a workspace entry that belongs to `project`. */
function inProject({ projectRoot: _root, assignment: _assignment, ...entry }: KnowledgeEntry, project: string): KnowledgeEntry {
  return { ...entry, ...placeIn(project) };
}

function placeIn(project: string): Pick<KnowledgeEntry, 'projectRoot' | 'assignment'> {
  if (project === ALL_PROJECTS) return { assignment: 'all' };
  if (project === UNASSIGNED) return { assignment: 'unassigned' };
  return { assignment: 'project', projectRoot: project };
}

export type AssignResult = 'assigned' | 'not-found' | 'key-exists';

/**
 * Methods that take a `project` expect the root of one, `ALL_PROJECTS` or
 * `UNASSIGNED`. Readers on behalf of an agent must pass its project, or null if
 * it is unknown; without the argument they get the entries of all projects.
 */
export class SharedKnowledgeStore {
  /** Entries by key, in the bucket of their project. */
  private workspace = new Map<string, Map<string, KnowledgeEntry>>();
  private planEntries = new Map<string, Map<string, KnowledgeEntry>>(); // planId -> entries
  private changeListeners: Array<() => void> = [];
  private eventBridge?: GraphSink;
  /** SQLite system of record. When absent (persistence disabled/unavailable) the Maps are the only copy. */
  private store?: KnowledgeStore;

  constructor(eventBridge?: GraphSink) {
    this.eventBridge = eventBridge;
  }

  setEventBridge(bridge: GraphSink | undefined): void {
    this.eventBridge = bridge;
  }

  /** True once a SQLite-backed store is attached and receiving every write. */
  hasStore(): boolean {
    return this.store !== undefined;
  }

  /**
   * Attach the SQLite store and hydrate the read cache from it. Entries written to
   * the cache before the DB was ready (and not already newer in SQLite) are flushed
   * to the store first so nothing written during startup is lost.
   */
  attachStore(store: KnowledgeStore): void {
    this.store = store;
    const persisted = new Map<string, number>();
    for (const { entry, planId } of store.load({ includeExpired: true })) {
      persisted.set(KnowledgeStore.rowId(entry, planId), entry.updatedAt);
    }
    const flush = (entry: KnowledgeEntry, planId?: string): void => {
      const prev = persisted.get(KnowledgeStore.rowId(entry, planId));
      if (prev === undefined || prev < entry.updatedAt) store.upsert(entry, planId);
    };
    for (const entry of this.workspaceEntries()) flush(entry);
    for (const [planId, map] of this.planEntries) {
      for (const entry of map.values()) flush(entry, planId);
    }

    this.workspace.clear();
    this.planEntries.clear();
    for (const { entry, planId } of store.load({ includeExpired: true })) {
      this.entriesBeside(entry, planId).set(entry.key, entry);
    }
    this.notifyChange();
  }

  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChange(): void {
    for (const fn of this.changeListeners) fn();
  }

  /** The map for entries of the same project or plan. */
  private entriesBeside(entry: KnowledgeEntry, planId?: string): Map<string, KnowledgeEntry> {
    return entry.scope === 'workspace' ? this.bucket(projectOf(entry)) : this.planMap(planId);
  }

  private bucket(project: string): Map<string, KnowledgeEntry> {
    return mapIn(this.workspace, bucketOf(project));
  }

  private planMap(planId = DEFAULT_PLAN_ID): Map<string, KnowledgeEntry> {
    return mapIn(this.planEntries, planId);
  }

  private workspaceEntries(): KnowledgeEntry[] {
    return [...this.workspace.values()].flatMap((entries) => [...entries.values()]);
  }

  /** Workspace entries that an agent of `project` receives, its own first; all for the user, without the argument. */
  private received(project: string | null | undefined): KnowledgeEntry[] {
    if (project === undefined) return this.workspaceEntries();
    const projects = project === null ? [ALL_PROJECTS] : [project, ALL_PROJECTS];
    return projects.flatMap((p) => [...(this.workspace.get(bucketOf(p))?.values() ?? [])]);
  }

  /**
   * Write a knowledge entry. Upserts by key within its project or plan. A
   * workspace entry without `project` is unassigned, so no agent receives it.
   */
  write(
    key: string,
    value: string,
    scope: KnowledgeScope,
    author: string,
    authorId: string,
    planId?: string,
    validUntil?: number,
    tier?: KnowledgeTier,
    source?: KnowledgeSource,
    project: string = UNASSIGNED,
  ): KnowledgeEntry {
    const now = Date.now();
    const inPlan = scope === 'plan' ? planId ?? DEFAULT_PLAN_ID : undefined;
    const entries = scope === 'plan' ? this.planMap(inPlan) : this.bucket(project);
    const existing = entries.get(key);
    const place = scope === 'plan'
      ? { projectRoot: placeIn(project).projectRoot ?? existing?.projectRoot }
      : placeIn(project);
    const entry: KnowledgeEntry = {
      key,
      value,
      scope,
      author,
      authorId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      validFrom: existing?.validFrom ?? now,
      validUntil,
      tier: tier ?? existing?.tier,
      source: source ?? existing?.source,
      ...place,
    };
    entries.set(key, entry);
    this.store?.upsert(entry, inPlan);
    for (const evicted of this.enforceLimit(entries, scope === 'plan' ? MAX_PLAN_ENTRIES : MAX_WORKSPACE_ENTRIES)) {
      this.forget(evicted, inPlan);
    }
    this.notifyChange();
    this.eventBridge?.ingestKnowledge(entry, 'write');
    return entry;
  }

  /** Removes what is stored elsewhere about an entry that left its map. */
  private forget(entry: KnowledgeEntry, planId?: string): void {
    this.store?.delete(entry, planId);
    this.eventBridge?.ingestKnowledge(entry, 'delete');
  }

  /**
   * Write an auto-scanned entry only if no user or agent entry with the same key already exists
   * in the same project or plan.
   * Returns the final entry (either the preserved existing one or the newly written auto entry).
   */
  writeIfNotUserAuthored(
    key: string,
    value: string,
    scope: KnowledgeScope,
    author: string,
    authorId: string,
    planId?: string,
    validUntil?: number,
    tier?: KnowledgeTier,
    project: string = UNASSIGNED,
  ): KnowledgeEntry | null {
    const map = scope === 'workspace'
      ? this.workspace.get(bucketOf(project))
      : this.planEntries.get(planId ?? DEFAULT_PLAN_ID);
    const existing = map?.get(key);
    if (existing && (existing.source === 'user' || existing.source === 'agent')) {
      return existing;
    }
    return this.write(key, value, scope, author, authorId, planId, validUntil, tier, 'auto', project);
  }

  /**
   * Read entries. With a key, the most specific entry: of the plan, else of the
   * project, else of all projects. Without one, all entries (workspace + plan).
   * By default excludes expired entries — pass includeExpired=true to see them.
   */
  read(key?: string, planId?: string, includeExpired = false, project?: string | null): KnowledgeEntry[] {
    const now = Date.now();
    const isValid = (e: KnowledgeEntry) => includeExpired || !e.validUntil || e.validUntil > now;
    const { workspace, plan } = this.getAllEntries(planId, project);
    if (!key) return [...workspace, ...plan].filter(isValid);

    const entry = [...plan, ...workspace].find((e) => e.key === key && isValid(e));
    return entry ? [entry] : [];
  }

  /**
   * Read all entries including expired (for UI display with stale styling).
   */
  readAll(planId?: string): KnowledgeEntry[] {
    return this.read(undefined, planId, true);
  }

  /**
   * Delete an entry. Returns true if found and deleted.
   * callerAuthorId is used to enforce ownership for agents (user can delete any).
   */
  delete(key: string, scope: KnowledgeScope, callerAuthorId: string, planId?: string, project: string = UNASSIGNED): boolean {
    const inPlan = scope === 'plan' ? planId ?? DEFAULT_PLAN_ID : undefined;
    const entries = inPlan === undefined ? this.workspace.get(bucketOf(project)) : this.planEntries.get(inPlan);
    const entry = entries?.get(key);
    if (!entries || !entry) return false;
    // User can delete any, agents can only delete their own
    if (callerAuthorId !== 'user' && entry.authorId !== callerAuthorId) return false;
    entries.delete(key);
    this.forget(entry, inPlan);
    this.notifyChange();
    return true;
  }

  // ── Projects ──

  /**
   * Gives a workspace entry to a project or to all projects. The same key can
   * exist in several projects, so `from` names the one that has the entry now.
   * An entry with this key in the target stays as it is.
   */
  assignEntry(key: string, target: string, from: string = UNASSIGNED): AssignResult {
    const entry = this.workspace.get(bucketOf(from))?.get(key);
    if (!entry) return 'not-found';
    if (bucketOf(target) === bucketOf(from)) return 'assigned';
    if (this.workspace.get(bucketOf(target))?.has(key)) return 'key-exists';
    this.move(entry, target);
    this.notifyChange();
    return 'assigned';
  }

  /** Keeps `updatedAt`, because the content is as old as before. Of two entries with the same key the newer one stays. */
  private move(entry: KnowledgeEntry, target: string): void {
    this.entriesBeside(entry).delete(entry.key);
    this.forget(entry);
    const entries = this.bucket(target);
    const held = entries.get(entry.key);
    if (held && held.updatedAt >= entry.updatedAt) return;
    const moved = inProject(entry, target);
    entries.set(moved.key, moved);
    this.store?.upsert(moved);
    this.eventBridge?.ingestKnowledge(moved, 'write');
  }

  /** The project in which the user means this key: `preferred` if it has the key, else the only one that has it. */
  projectWith(key: string, preferred: string): string {
    const entries = this.workspaceEntries().filter((e) => e.key === key);
    const isPreferred = entries.some((e) => bucketOf(projectOf(e)) === bucketOf(preferred));
    return !isPreferred && entries.length === 1 ? projectOf(entries[0]) : preferred;
  }

  /** Workspace entries of versions that did not store the project. */
  oldEntries(): KnowledgeEntry[] {
    return [...(this.workspace.get(bucketOf(UNASSIGNED))?.values() ?? [])].filter((e) => !e.assignment);
  }

  /**
   * Assigns the entries of older versions. Imported files are deleted, because
   * they are imported again with their project. `findProject` returns null for an
   * unknown project and undefined to leave the entry for another call. Notes
   * that were written without a plan become unassigned workspace entries.
   */
  assignOldEntries(findProject: (entry: KnowledgeEntry) => string | null | undefined): void {
    let changed = false;
    for (const entry of this.oldEntries()) {
      const project = entry.source === 'auto' ? null : findProject(entry);
      if (project === undefined) continue;
      changed = true;
      if (entry.source === 'auto') {
        this.bucket(UNASSIGNED).delete(entry.key);
        this.forget(entry);
      } else {
        this.move(entry, project ?? UNASSIGNED);
      }
    }
    const notes = [...(this.planEntries.get(DEFAULT_PLAN_ID)?.values() ?? [])];
    if (notes.length > 0) {
      this.clearEntries(DEFAULT_PLAN_ID);
      for (const note of notes) if (note.source !== 'auto') this.keepNote(note);
      changed = true;
    }
    if (changed) this.notifyChange();
  }

  /** The note is not related to an entry that happens to have the same key, so both stay. */
  private keepNote(note: KnowledgeEntry): void {
    const entries = this.bucket(UNASSIGNED);
    let { key } = note;
    for (let n = 2; entries.has(key); n++) {
      if (entries.get(key)!.value === note.value) return;
      key = `${note.key} (${n})`;
    }
    const entry = inProject({ ...note, key, scope: 'workspace' }, UNASSIGNED);
    entries.set(key, entry);
    this.store?.upsert(entry);
  }

  /**
   * Get a markdown summary of the knowledge that an agent of `project` receives,
   * grouped by scope and author.
   */
  getSummary(project: string | null, planId?: string): string {
    const entries = this.read(undefined, planId, false, project);
    const lines = (scope: KnowledgeScope) => entries.filter((e) => e.scope === scope).map((e) => {
      const val = e.value.length > SUMMARY_TRUNCATE
        ? e.value.slice(0, SUMMARY_TRUNCATE) + '...'
        : e.value;
      return `- **${e.key}** (by ${e.author}): ${val}`;
    });
    const sections: string[] = [];
    const workspace = lines('workspace');
    if (workspace.length > 0) sections.push('## Workspace Knowledge', ...workspace);
    const plan = lines('plan');
    if (plan.length > 0) sections.push('', '## Plan Knowledge', ...plan);
    return sections.length === 0 ? 'No shared knowledge yet.' : sections.join('\n');
  }

  /**
   * Remove all plan-scoped entries for a given plan.
   */
  clearPlan(planId: string): void {
    this.clearEntries(planId);
    this.notifyChange();
  }

  private clearEntries(planId: string): void {
    const entries = [...(this.planEntries.get(planId)?.values() ?? [])];
    this.planEntries.delete(planId);
    for (const entry of entries) this.forget(entry, planId);
  }

  /** IDs of all plans that have a bucket of entries, `_default` included. */
  getPlanIds(): string[] {
    return [...this.planEntries.keys()];
  }

  /** All entries of the workspace and of every plan as JSON-safe data. */
  serialize(): SharedKnowledgeState {
    return {
      workspace: this.serializeWorkspace(),
      plans: this.getPlanIds().map((planId) => [planId, this.serializePlan(planId)]),
    };
  }

  /**
   * Replace all entries. Does not fire onChange and does not write to SQLite,
   * because a window that only follows another one writes no files; `attachStore`
   * writes restored entries when a database opens later.
   */
  restore(data: Partial<SharedKnowledgeState> | null | undefined): void {
    this.restoreWorkspace(data?.workspace ?? []);
    this.planEntries = new Map((data?.plans ?? []).map(([planId, entries]) => [planId, entryMap(entries)]));
  }

  /**
   * Serialize for persistence (workspace only — plan entries live with the plan).
   */
  serializeWorkspace(): KnowledgeEntry[] {
    return copyEntries(this.workspaceEntries());
  }

  /**
   * Serialize plan entries for a specific plan.
   */
  serializePlan(planId: string): KnowledgeEntry[] {
    const planMap = this.planEntries.get(planId);
    return planMap ? copyEntries(planMap.values()) : [];
  }

  /**
   * Restore workspace entries from persistence.
   */
  restoreWorkspace(entries: KnowledgeEntry[]): void {
    this.workspace.clear();
    for (const entry of copyEntries(entries)) this.bucket(projectOf(entry)).set(entry.key, entry);
  }

  /**
   * Restore plan entries from persistence.
   */
  restorePlan(planId: string, entries: KnowledgeEntry[]): void {
    this.planEntries.set(planId, entryMap(entries));
  }

  /**
   * Entries of a plan and of the workspace, expired ones included. See the class
   * for `project`. Notes without a plan can come from any project, so only the
   * user gets them.
   */
  getAllEntries(planId?: string, project?: string | null): { workspace: KnowledgeEntry[]; plan: KnowledgeEntry[] } {
    const bucket = planId ?? (project === undefined ? DEFAULT_PLAN_ID : undefined);
    return {
      workspace: this.received(project),
      plan: bucket === undefined ? [] : [...(this.planEntries.get(bucket)?.values() ?? [])],
    };
  }

  /** FIFO-evict the oldest entries (by createdAt) beyond max. Returns the evicted entries. */
  private enforceLimit(map: Map<string, KnowledgeEntry>, max: number): KnowledgeEntry[] {
    if (map.size <= max) return [];
    const evicted = [...map.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, map.size - max);
    for (const entry of evicted) map.delete(entry.key);
    return evicted;
  }
}
