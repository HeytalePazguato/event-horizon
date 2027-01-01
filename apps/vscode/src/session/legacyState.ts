/**
 * State that versions before the shared session kept per editor: reads it,
 * checks it, and merges it into the slices of the shared state. Pure functions.
 *
 * The values can come from another window, so every field is checked. Invalid
 * items are left out; they never make a merge fail.
 */
import * as path from 'path';
import type { AgentType } from '@event-horizon/core';
import { AgentProfiler, type TaskRecord } from '../agentProfiler';
import { BudgetManager, type BudgetEntry, type BudgetState, type BudgetTotal } from '../budgetManager';
import { copyJson } from '../changeLog';
import { CostLedger } from '../costLedger';
import { COST_SOURCE_PRECEDENCE } from '../costResolver';
import type { CostTrackerState } from '../costTracker';
import { KNOWLEDGE_MIGRATED_FLAG, KnowledgeStore, LEGACY_KNOWLEDGE_KEY } from '../knowledgeStore';
import { MessageQueue } from '../messageQueue';
import { ModelTierManager } from '../modelTierManager';
import type { AgentSession, CostLedgerRow, CostTotal } from '../persistence';
import { normalizeSourceFile, type PlanBoard, type PlanTask } from '../planBoard';
import { RoleManager, type RoleDefinition, type RoleManagerState } from '../roleManager';
import type { KnowledgeEntry, SharedKnowledgeState } from '../sharedKnowledge';
import type { MedalState } from './slices';

/** Keys of `globalState`. */
const STATE_KEYS = [
  'planBoards', 'planBoard', 'agentRoles', 'agentHandles', 'agentAliases', 'agentProfiles', 'modelTierStats',
  'sessionStore', 'budgetState', LEGACY_KNOWLEDGE_KEY, KNOWLEDGE_MIGRATED_FLAG, 'medals', 'singularityStats',
  'eventServerToken',
] as const;

/** Plain JSON data as saved; `readLegacyState` checks it. */
export type SavedState = Partial<Record<(typeof STATE_KEYS)[number], unknown>>;

export function collectSavedState(getState: (key: string) => unknown): SavedState {
  const state: SavedState = {};
  for (const key of STATE_KEYS) {
    const value = getState(key);
    if (value !== undefined) state[key] = copyJson(value);
  }
  return state;
}

// ── Checks ──────────────────────────────────────────────────────────────────

type Fields = Record<string, unknown>;

export const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const text = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const number = (v: unknown, fallback = 0): number => (isNumber(v) ? v : fallback);
const numberOrNull = (v: unknown): number | null => (isNumber(v) ? v : null);
/** Earlier versions saved negative values for unknown ones. */
const amount = (v: unknown): number => Math.max(0, number(v));
const oneOf = <const T extends string>(v: unknown, allowed: readonly T[]): T | undefined => allowed.find((a) => a === v);
const objects = (v: unknown): Fields[] => (Array.isArray(v) ? v.filter(isObject) : []);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isText) : []);

function entriesOf<T>(v: unknown, isValue: (value: unknown) => value is T): Array<[string, T]> {
  return isObject(v) ? Object.entries(v).filter((entry): entry is [string, T] => isValue(entry[1])) : [];
}

function present<T>(value: T | null): value is T {
  return value !== null;
}

// ── Reading ─────────────────────────────────────────────────────────────────

export interface LegacyState {
  plans: PlanBoard[];
  roles: RoleManagerState;
  handles: Array<{ route: string; agentId: string }>;
  aliases: Array<{ agentId: string; alias: string }>;
  profiles: TaskRecord[];
  modelStats: ModelStat[];
  sessions: Record<string, string>;
  budgets: Required<Pick<BudgetState, 'limits' | 'entries' | 'olderTotals'>>;
  knowledge: KnowledgeEntry[];
  /** From then on the database held the knowledge, unless it was switched off. */
  knowledgeMigrated: boolean;
  medals: MedalState;
  singularity: Record<string, number>;
  signingToken: string | null;
}

type ModelTierState = ReturnType<ModelTierManager['serialize']>;
type ModelStat = ModelTierState['stats'][number];

