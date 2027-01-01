/**
 * Budget Manager — tracks spending per plan and per agent.
 * Supports limits, per-agent breakdown, and warning thresholds.
 */

export interface BudgetEntry {
  planId: string;
  agentId: string;
  costUsd: number;
  tokens: number;
  timestamp: number;
}

export interface BudgetSummary {
  spent: number;
  limit: number;
  remaining: number;
  percentUsed: number;
}

export interface AgentCostBreakdown {
  agentId: string;
  costUsd: number;
  tokens: number;
  entries: number;
}

export interface BudgetTotal {
  planId: string;
  agentId: string;
  costUsd: number;
  tokens: number;
  entries: number;
}

export interface BudgetState {
  limits: Record<string, number>;         // planId → maxUsd
  entries: BudgetEntry[];
  /** Totals of the entries older than the ones kept in `entries`. */
  olderTotals?: BudgetTotal[];
  warningThreshold?: number;
  enforcementMode?: 'off' | 'warn' | 'hard';
}

const MAX_SERIALIZED_ENTRIES = 1000;

function addTotal(totals: Map<string, BudgetTotal>, add: BudgetTotal): void {
  const key = JSON.stringify([add.planId, add.agentId]);
  const total = totals.get(key);
  if (!total) {
    totals.set(key, { ...add });
    return;
  }
  total.costUsd += add.costUsd;
  total.tokens += add.tokens;
  total.entries += add.entries;
}

export class BudgetManager {
  private limits = new Map<string, number>();     // planId → maxUsd
  private entries: BudgetEntry[] = [];
  private olderTotals = new Map<string, BudgetTotal>();
  private listeners: Array<() => void> = [];
  private warningThreshold = 0.8;
  private enforcementMode: 'off' | 'warn' | 'hard' = 'warn';

  /** Set a budget limit for a plan. */
  setLimit(planId: string, maxUsd: number): void {
    if (this.limits.get(planId) === maxUsd) return;
    this.limits.set(planId, maxUsd);
    this.emitChange();
  }

  /** Get the limit for a plan. */
  getLimit(planId: string): number | undefined {
    return this.limits.get(planId);
  }

  /** Set the warning threshold (0-1). */
  setWarningThreshold(threshold: number): void {
    const clamped = Math.max(0, Math.min(1, threshold));
    if (Object.is(clamped, this.warningThreshold)) return;
    this.warningThreshold = clamped;
    this.emitChange();
  }

  /** Get the warning threshold. */
  getWarningThreshold(): number {
    return this.warningThreshold;
  }

  /** Record a cost entry for a plan/agent. */
  recordCost(planId: string, agentId: string, costUsd: number, tokens = 0): void {
    this.entries.push({
      planId,
      agentId,
      costUsd,
      tokens,
      timestamp: Date.now(),
    });
    this.emitChange();
  }

  /** Get remaining budget for a plan. */
  getRemaining(planId: string): BudgetSummary {
    const limit = this.limits.get(planId) ?? 0;
    const spent = [...this.olderTotals.values(), ...this.entries]
      .filter((e) => e.planId === planId)
      .reduce((sum, e) => sum + e.costUsd, 0);
    const remaining = Math.max(0, limit - spent);
    const percentUsed = limit > 0 ? spent / limit : 0;
    return { spent, limit, remaining, percentUsed };
  }

  /** Check if budget is exceeded. */
  isExceeded(planId: string): boolean {
    const summary = this.getRemaining(planId);
    return summary.limit > 0 && summary.spent >= summary.limit;
  }

  /** Check if budget is at warning threshold. */
  isWarning(planId: string): boolean {
    const summary = this.getRemaining(planId);
    return summary.limit > 0 && summary.percentUsed >= this.warningThreshold && !this.isExceeded(planId);
  }

  /** Set the enforcement mode. */
  setEnforcementMode(mode: 'off' | 'warn' | 'hard'): void {
    if (this.enforcementMode === mode) return;
    this.enforcementMode = mode;
    this.emitChange();
  }

  /** Get the enforcement mode. */
  getEnforcementMode(): 'off' | 'warn' | 'hard' {
    return this.enforcementMode;
  }

  /** Whether execution should halt for a plan (hard enforcement + exceeded budget). */
  shouldHalt(planId: string): boolean {
    return this.enforcementMode === 'hard' && this.isExceeded(planId);
  }

  /** Get per-agent cost breakdown for a plan. */
  getBreakdown(planId: string): AgentCostBreakdown[] {
    const byAgent = new Map<string, { costUsd: number; tokens: number; entries: number }>();
    for (const t of this.olderTotals.values()) {
      if (t.planId !== planId) continue;
      byAgent.set(t.agentId, { costUsd: t.costUsd, tokens: t.tokens, entries: t.entries });
    }
    for (const e of this.entries) {
      if (e.planId !== planId) continue;
      const existing = byAgent.get(e.agentId) ?? { costUsd: 0, tokens: 0, entries: 0 };
      existing.costUsd += e.costUsd;
      existing.tokens += e.tokens;
      existing.entries++;
      byAgent.set(e.agentId, existing);
    }
    return Array.from(byAgent.entries()).map(([agentId, data]) => ({
      agentId,
      ...data,
    }));
  }

  /** Serialize for persistence. */
  serialize(): BudgetState {
    const older = new Map<string, BudgetTotal>();
    for (const total of this.olderTotals.values()) addTotal(older, total);
    for (const e of this.entries.slice(0, -MAX_SERIALIZED_ENTRIES)) {
      addTotal(older, { planId: e.planId, agentId: e.agentId, costUsd: e.costUsd, tokens: e.tokens, entries: 1 });
    }
    return {
      limits: Object.fromEntries(this.limits),
      entries: this.entries.slice(-MAX_SERIALIZED_ENTRIES).map((e) => ({ ...e })),
      olderTotals: [...older.values()],
      warningThreshold: this.warningThreshold,
      enforcementMode: this.enforcementMode,
    };
  }

  /** Restore from persistence. */
  /** Replace all state. Does not fire onChange. */
  restore(state: Partial<BudgetState> | null | undefined): void {
    // JSON turns an infinite limit into null; without a limit the plan is unlimited as well.
    this.limits = new Map(Object.entries(state?.limits ?? {}).filter(([, max]) => Number.isFinite(max)));
    this.entries = (state?.entries ?? []).map((e) => ({
      ...e,
      costUsd: Number.isFinite(e.costUsd) ? e.costUsd : 0,
      tokens: Number.isFinite(e.tokens) ? e.tokens : 0,
    }));
    this.olderTotals.clear();
    for (const total of state?.olderTotals ?? []) addTotal(this.olderTotals, total);
    // Older data has neither setting; keep the configured values then.
    this.warningThreshold = state?.warningThreshold ?? this.warningThreshold;
    this.enforcementMode = state?.enforcementMode ?? this.enforcementMode;
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }
}
