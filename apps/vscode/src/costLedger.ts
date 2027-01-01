/**
 * CostLedger — durable, terminate-proof cost totals per agent and session.
 *
 * SEMANTICS (read before changing): cost sources report CUMULATIVE session totals
 * (Claude statusLine `cost.total_cost_usd`, summed OTel `claude_code.cost.usage`,
 * transcript running estimate) — not per-turn deltas. Summing every recorded sample
 * would double-count. So rows are keyed by (agentId, sessionId, source) and each
 * `record()` REPLACES the previous sample for that key (latest timestamp wins).
 *
 * An agent's total is then:
 *   sum over its sessions of the value from the highest-precedence source present
 *   for that session (COST_SOURCE_PRECEDENCE, same as CostResolver).
 * A lower-precedence sample can never override or add to a higher-precedence one.
 *
 * There is deliberately no terminate/clear API: cost outlives the agent. Only
 * `prune()` removes data. Running totals are held in memory so reads on the render
 * path never touch SQLite; SQLite is hydrated on construction and written through.
 * With `db === null` (persistence disabled, or detached) the ledger works purely in memory.
 */

import { copyJson, TrackedMap, type MapPatch } from './changeLog.js';
import { COST_SOURCE_PRECEDENCE, type CostSource } from './costResolver.js';
import type { EventHorizonDB } from './persistence.js';

export interface CostEntry {
  agentId: string;
  sessionId?: string;
  planId?: string;
  model?: string;
  source: CostSource;
  /** Cumulative session cost in USD as reported by `source` (not a delta). */
  costUsd: number;
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreation?: number;
  };
  timestamp: number;
}

type LedgerDb = Pick<EventHorizonDB, 'upsertCostEntry' | 'queryCostByAgent' | 'queryCostTotals' | 'pruneCostLedger'>;

const rowId = (agentId: string, sessionId: string | undefined, source: CostSource): string =>
  `${agentId}|${sessionId ?? ''}|${source}`;

export interface CostLedgerState {
  rows: Array<[string, CostEntry]>;
  /** Derived from the rows, but carried so that a copy never has to derive them again. */
  agentTotals: Array<[string, number]>;
  sessionTotals: Array<[string, number]>;
}

export interface CostLedgerPatch {
  rows: MapPatch<CostEntry>;
  agentTotals: MapPatch<number>;
  sessionTotals: MapPatch<number>;
}

export class CostLedger {
  /** One row per (agent, session, source) — the latest cumulative sample. */
  private readonly rows = new TrackedMap<CostEntry>();
  private readonly agentTotals = new TrackedMap<number>();
  private readonly sessionTotals = new TrackedMap<number>();
  private bulkListeners: Array<() => void> = [];

  constructor(private db: LedgerDb | null) {
    if (!db) return;
    this.load(db);
    // Loading what the database already holds is not a change to pass on.
    for (const map of [this.rows, this.agentTotals, this.sessionTotals]) map.drain();
  }

  /** Register a callback fired when attach() or prune() changes the rows. record() does not fire it. */
  onBulkChange(listener: () => void): void {
    this.bulkListeners.push(listener);
  }