export function readLegacyState(saved: SavedState): LegacyState {
  const budget = isObject(saved.budgetState) ? saved.budgetState : {};
  const medals = isObject(saved.medals) ? saved.medals : {};
  return {
    plans: readPlans(saved),
    roles: readRoles(saved.agentRoles),
    handles: identities(saved.agentHandles).flatMap(({ route, agentId }) =>
      (isText(route) && isText(agentId) ? [{ route, agentId }] : [])),
    aliases: identities(saved.agentAliases).flatMap(({ agentId, alias }) =>
      (isText(agentId) && isText(alias) ? [{ agentId, alias }] : [])),
    profiles: objects(saved.agentProfiles).map(readTaskRecord).filter(present),
    modelStats: objects(isObject(saved.modelTierStats) ? saved.modelTierStats.stats : []).map(readModelStat).filter(present),
    sessions: Object.fromEntries(entriesOf(saved.sessionStore, isText)),
    budgets: {
      limits: Object.fromEntries(entriesOf(budget.limits, isNumber)),
      entries: objects(budget.entries).map(readBudgetEntry).filter(present),
      olderTotals: objects(budget.olderTotals).map(readBudgetTotal).filter(present),
    },
    knowledge: objects(saved[LEGACY_KNOWLEDGE_KEY]).map(checkKnowledge).filter(present)
      .filter((entry) => entry.scope === 'workspace'),
    knowledgeMigrated: saved[KNOWLEDGE_MIGRATED_FLAG] === true,
    medals: {
      unlockedAchievements: texts(medals.unlockedAchievements),
      achievementTiers: Object.fromEntries(entriesOf(medals.achievementTiers, isNumber)),
      achievementCounts: Object.fromEntries(entriesOf(medals.achievementCounts, isNumber)),
    },
    singularity: Object.fromEntries(entriesOf(saved.singularityStats, isNumber)),
    signingToken: isText(saved.eventServerToken) && /^[\x21-\x7e]{16,256}$/.test(saved.eventServerToken)
      ? saved.eventServerToken
      : null,
  };
}

/** Versions that derived addresses by other rules saved another number, or a plain array. */
const IDENTITY_SCHEMA_VERSION = 2;

function identities(v: unknown): Fields[] {
  return isObject(v) && v.v === IDENTITY_SCHEMA_VERSION ? objects(v.entries) : [];
}

function readPlans(saved: SavedState): PlanBoard[] {
  const boards = objects(saved.planBoards);
  if (boards.length > 0) return boards.map(readPlan).filter(present);
  // Older versions could hold only one plan.
  const only = isObject(saved.planBoard) ? saved.planBoard : null;
  if (!only || objects(only.tasks).length === 0) return [];
  const plan = readPlan(isText(only.id) ? only : { ...only, id: 'legacy-plan', status: 'active' });
  return plan ? [plan] : [];
}

function readPlan(v: Fields): PlanBoard | null {
  const { id, sourceFile } = v;
  if (!isText(id) || !isText(sourceFile)) return null;
  const revision = Math.max(1, number(v.revision, 1));
  return {
    id,
    sourceFile,
    name: text(v.name, id),
    projectRoot: isText(v.projectRoot) ? v.projectRoot : null,
    status: oneOf(v.status, ['active', 'completed', 'archived']) ?? 'active',
    tasks: objects(v.tasks).map((t) => readTask(t, revision)).filter(present),
    createdAt: number(v.createdAt),
    lastUpdatedAt: number(v.lastUpdatedAt),
    onDependencyFailure: oneOf(v.onDependencyFailure, ['cascade', 'block', 'ignore']) ?? 'cascade',
    maxAutoRetries: amount(v.maxAutoRetries),
    orchestratorAgentId: textOrNull(v.orchestratorAgentId),
    strategy: oneOf(v.strategy, ['manual', 'round-robin', 'least-busy', 'capability-match', 'dependency-first']) ?? 'manual',
    maxBudgetUsd: numberOrNull(v.maxBudgetUsd),
    removedTasks: objects(v.removedTasks).flatMap((t) =>
      (isText(t.id) && isNumber(t.revision) ? [{ id: t.id, revision: t.revision }] : [])),
    revision,
    sourceMissing: v.sourceMissing === true,
    lastSelfWriteHash: textOrNull(v.lastSelfWriteHash),
  };
}

