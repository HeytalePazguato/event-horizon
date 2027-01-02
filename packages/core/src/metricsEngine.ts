/**
 * Derives visual metrics from agent events.
 * @event-horizon/core
 */

import type { AgentEvent, AgentEventType } from './events.js';

export interface AgentMetrics {
  agentId: string;
  load: number;
  toolCalls: number;
  toolFailures: number;
  promptsSubmitted: number;
  subagentSpawns: number;
  activeSubagents: number;
  activeTasks: number;
  errorCount: number;
  sessionStartedAt: number;
  toolBreakdown: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  /** True when estimatedCostUsd is an estimate (transcript-derived or unpriced model). */
  estimated: boolean;
  lastUpdated: number;
}

const EVENT_LOAD_WEIGHT: Partial<Record<AgentEventType, number>> = {
  'agent.spawn': 0.1,
  'agent.idle': 0,
  'agent.error': 0.5,
  'task.start': 0.2,
  'task.progress': 0.3,
  'task.complete': 0.2,
  'task.fail': 0.3,
  'tool.call': 0.4,
  'tool.result': 0.2,
  'file.read': 0.1,
  'file.write': 0.2,
  'message.send': 0.15,
  'message.receive': 0.1,
  'data.transfer': 0.2,
};

const LOAD_DECAY_PER_MS = 0.0002;

export interface MetricsSnapshot {
  metrics: AgentMetrics[];
  /** Terminated agents keep their metrics but have no entry here. */
  loadByAgent: Record<string, number>;
}

const NUMERIC_FIELDS = [
  'load', 'toolCalls', 'toolFailures', 'promptsSubmitted', 'subagentSpawns', 'activeSubagents',
  'activeTasks', 'errorCount', 'sessionStartedAt', 'inputTokens', 'outputTokens',
  'estimatedCostUsd', 'lastUpdated',
] as const;

function copyMetrics(m: AgentMetrics): AgentMetrics {
  return { ...m, toolBreakdown: { ...m.toolBreakdown } };
}

function sameMetrics(a: AgentMetrics, b: AgentMetrics): boolean {
  if (a.estimated !== b.estimated || !NUMERIC_FIELDS.every((f) => Object.is(a[f], b[f]))) return false;
  const tools = Object.keys({ ...a.toolBreakdown, ...b.toolBreakdown });
  return tools.every((t) => Object.is(a.toolBreakdown[t], b.toolBreakdown[t]));
}

export class MetricsEngine {
  private metrics = new Map<string, AgentMetrics>();
  private loadByAgent = new Map<string, number>();
  private listeners: Array<() => void> = [];

  process(event: AgentEvent): void {
    const { agentId } = event;
    const current = this.metrics.get(agentId);
    const before = current && copyMetrics(current);
    const loadBefore = this.loadByAgent.get(agentId);

    this.update(event);

    const after = this.metrics.get(agentId);
    const changed =
      !before || !after || !sameMetrics(before, after) || !Object.is(loadBefore, this.loadByAgent.get(agentId));
    if (changed) this.emitChange();
  }