  private notifyBulkChange(): void {
    for (const fn of this.bulkListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  /**
   * Switch an in-memory ledger onto SQLite once the database opens. The DB opens
   * asynchronously after activation, so samples can arrive first: persisted rows
   * are loaded (an in-memory sample wins only when it is newer) and everything
   * held in memory is written through.
   */
  attach(db: LedgerDb): void {
    if (this.db) return;
    const pending = [...this.rows];
    this.db = db;
    const loaded = this.load(db);
    for (const [id, entry] of pending) {
      if (this.rows.get(id) === entry) this.write(id, entry);
    }
    if (loaded) this.notifyBulkChange();
  }

  /** Stop writing to the database. The rows stay in memory, and attach() can follow. */
  detach(): void {
    this.db = null;
  }

  /** The stored sample of one agent, session and source. */
  row(agentId: string, sessionId: string | undefined, source: CostSource): CostEntry | undefined {
    return this.rows.get(rowId(agentId, sessionId, source));
  }

  serialize(): CostLedgerState {
    return copyJson({
      rows: [...this.rows],
      agentTotals: [...this.agentTotals],
      sessionTotals: [...this.sessionTotals],
    });
  }

  /** Replace everything in memory. Writes nothing and leaves nothing for drainPatch. */
  restore(data: Partial<CostLedgerState> | null | undefined): void {
    const state = copyJson(data ?? {});
    this.rows.load(state.rows ?? []);
    this.agentTotals.load(state.agentTotals ?? []);
    this.sessionTotals.load(state.sessionTotals ?? []);
  }

  drainPatch(): CostLedgerPatch | null {
    if (![this.rows, this.agentTotals, this.sessionTotals].some((m) => m.hasChanges())) return null;
    return copyJson({
      rows: this.rows.drain(),
      agentTotals: this.agentTotals.drain(),
      sessionTotals: this.sessionTotals.drain(),
    });
  }

  /** Apply a patch from another window. Writes nothing and recomputes nothing. */
  applyPatch(data: CostLedgerPatch): void {
    const patch = copyJson(data);
    this.rows.applyPatch(patch.rows);
    this.agentTotals.applyPatch(patch.agentTotals);
    this.sessionTotals.applyPatch(patch.sessionTotals);
  }

  record(entry: CostEntry): void {
    if (!Number.isFinite(entry.costUsd) || entry.costUsd < 0) return;
    const id = rowId(entry.agentId, entry.sessionId, entry.source);
    const prev = this.rows.get(id);
    if (prev && prev.timestamp > entry.timestamp) return; // stale sample
    if (prev && JSON.stringify(prev) === JSON.stringify(entry)) return;
    this.rows.set(id, entry);
    this.recompute(entry.agentId);
    this.write(id, entry);
  }

  private write(id: string, entry: CostEntry): void {
    this.db?.upsertCostEntry({
      id,
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      planId: entry.planId,
      model: entry.model,
      source: entry.source,
      costUsd: entry.costUsd,
      inputTokens: entry.tokens?.input,
      outputTokens: entry.tokens?.output,
      cacheReadTokens: entry.tokens?.cacheRead,
      cacheCreationTokens: entry.tokens?.cacheCreation,
      timestamp: entry.timestamp,
    });
  }

  totalForAgent(agentId: string): number {
    return this.agentTotals.get(agentId) ?? 0;
  }

  /** Total for a session id, summed across agents that reported it. */
  totalForSession(sessionId: string): number {
    return this.sessionTotals.get(sessionId) ?? 0;
  }

  allTotals(): Map<string, number> {
    return new Map(this.agentTotals);
  }

  /**
   * Drop samples older than `Date.now() - olderThanMs`.
   * @returns Number of rows removed.
   */
  prune(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    const affected = new Set<string>();
    let removed = 0;
    for (const [id, e] of this.rows) {
      if (e.timestamp < cutoff) {
        this.rows.delete(id);
        affected.add(e.agentId);
        removed++;
      }
    }
    if (removed > 0) this.recomputeAll(affected);
    this.db?.pruneCostLedger(olderThanMs);
    if (removed > 0) this.notifyBulkChange();
    return removed;
  }

  /** Take over every database row that memory lacks or holds an older sample of. */
  private load(db: LedgerDb): boolean {
    const affected = new Set<string>();
    for (const { agentId } of db.queryCostTotals()) {
      for (const r of db.queryCostByAgent(agentId)) {
        const id = rowId(r.agentId, r.sessionId, r.source);
        const held = this.rows.get(id);
        if (held && held.timestamp >= r.timestamp) continue;
        affected.add(r.agentId);
        this.rows.set(id, {
          agentId: r.agentId,
          sessionId: r.sessionId,
          planId: r.planId,
          model: r.model,
          source: r.source,
          costUsd: r.costUsd,
          tokens: {
            input: r.inputTokens,
            output: r.outputTokens,
            cacheRead: r.cacheReadTokens,
            cacheCreation: r.cacheCreationTokens,
          },
          timestamp: r.timestamp,
        });
      }
    }
    if (affected.size > 0) this.recomputeAll(affected);
    return affected.size > 0;
  }

  /** Recompute one agent's total (and its sessions') from the winning source per session. */
  private recompute(agentId: string): void {
    this.recomputeAll(new Set([agentId]));
  }

  /** The same for many agents, in one pass over the rows. */
  private recomputeAll(agentIds: Set<string>): void {
    const byAgent = new Map<string, Map<string, Map<CostSource, number>>>();
    for (const e of this.rows.values()) {
      if (!agentIds.has(e.agentId)) continue;
      let bySession = byAgent.get(e.agentId);
      if (!bySession) byAgent.set(e.agentId, (bySession = new Map()));
      const key = e.sessionId ?? '';
      let perSource = bySession.get(key);
      if (!perSource) bySession.set(key, (perSource = new Map()));
      perSource.set(e.source, e.costUsd);
    }

    for (const agentId of agentIds) {
      const bySession = byAgent.get(agentId);
      if (!bySession) {
        this.agentTotals.delete(agentId);
        continue;
      }
      let agentTotal = 0;
      for (const perSource of bySession.values()) {
        const winner = COST_SOURCE_PRECEDENCE.find((s) => perSource.has(s));
        if (winner) agentTotal += perSource.get(winner)!;
      }
      this.agentTotals.set(agentId, agentTotal);
    }

    this.rebuildSessionTotals();
  }

  private rebuildSessionTotals(): void {
    // (sessionId -> agentId -> source -> cost); a session id may in theory be shared by agents.
    const grouped = new Map<string, Map<string, Map<CostSource, number>>>();
    for (const e of this.rows.values()) {
      if (e.sessionId === undefined) continue;
      let byAgent = grouped.get(e.sessionId);
      if (!byAgent) grouped.set(e.sessionId, (byAgent = new Map()));
      let m = byAgent.get(e.agentId);
      if (!m) byAgent.set(e.agentId, (m = new Map()));
      m.set(e.source, e.costUsd);
    }
    // Only differences are written, so a patch carries only the totals that moved.
    for (const sessionId of [...this.sessionTotals.keys()]) {
      if (!grouped.has(sessionId)) this.sessionTotals.delete(sessionId);
    }
    for (const [sessionId, byAgent] of grouped) {
      let total = 0;
      for (const m of byAgent.values()) {
        const winner = COST_SOURCE_PRECEDENCE.find((s) => m.has(s));
        if (winner) total += m.get(winner)!;
      }
      this.sessionTotals.set(sessionId, total);
    }
  }
}