function readTask(v: Fields, revision: number): PlanTask | null {
  if (!isText(v.id)) return null;
  return {
    id: v.id,
    title: text(v.title, v.id),
    description: text(v.description),
    status: oneOf(v.status, ['pending', 'claimed', 'in_progress', 'done', 'failed', 'blocked', 'cancelling', 'aborted']) ?? 'pending',
    assignee: textOrNull(v.assignee),
    assigneeName: textOrNull(v.assigneeName),
    claimedAt: numberOrNull(v.claimedAt),
    completedAt: numberOrNull(v.completedAt),
    blockedBy: texts(v.blockedBy),
    role: textOrNull(v.role),
    notes: objects(v.notes).map((n) => ({
      agentId: text(n.agentId), agentName: text(n.agentName), text: text(n.text), ts: number(n.ts),
    })),
    retryCount: amount(v.retryCount),
    maxRetries: amount(v.maxRetries),
    failedReason: textOrNull(v.failedReason),
    acceptanceCriteria: textOrNull(v.acceptanceCriteria),
    verifyCommand: textOrNull(v.verifyCommand),
    complexity: oneOf(v.complexity, ['low', 'medium', 'high']) ?? null,
    modelTier: textOrNull(v.modelTier),
    verificationStatus: oneOf(v.verificationStatus, ['pending', 'passed', 'failed']) ?? null,
    changedAtRevision: number(v.changedAtRevision, revision),
    cancelReason: textOrNull(v.cancelReason),
  };
}

function readRoles(v: unknown): RoleManagerState {
  const saved = isObject(v) ? v : {};
  const fieldsOf = (r: Fields): Partial<Omit<RoleDefinition, 'id' | 'builtIn'>> => ({
    ...(typeof r.name === 'string' && { name: r.name }),
    ...(typeof r.description === 'string' && { description: r.description }),
    ...(Array.isArray(r.skills) && { skills: texts(r.skills) }),
    ...(typeof r.instructions === 'string' && { instructions: r.instructions }),
  });
  return {
    customRoles: objects(saved.customRoles).flatMap((r) => (isText(r.id)
      ? [{ name: r.id, description: '', skills: [], instructions: '', ...fieldsOf(r), id: r.id, builtIn: false }]
      : [])),
    builtInEdits: objects(saved.builtInEdits).flatMap((r) => (isText(r.id) ? [{ ...fieldsOf(r), id: r.id }] : [])),
    assignments: objects(saved.assignments).flatMap((a) => (isText(a.roleId)
      ? [{ roleId: a.roleId, agentType: textOrNull(a.agentType), agentId: textOrNull(a.agentId) }]
      : [])),
  };
}

export function agentTypeFromId(agentId: string): AgentType {
  const id = agentId.toLowerCase();
  if (id.includes('claude')) return 'claude-code';
  if (id.includes('opencode') || id.includes('crush')) return 'opencode';
  if (id.includes('copilot')) return 'copilot';
  if (id.includes('cursor')) return 'cursor';
  return 'unknown';
}

function readTaskRecord(v: Fields): TaskRecord | null {
  const { taskId, agentId } = v;
  const status = oneOf(v.status, ['done', 'failed']);
  if (!isText(taskId) || !isText(agentId) || !status) return null;
  const agentType = text(v.agentType, 'unknown');
  return {
    taskId,
    planId: text(v.planId),
    agentId,
    agentType: agentType === 'unknown' ? agentTypeFromId(agentId) : agentType,
    agentName: text(v.agentName, agentId),
    role: textOrNull(v.role),
    claimedAt: number(v.claimedAt),
    completedAt: number(v.completedAt),
    status,
    durationMs: amount(v.durationMs),
    inputTokens: amount(v.inputTokens),
    outputTokens: amount(v.outputTokens),
    estimatedCostUsd: amount(v.estimatedCostUsd),
    toolCalls: amount(v.toolCalls),
    errorCount: amount(v.errorCount),
  };
}

function readModelStat(v: Fields): ModelStat | null {
  const { key, entry } = v;
  if (!isObject(key) || !isObject(entry) || !isText(key.model)) return null;
  return {
    key: { model: key.model, role: text(key.role), complexity: text(key.complexity) },
    entry: {
      attempts: amount(entry.attempts),
      successes: amount(entry.successes),
      failures: amount(entry.failures),
      avgCostUsd: amount(entry.avgCostUsd),
      totalCostUsd: amount(entry.totalCostUsd),
    },
  };
}

