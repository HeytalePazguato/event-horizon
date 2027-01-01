/**
 * Trace Store — structured spans for observability.
 * Circular buffer of last 1000 spans with start/end pairing.
 * @event-horizon/vscode
 */

import { copyJson, FifoLog, TrackedMap, type LogPatch, type MapPatch } from './changeLog.js';

export type SpanType = 'llm_call' | 'tool_call' | 'task' | 'agent_session' | 'hook';

export interface TraceSpan {
  id: string;
  runId: string;       // session_id for correlation
  spanType: SpanType;
  name: string;        // tool name, task title, etc.
  agentId: string;
  parentSpanId?: string; // for nesting (subagent tracking)
  startMs: number;
  endMs: number;
  durationMs: number;
  metadata: Record<string, unknown>; // tokens, error, tool name, etc.
}

interface OpenSpan {
  id: string;
  runId: string;
  spanType: SpanType;
  name: string;
  agentId: string;
  parentSpanId?: string;
  startMs: number;
  metadata: Record<string, unknown>;
}

const MAX_SPANS = 1000;

export interface TraceStoreState {
  spans: TraceSpan[];
  openSpans: Array<[string, OpenSpan]>;
  inflightKeys: Array<[string, string]>;
  spanCounter: number;
}

export interface TraceStorePatch {
  spans: LogPatch<TraceSpan>;
  openSpans: MapPatch<OpenSpan>;
  inflightKeys: MapPatch<string>;
  spanCounter: number;
}

export class TraceStore {
  private spans = new FifoLog<TraceSpan>(MAX_SPANS);
  private openSpans = new TrackedMap<OpenSpan>();
  /** In-flight span lookup by composite key: agentId:spanType:name */
  private inflightKeys = new TrackedMap<string>(); // composite key -> span id
  private spanCounter = 0;
  private changeListeners: Array<() => void> = [];

  /** Register a callback fired after every change to the spans. */
  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChange(): void {
    for (const fn of this.changeListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  /** All spans, finished and open, as JSON-safe data. */
  serialize(): TraceStoreState {
    return copyJson({
      spans: [...this.spans.items],
      openSpans: [...this.openSpans],
      inflightKeys: [...this.inflightKeys],
      spanCounter: this.spanCounter,
    });
  }

  /** Replace all spans. Does not fire onChange and leaves nothing for drainPatch. */
  restore(data: Partial<TraceStoreState> | null | undefined): void {
    const state = copyJson(data ?? {});
    this.spans.load(state.spans ?? []);
    this.openSpans.load(state.openSpans ?? []);
    this.inflightKeys.load(state.inflightKeys ?? []);
    this.spanCounter = state.spanCounter ?? 0;
  }

  /** What changed since the last call or restore, or null. */
  drainPatch(): TraceStorePatch | null {
    if (![this.spans, this.openSpans, this.inflightKeys].some((t) => t.hasChanges())) return null;
    return copyJson({
      spans: this.spans.drain(),
      openSpans: this.openSpans.drain(),
      inflightKeys: this.inflightKeys.drain(),
      spanCounter: this.spanCounter,
    });
  }

  /** Apply a patch from another window. Does not fire onChange and is not drained again. */
  applyPatch(data: TraceStorePatch): void {
    const patch = copyJson(data);
    this.spans.applyPatch(patch.spans);
    this.openSpans.applyPatch(patch.openSpans);
    this.inflightKeys.applyPatch(patch.inflightKeys);
    this.spanCounter = patch.spanCounter;
  }

  /** Start a new span. Returns the span ID for later closing. */
  startSpan(
    type: SpanType,
    name: string,
    agentId: string,
    runId: string,
    metadata?: Record<string, unknown>,
    parentSpanId?: string,
  ): string {
    const id = `span-${Date.now()}-${++this.spanCounter}`;
    const open: OpenSpan = {
      id,
      runId,
      spanType: type,
      name,
      agentId,
      parentSpanId,
      startMs: Date.now(),
      metadata: { ...metadata },
    };
    this.openSpans.set(id, open);

    // Register in-flight key for matching start/end pairs
    const key = `${agentId}:${type}:${name}`;
    this.inflightKeys.set(key, id);

    this.notifyChange();
    return id;
  }

  /** End an open span by its span ID. Merges additional metadata. */
  endSpan(spanId: string, metadata?: Record<string, unknown>): TraceSpan | null {
    const open = this.openSpans.get(spanId);
    if (!open) return null;

    this.openSpans.delete(spanId);

    // Remove in-flight key
    const key = `${open.agentId}:${open.spanType}:${open.name}`;
    if (this.inflightKeys.get(key) === spanId) {
      this.inflightKeys.delete(key);
    }

    const endMs = Date.now();
    const span: TraceSpan = {
      id: open.id,
      runId: open.runId,
      spanType: open.spanType,
      name: open.name,
      agentId: open.agentId,
      parentSpanId: open.parentSpanId,
      startMs: open.startMs,
      endMs,
      durationMs: endMs - open.startMs,
      metadata: { ...open.metadata, ...metadata },
    };

    this.spans.push(span);
    this.notifyChange();
    return span;
  }

  /** Find in-flight span by composite key. Returns span ID or null. */
  findInflight(agentId: string, spanType: SpanType, name: string): string | null {
    const key = `${agentId}:${spanType}:${name}`;
    return this.inflightKeys.get(key) ?? null;
  }

  /** Query completed spans with optional filters. */
  getSpans(agentId?: string, spanType?: SpanType, limit = 50): TraceSpan[] {
    let results = this.spans.items;
    if (agentId) {
      results = results.filter((s) => s.agentId === agentId);
    }
    if (spanType) {
      results = results.filter((s) => s.spanType === spanType);
    }
    return results.slice(-limit);
  }

  /** All finished spans, oldest first. */
  finished(): readonly TraceSpan[] {
    return this.spans.items;
  }

  /** Spans that have not ended yet. */
  open(): Array<Pick<TraceSpan, 'agentId' | 'spanType' | 'metadata'>> {
    return [...this.openSpans].map(([, span]) => span);
  }

  /** Aggregate: % time in each span type for an agent (or all), or in the given spans. */
  getAggregate(agentId?: string, spans: readonly TraceSpan[] = this.spans.items): Record<string, number> {
    let filtered = spans;
    if (agentId) {
      filtered = filtered.filter((s) => s.agentId === agentId);
    }

    const totalDuration = filtered.reduce((sum, s) => sum + s.durationMs, 0);
    if (totalDuration === 0) return {};

    const byType: Record<string, number> = {};
    for (const s of filtered) {
      byType[s.spanType] = (byType[s.spanType] ?? 0) + s.durationMs;
    }

    // Convert to percentages
    const result: Record<string, number> = {};
    for (const [type, duration] of Object.entries(byType)) {
      result[type] = Math.round((duration / totalDuration) * 10000) / 100; // e.g. 45.23
    }
    return result;
  }

  /** Get total span count (for stats). */
  get size(): number {
    return this.spans.items.length;
  }

  /** Get count of open (in-flight) spans. */
  get openCount(): number {
    return this.openSpans.size;
  }
}