  private update(event: AgentEvent): void {
    const agentId = event.agentId;
    const now = event.timestamp;

    let m = this.metrics.get(agentId);
    if (!m) {
      m = this.createMetrics(agentId, now);
      this.metrics.set(agentId, m);
      this.loadByAgent.set(agentId, 0);
    }

    // Decay load based on time since last update
    const elapsed = Math.max(0, now - m.lastUpdated);
    let load = this.loadByAgent.get(agentId) ?? 0;
    load = Math.max(0, load - elapsed * LOAD_DECAY_PER_MS);

    const weight = EVENT_LOAD_WEIGHT[event.type] ?? 0.1;
    load = Math.min(1, load + weight);
    this.loadByAgent.set(agentId, load);
    m.load = load;

    m.lastUpdated = now;

    const isSubagent = !!(event.payload?.isSubagent);
    const isToolFailure = !!(event.payload?.isToolFailure);

    switch (event.type) {
      case 'agent.spawn':
        m.sessionStartedAt = now;
        break;
      case 'agent.error':
        m.errorCount += 1;
        if (isToolFailure) m.toolFailures += 1;
        break;
      case 'tool.call': {
        m.toolCalls += 1;
        const toolName = (event.payload?.toolName as string) ?? 'unknown';
        m.toolBreakdown[toolName] = (m.toolBreakdown[toolName] ?? 0) + 1;
        // Cap tool breakdown to prevent unbounded growth
        const keys = Object.keys(m.toolBreakdown);
        if (keys.length > 100) {
          // Remove least-used entries
          const sorted = keys.sort((a, b) => m.toolBreakdown[a] - m.toolBreakdown[b]);
          for (let ki = 0; ki < sorted.length - 100; ki++) delete m.toolBreakdown[sorted[ki]];
        }
        break;
      }
      case 'task.start':
        if (isSubagent) {
          m.subagentSpawns += 1;
          m.activeSubagents += 1;
        } else {
          m.activeTasks += 1;
          m.promptsSubmitted += 1;
        }
        break;
      case 'task.complete':
      case 'task.fail':
        if (isSubagent) {
          if (m.activeSubagents > 0) m.activeSubagents -= 1;
          else m.activeTasks = Math.max(0, m.activeTasks - 1); // flag mismatch fallback
        } else {
          if (m.activeTasks > 0) m.activeTasks -= 1;
          else m.activeSubagents = Math.max(0, m.activeSubagents - 1); // flag mismatch fallback
        }
        break;
      case 'agent.terminate':
        // Clear only the decaying load; keep the entry so cost/tokens stay readable
        this.loadByAgent.delete(agentId);
        m.load = 0;
        this.metrics.set(agentId, { ...m });
        return;
      default:
        break;
    }

    // Accumulate token/cost data from event payload (session totals — replace, not add)
    const payload = event.payload as Record<string, unknown> | undefined;
    if (payload) {
      if (typeof payload.inputTokens === 'number') m.inputTokens = payload.inputTokens;
      if (typeof payload.outputTokens === 'number') m.outputTokens = payload.outputTokens;
      // Cost never comes from the payload — see setResolvedCost()
    }

    this.metrics.set(agentId, { ...m });
  }

  /** The only way cost enters the engine. Creates the metrics entry if absent. */
  setResolvedCost(agentId: string, costUsd: number, estimated: boolean): void {
    const current = this.metrics.get(agentId);
    if (current && Object.is(current.estimatedCostUsd, costUsd) && current.estimated === estimated) return;
    const m = current ?? this.createMetrics(agentId, Date.now());
    this.metrics.set(agentId, { ...m, estimatedCostUsd: costUsd, estimated });
    this.emitChange();
  }

  private createMetrics(agentId: string, now: number): AgentMetrics {
    return {
      agentId,
      load: 0,
      toolCalls: 0,
      toolFailures: 0,
      promptsSubmitted: 0,
      subagentSpawns: 0,
      activeSubagents: 0,
      activeTasks: 0,
      errorCount: 0,
      sessionStartedAt: now,
      toolBreakdown: {},
      inputTokens: -1,  // -1 = no data yet
      outputTokens: -1, // -1 = no data yet
      estimatedCostUsd: -1, // -1 = no data yet
      estimated: false,
      lastUpdated: now,
    };
  }

  /** Remove all metrics for a terminated agent. */
  remove(agentId: string): void {
    const hadMetrics = this.metrics.delete(agentId);
    const hadLoad = this.loadByAgent.delete(agentId);
    if (hadMetrics || hadLoad) this.emitChange();
  }

  getMetrics(agentId: string): AgentMetrics | null {
    return this.metrics.get(agentId) ?? null;
  }

  getAllMetrics(): AgentMetrics[] {
    return Array.from(this.metrics.values());
  }

  serialize(): MetricsSnapshot {
    return {
      metrics: Array.from(this.metrics.values(), copyMetrics),
      loadByAgent: Object.fromEntries(this.loadByAgent),
    };
  }

  /** Replace all state. Does not fire onChange. */
  restore(data: Partial<MetricsSnapshot> | null | undefined): void {
    this.metrics.clear();
    this.loadByAgent.clear();
    for (const saved of data?.metrics ?? []) {
      const defaults = this.createMetrics(saved.agentId, 0);
      const m: AgentMetrics = { ...defaults, ...saved, toolBreakdown: { ...saved.toolBreakdown } };
      // JSON turns NaN and Infinity into null.
      for (const f of NUMERIC_FIELDS) {
        if (!Number.isFinite(m[f])) m[f] = defaults[f];
      }
      this.metrics.set(m.agentId, m);
      if (!data?.loadByAgent) this.loadByAgent.set(m.agentId, m.load);
    }
    for (const [agentId, load] of Object.entries(data?.loadByAgent ?? {})) {
      this.loadByAgent.set(agentId, Number.isFinite(load) ? load : 0);
    }
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }
}