function readBudgetEntry(v: Fields): BudgetEntry | null {
  const { planId, agentId, timestamp } = v;
  if (!isText(planId) || !isText(agentId) || !isNumber(timestamp)) return null;
  // A cost may be negative: a measured value replaced a higher estimate.
  return { planId, agentId, costUsd: number(v.costUsd), tokens: number(v.tokens), timestamp };
}

function readBudgetTotal(v: Fields): BudgetTotal | null {
  const { planId, agentId } = v;
  if (!isText(planId) || !isText(agentId)) return null;
  return { planId, agentId, costUsd: number(v.costUsd), tokens: number(v.tokens), entries: amount(v.entries) };
}

function checkKnowledge(v: Fields | KnowledgeEntry): KnowledgeEntry | null {
  const { key, value, updatedAt } = v;
  const scope = oneOf(v.scope, ['workspace', 'plan']);
  if (!isText(key) || typeof value !== 'string' || !scope || !isNumber(updatedAt)) return null;
  const author = text(v.author, 'unknown');
  const createdAt = number(v.createdAt, updatedAt);
  const tier = oneOf(v.tier, ['L0', 'L1', 'L2']);
  const source = oneOf(v.source, ['auto', 'user', 'agent']);
  return {
    key,
    value,
    scope,
    author,
    authorId: text(v.authorId, author),
    createdAt,
    updatedAt,
    validFrom: number(v.validFrom, createdAt),
    ...(isNumber(v.validUntil) && { validUntil: v.validUntil }),
    ...(tier && { tier }),
    ...(source && { source }),
  };
}

// ── Records from the database ───────────────────────────────────────────────

export interface PlanKnowledge {
  entry: KnowledgeEntry;
  /** Undefined for the workspace. */
  planId?: string;
}

/** What an old database holds besides events. */
export interface LegacyRecords {
  knowledge: PlanKnowledge[];
  sessions: AgentSession[];
  costs: CostLedgerRow[];
}

export function checkRecords(records: LegacyRecords): LegacyRecords {
  return {
    knowledge: records.knowledge.flatMap(({ entry, planId }) => {
      const checked = checkKnowledge(entry);
      return checked && (checked.scope === 'workspace' || isText(planId)) ? [{ entry: checked, planId }] : [];
    }),
    sessions: records.sessions.filter((s) =>
      isText(s.agentId) && isText(s.agentType) && isNumber(s.sessionStart) && isNumber(s.eventCount)
      && [s.totalTokensIn, s.totalTokensOut, s.totalCostUsd].every(isNumber)),
    costs: records.costs.filter((c) =>
      isText(c.id) && isText(c.agentId) && isNumber(c.timestamp) && isNumber(c.costUsd) && c.costUsd >= 0
      && COST_SOURCE_PRECEDENCE.includes(c.source)),
  };
}

/**
 * Knowledge entries that only `globalState` holds: all of them before they were
 * moved to the database, and later the ones written while it was switched off.
 * Older ones are left out, because they may have been deleted since.
 */
export function addSavedKnowledge(records: LegacyRecords, state: LegacyState, hasDatabase: boolean): LegacyRecords {
  const latest = state.knowledgeMigrated && hasDatabase
    ? records.knowledge.reduce((max, { entry }) => Math.max(max, entry.updatedAt), 0)
    : -Infinity;
  const saved = state.knowledge.filter((entry) => entry.updatedAt > latest).map((entry) => ({ entry }));
  return { ...records, knowledge: [...records.knowledge, ...saved] };
}

// ── Merging ─────────────────────────────────────────────────────────────────

export interface MergedState {
  /** New content of the slices that hold old data. */
  slices: Record<string, unknown>;
  /** Records with the plan IDs of the merged state. */
  records: LegacyRecords;
}

/** Merges into `slices`, which stay unchanged. Slices of any other kind are not in the result. */
export function mergeState(slices: Record<string, unknown>, old: LegacyState, records: LegacyRecords): MergedState {
  const target = <T>(id: string): Partial<T> => (isObject(slices[id]) ? (slices[id] as Partial<T>) : {});
  const targetList = <T>(id: string): T[] => (Array.isArray(slices[id]) ? (slices[id] as T[]) : []);

  const plansBefore = target<PlansState>('plans');
  const { boards, newIds } = mergePlans(plansBefore.boards ?? [], old.plans);
  const inPlan = <T extends { planId?: string }>(item: T): T =>
    (item.planId !== undefined && newIds.has(item.planId) ? { ...item, planId: newIds.get(item.planId) } : item);
  const moved: LegacyRecords = {
    knowledge: listKnowledge(mergeKnowledge({}, records.knowledge.map(inPlan))),
    sessions: records.sessions,
    costs: records.costs.map(inPlan),
  };
  const costs = mergeCosts(target<CostTrackerState>('costs'), moved.costs);

  return {
    records: moved,
    slices: {
      // Without an active plan, the plan manager chooses one of the added plans.
      plans: { boards, ...(plansBefore.activePlanId && { activePlanId: plansBefore.activePlanId }) },
      roles: mergeRoles(target<RoleManagerState>('roles'), old.roles),
      messages: mergeIdentities(slices.messages, old),
      profiles: mergeProfiles(targetList<TaskRecord>('profiles'), old.profiles.map(inPlan)),
      modelTiers: mergeModelStats(target<ModelTierState>('modelTiers'), old.modelStats),
      sessions: Object.fromEntries([...Object.entries(old.sessions), ...Object.entries(target<Record<string, string>>('sessions'))]),
      budgets: mergeBudgets(target<BudgetState>('budgets'), {
        limits: Object.fromEntries(Object.entries(old.budgets.limits).map(([id, max]) => [newIds.get(id) ?? id, max])),
        entries: old.budgets.entries.map(inPlan),
        olderTotals: old.budgets.olderTotals.map(inPlan),
      }),
      knowledge: mergeKnowledge(target<SharedKnowledgeState>('knowledge'), moved.knowledge),
      costs,
      medals: mergeMedals(target<MedalState>('medals'), old.medals),
      singularity: mergeSingularity(slices.singularity, old.singularity, costs),
      // Agents hold a token signed with it, so the first editor's key goes on being valid.
      signingToken: slices.signingToken ?? old.signingToken,
    },
  };
}

interface PlansState {
  boards: PlanBoard[];
  activePlanId: string | null;
}

/**
 * The newer version of the same plan file stays, under the ID that the target
 * uses. Another plan with a used ID gets a suffix. `newIds` has every old ID
 * that changed.
 */
function mergePlans(target: PlanBoard[], old: PlanBoard[]): { boards: PlanBoard[]; newIds: Map<string, string> } {
  const boards = new Map(target.map((board) => [board.id, board]));
  const newIds = new Map<string, string>();
  const used = new Set([...boards.keys(), ...old.map((board) => board.id)]);
  for (const board of old) {
    const same = target.filter((t) => isSamePlan(t, board));
    const match = same.find((t) => t.id === board.id) ?? same[0];
    let { id } = board;
    if (match) {
      id = match.id;
      const held = boards.get(id)!;
      if (board.lastUpdatedAt > held.lastUpdatedAt) boards.set(id, replacePlan(held, board));
    } else {
      if (boards.has(id)) {
        let suffix = 2;
        while (used.has(`${id}-${suffix}`)) suffix++;
        id = `${id}-${suffix}`;
        used.add(id);
      }
      boards.set(id, { ...board, id });
    }
    if (id !== board.id) newIds.set(board.id, id);
  }
  return { boards: [...boards.values()], newIds };
}

function isSamePlan(a: PlanBoard, b: PlanBoard): boolean {
  if (path.isAbsolute(a.sourceFile) && path.isAbsolute(b.sourceFile)) {
    return normalizeSourceFile(a.sourceFile) === normalizeSourceFile(b.sourceFile);
  }
  // `inline` and relative paths do not identify a file.
  return a.sourceFile === b.sourceFile && a.id === b.id && a.createdAt === b.createdAt;
}

/** Continues the revisions of the held plan, so agents that ask for changes since one of them get all. */
function replacePlan(held: PlanBoard, newer: PlanBoard): PlanBoard {
  const revision = Math.max(held.revision, newer.revision) + 1;
  const kept = new Set(newer.tasks.map((t) => t.id));
  return {
    ...newer,
    id: held.id,
    projectRoot: newer.projectRoot ?? held.projectRoot,
    revision,
    tasks: newer.tasks.map((t) => ({ ...t, changedAtRevision: revision })),
    removedTasks: held.tasks.filter((t) => !kept.has(t.id)).map((t) => ({ id: t.id, revision })),
  };
}

/** Roles have no time of change, so the ones of the target stay. */
function mergeRoles(target: Partial<RoleManagerState>, old: RoleManagerState): RoleManagerState {
  const roles = new RoleManager();
  // Of two items with the same ID, `restore` keeps the last one.
  roles.restore({
    customRoles: [...old.customRoles, ...(target.customRoles ?? [])],
    builtInEdits: [...(old.builtInEdits ?? []), ...(target.builtInEdits ?? [])],
    assignments: [...old.assignments, ...(target.assignments ?? [])],
  });
  return roles.serialize();
}

/** An address leads to one agent, and an agent keeps the address it has. */
function mergeIdentities(target: unknown, old: LegacyState): unknown {
  const queue = new MessageQueue();
  queue.restore(target as Parameters<MessageQueue['restore']>[0]);
  const routes = new Set(queue.serializeHandles().map((h) => h.route));
  const aliases = new Set(queue.serializeAliases().map((a) => a.alias));
  queue.restoreHandles(old.handles.filter((h) => !routes.has(h.route) && queue.getHandleRoute(h.agentId) === null));
  queue.restoreAliases(old.aliases.filter((a) => !aliases.has(a.alias) && queue.getAlias(a.agentId) === null));
  return queue.serialize();
}

function mergeProfiles(target: TaskRecord[], old: TaskRecord[]): TaskRecord[] {
  const key = (r: TaskRecord): string => JSON.stringify([r.planId, r.taskId, r.agentId, r.completedAt]);
  const held = new Set(target.map(key));
  const profiler = new AgentProfiler();
  // It keeps the last ones when there are too many.
  profiler.restore([...target, ...old.filter((r) => !held.has(key(r)))].sort((a, b) => a.completedAt - b.completedAt));
  return profiler.serialize();
}

/** Each editor counted its own attempts, so they add up. */
function mergeModelStats(target: Partial<ModelTierState>, old: ModelStat[]): ModelTierState {
  const key = ({ key: k }: ModelStat): string => JSON.stringify([k.model, k.role, k.complexity]);
  const stats = new Map((target.stats ?? []).map((stat) => [key(stat), stat]));
  for (const stat of old) {
    const held = stats.get(key(stat));
    if (!held) {
      stats.set(key(stat), stat);
      continue;
    }
    const attempts = held.entry.attempts + stat.entry.attempts;
    const totalCostUsd = held.entry.totalCostUsd + stat.entry.totalCostUsd;
    stats.set(key(stat), {
      key: held.key,
      entry: {
        attempts,
        successes: held.entry.successes + stat.entry.successes,
        failures: held.entry.failures + stat.entry.failures,
        totalCostUsd,
        avgCostUsd: attempts > 0 ? totalCostUsd / attempts : 0,
      },
    });
  }
  return { ...target, stats: [...stats.values()] };
}

/** Spending adds up; a limit that the target has stays. */
function mergeBudgets(target: Partial<BudgetState>, old: LegacyState['budgets']): BudgetState {
  const held = new Set((target.entries ?? []).map((entry) => JSON.stringify(entryKey(entry))));
  const added = old.entries.filter((entry) => !held.has(JSON.stringify(entryKey(entry))));
  const budgets = new BudgetManager();
  budgets.restore({
    ...target,
    limits: Object.fromEntries([...Object.entries(old.limits), ...Object.entries(target.limits ?? {})]),
    entries: [...(target.entries ?? []), ...added].sort((a, b) => a.timestamp - b.timestamp),
    olderTotals: [...(target.olderTotals ?? []), ...old.olderTotals],
  });
  return budgets.serialize();
}

const entryKey = (e: BudgetEntry) => [e.planId, e.agentId, e.timestamp, e.costUsd, e.tokens];

/**
 * The newer value of a key in a project or plan stays. Old entries name no
 * project, so they stay beside those that have one until the host assigns them.
 */
function mergeKnowledge(target: Partial<SharedKnowledgeState>, old: PlanKnowledge[]): SharedKnowledgeState {
  const byId = (entries: KnowledgeEntry[] = []) => new Map(entries.map((e) => [KnowledgeStore.rowId(e), e]));
  const workspace = byId(target.workspace);
  const plans = new Map((target.plans ?? []).map(([id, entries]) => [id, byId(entries)]));
  for (const { entry, planId } of old) {
    let entries = workspace;
    if (entry.scope === 'plan') {
      const id = planId ?? '_default';
      entries = plans.get(id) ?? byId();
      plans.set(id, entries);
    }
    const id = KnowledgeStore.rowId(entry);
    const held = entries.get(id);
    if (!held || held.updatedAt < entry.updatedAt) entries.set(id, entry);
  }
  return {
    workspace: [...workspace.values()],
    plans: [...plans].map(([id, entries]) => [id, [...entries.values()]]),
  };
}

function listKnowledge({ workspace, plans }: SharedKnowledgeState): PlanKnowledge[] {
  return [
    ...workspace.map((entry) => ({ entry })),
    ...plans.flatMap(([planId, entries]) => entries.map((entry) => ({ entry, planId }))),
  ];
}

/** The ledger merges a database by the newer sample and derives the totals again. */
function mergeCosts(target: Partial<CostTrackerState>, rows: CostLedgerRow[]): CostTrackerState {
  const byAgent = new Map<string, CostLedgerRow[]>();
  for (const row of rows) {
    const held = byAgent.get(row.agentId);
    if (held) held.push(row);
    else byAgent.set(row.agentId, [row]);
  }
  const ledger = new CostLedger(null);
  ledger.restore({ rows: target.ledgerRows, agentTotals: target.agentTotals, sessionTotals: target.sessionTotals });
  ledger.attach({
    queryCostTotals: () => [...byAgent.keys()].map((agentId) => ({ agentId }) as CostTotal),
    queryCostByAgent: (agentId) => byAgent.get(agentId) ?? [],
    upsertCostEntry: () => {},
    pruneCostLedger: () => 0,
  });
  const merged = ledger.serialize();
  return {
    live: target.live ?? [],
    ledgerRows: merged.rows,
    agentTotals: merged.agentTotals,
    sessionTotals: merged.sessionTotals,
  };
}

function mergeMedals(target: Partial<MedalState>, old: MedalState): MedalState {
  const highest = (a: Record<string, number> = {}, b: Record<string, number>): Record<string, number> => {
    const result = new Map(Object.entries(a));
    for (const [id, n] of Object.entries(b)) result.set(id, Math.max(result.get(id) ?? n, n));
    return Object.fromEntries(result);
  };
  return {
    unlockedAchievements: [...new Set([...(target.unlockedAchievements ?? []), ...old.unlockedAchievements])],
    achievementTiers: highest(target.achievementTiers, old.achievementTiers),
    achievementCounts: highest(target.achievementCounts, old.achievementCounts),
  };
}

/**
 * Each event was received by one editor only, so the counters add up. Two
 * fields are no counters: the time of the first event is the earliest one, and
 * the cost is the total of the merged ledger, where entries that both editors
 * have count once.
 */
function mergeSingularity(
  target: unknown,
  old: Record<string, number>,
  costs: CostTrackerState,
): Record<string, unknown> | null {
  const held = isObject(target) ? target : null;
  if (Object.keys(old).length === 0) return held;
  const merged = new Map<string, unknown>(Object.entries(held ?? {}));
  for (const [field, value] of Object.entries(old)) {
    const before = amount(merged.get(field));
    // 0 means that nothing was seen yet; -1 is an unknown total.
    if (field === 'firstEventAt') merged.set(field, before && value > 0 ? Math.min(before, value) : before || amount(value));
    else merged.set(field, before + amount(value));
  }
  const total = costs.agentTotals.reduce((sum, [, usd]) => sum + usd, 0);
  if (total > 0) merged.set('totalCostUsd', total);
  return Object.fromEntries(merged);
}
