/**
 * Serialization tests for the managers with large state: the JSON round trip,
 * change callbacks, and patches that keep a second copy equal to the first.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AgentEvent } from '@event-horizon/core';
import { MessageQueue } from '../messageQueue.js';
import { TraceStore } from '../traceStore.js';
import { TokenAnalyzer } from '../tokenAnalyzer.js';
import { CostTracker, type CostSample } from '../costTracker.js';
import { SpawnRegistry, type SpawnedAgentInfo } from '../spawnRegistry.js';
import { FileActivityTracker, type FileActivityEntry } from '../mcpServer.js';

interface Serializable {
  serialize(): unknown;
  restore(data: never): void;
  onChange(listener: () => void): void;
}

interface Patchable extends Serializable {
  drainPatch(): unknown;
  applyPatch(patch: never): void;
}

const overJson = (data: unknown): never => JSON.parse(JSON.stringify(data)) as never;

function countChanges(target: Serializable): () => number {
  let count = 0;
  target.onChange(() => { count++; });
  return () => count;
}

/** Restores `source` into `target`, over JSON, and checks everything that holds for each class. */
function expectRoundTrip(source: Serializable, target: Serializable): void {
  const data = source.serialize();
  expect(overJson(data)).toEqual(data);
  const changes = countChanges(target);
  target.restore(overJson(data));
  expect(target.serialize()).toEqual(data);
  expect(changes()).toBe(0);

  // A restore replaces everything, and tolerates data without any field.
  target.restore({} as never);
  const empty = target.serialize();
  expect(empty).not.toEqual(data);
  target.restore(undefined as never);
  expect(target.serialize()).toEqual(empty);
  expect(changes()).toBe(0);

  target.restore(data as never);
  scramble(data);
  expect(target.serialize()).toEqual(source.serialize());
}

/** Overwrites every value in the data, to find references that live state still uses. */
function scramble(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(scramble);
    value.length = 0;
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      scramble((value as Record<string, unknown>)[key]);
      delete (value as Record<string, unknown>)[key];
    }
  }
}

/** Sends one patch and checks that both sides are equal and nothing is sent twice. */
function syncByPatch(source: Patchable, replica: Patchable): void {
  const patch = source.drainPatch();
  expect(source.drainPatch()).toBeNull();
  if (patch !== null) {
    expect(overJson(patch)).toEqual(patch);
    replica.applyPatch(patch as never);
    scramble(patch);
  }
  expect(replica.serialize()).toEqual(source.serialize());
  expect(replica.drainPatch()).toBeNull();
}

/** Repeatable pseudo-random numbers in [0, n). */
function randomInts(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
}

function expectPatchesMatchFullCopy(
  make: () => Patchable,
  actions: Array<(target: never, pick: (n: number) => number) => void>,
): void {
  for (let seed = 1; seed <= 20; seed++) {
    const pick = randomInts(seed);
    const source = make();
    const replica = make();
    const replicaChanges = countChanges(replica);
    for (let step = 0; step < 300; step++) {
      actions[pick(actions.length)](source as never, pick);
      if (pick(6) === 0) syncByPatch(source, replica);
    }
    syncByPatch(source, replica);
    expect(replicaChanges()).toBe(0);
  }
}

/** Runs the actions and checks that onChange fires exactly when serialize() gives something new. */
function expectChangesMatchState(
  target: Serializable,
  actions: Array<(target: never, pick: (n: number) => number) => void>,
): void {
  const pick = randomInts(7);
  const first = countChanges(target);
  const second = countChanges(target);
  let fired = 0;
  for (let step = 0; step < 400; step++) {
    const before = JSON.stringify(target.serialize());
    actions[pick(actions.length)](target as never, pick);
    fired += JSON.stringify(target.serialize()) === before ? 0 : 1;
    expect(first()).toBe(fired);
  }
  expect(second()).toBe(fired);
  expect(fired).toBeGreaterThan(0);
}

afterEach(() => { vi.useRealTimers(); });

// ── MessageQueue ────────────────────────────────────────────────────────────

const AGENTS = ['a1', 'a2', 'a3'];

const queueActions: Array<(q: MessageQueue, pick: (n: number) => number) => void> = [
  (q, pick) => { q.send(AGENTS[pick(3)], 'Agent', AGENTS[pick(3)], `text ${pick(1000)}`); },
  (q, pick) => { q.send(AGENTS[pick(3)], 'Agent', '*', 'to all'); },
  (q) => { q.send('event-horizon', 'Event Horizon', 'a1', 'notice'); },
  (q, pick) => { q.getUnread(AGENTS[pick(3)], { limit: pick(3) }); },
  (q, pick) => { q.ensureAlias(AGENTS[pick(3)], '/work/project', 'claude-code', 1_700_000_000_000); },
  (q, pick) => { q.claimHandle(AGENTS[pick(3)], '/work/project', `name${pick(3)}`, () => pick(2) === 0); },
  (q, pick) => { q.restoreAliases([{ agentId: AGENTS[pick(3)], alias: `old-${pick(3)}` }]); },
  (q, pick) => { q.restoreHandles([{ agentId: AGENTS[pick(3)], route: `project::@name${pick(3)}` }]); },
  (q, pick) => { if (pick(10) === 0) q.clear(); },
  (q, pick) => { q.getUnreadCount(AGENTS[pick(3)]); q.summarizeUnread(AGENTS[pick(3)]); },
];

describe('MessageQueue', () => {
  function filledQueue(): MessageQueue {
    const queue = new MessageQueue();
    queue.ensureAlias('a1', '/work/project', 'claude-code', 1_700_000_000_000);
    queue.ensureAlias('a2', '/work/project', 'claude-code', 1_700_000_000_000);
    queue.claimHandle('a1', '/work/project', 'reviewer');
    queue.claimHandle('a2', '/work/project', 'reviewer', () => false);
    queue.send('a3', 'Gamma', 'a1', 'read by a1');
    queue.send('a3', 'Gamma', '*', 'read by a1, not by a2');
    queue.getUnread('a1');
    queue.send('a3', 'Gamma', 'a2', 'unread');
    return queue;
  }

  it('passes the round trip', () => {
    expectRoundTrip(filledQueue(), new MessageQueue());
  });

  it('answers every query as before after a restore', () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 }); // both queues stamp the same time
    const source = filledQueue();
    const copy = new MessageQueue();
    copy.restore(overJson(source.serialize()));
    for (const queue of [source, copy]) {
      expect(queue.getUnreadCount('a1')).toBe(0);
      expect(queue.summarizeUnread('a2')).toEqual({ peer: 2, system: 0, senders: ['Gamma'] });
      expect(queue.hasUnreadFrom('a2', 'a3')).toBe(true);
      expect(queue.getHandle('a2')).toBe('reviewer');
      // The previous holder still knows its route, which mail to it follows.
      expect(queue.getHandleRoute('a1')).toBe('project::@reviewer');
      expect(queue.getRouteOwner('project::@reviewer')).toBe('a2');
      expect(queue.findHandleHolders('reviewer')).toHaveLength(1);
      expect(queue.serializeHandles()).toEqual([{ route: 'project::@reviewer', agentId: 'a2' }]);
      expect(queue.serializeAliases()).toHaveLength(2);
      expect(queue.send('a1', 'Alpha', 'a2', 'next').id).toBe('msg-4');
    }
    expect(copy.getAlias('a2')).toBe(source.getAlias('a2'));
    expect(copy.getUnread('a2')).toEqual(source.getUnread('a2'));
  });

  it('continues the message IDs when the counter is missing', () => {
    const { messages } = filledQueue().serialize();
    const queue = new MessageQueue();
    queue.restore({ messages });
    expect(queue.send('a1', 'Alpha', 'a2', 'next').id).toBe('msg-4');
  });

  it('carries one message in the patch after one send to a full queue', () => {
    const queue = new MessageQueue(1000);
    for (let i = 0; i < 1000; i++) queue.send('a1', 'Alpha', 'a2', `text ${i}`);
    const replica = new MessageQueue(1000);
    replica.restore(overJson(queue.serialize()));
    queue.drainPatch();

    queue.send('a1', 'Alpha', 'a2', 'one more');
    const patch = queue.drainPatch()!;
    expect(patch.messages.added.map((m) => m.message)).toEqual(['one more']);
    expect(patch.messages.dropped).toBe(1);
    expect(patch.read).toEqual([]);
    replica.applyPatch(overJson(patch));
    expect(replica.serialize()).toEqual(queue.serialize());
    expect(replica.serialize().messages).toHaveLength(1000);
  });

  it('carries read marks without the messages', () => {
    const queue = new MessageQueue();
    queue.send('a1', 'Alpha', 'a2', 'direct');
    queue.send('a1', 'Alpha', '*', 'broadcast');
    queue.drainPatch();
    queue.getUnread('a2');
    const patch = queue.drainPatch()!;
    expect(patch.messages).toEqual({ dropped: 0, added: [] });
    expect(patch.read).toEqual(['msg-1']);
    expect(patch.broadcastReads).toEqual([['msg-2', ['a2']]]);
  });

  it('gives the same state by patches as by a full copy', () => {
    expectPatchesMatchFullCopy(() => new MessageQueue(8), queueActions);
  });

  it('fires onChange exactly when something changed', () => {
    expectChangesMatchState(new MessageQueue(8), queueActions);
  });

  it('keeps the identity callback as it was', () => {
    const queue = new MessageQueue();
    const identity = vi.fn();
    queue.setOnIdentityChanged(identity);
    queue.ensureAlias('a1', '/p', 'claude-code', 0);
    queue.claimHandle('a1', '/p', 'x');
    queue.claimHandle('a1', '/p', 'x');
    queue.restoreHandles([{ route: 'p::@y', agentId: 'a2' }]);
    queue.restore(queue.serialize());
    expect(identity).toHaveBeenCalledTimes(3);
  });

  it('sends changes made before a received patch afterwards', () => {
    const queue = new MessageQueue();
    const other = new MessageQueue();
    queue.send('a1', 'Alpha', 'a2', 'own');
    other.send('a1', 'Alpha', 'a2', 'received');
    queue.applyPatch(other.drainPatch()!);
    expect(queue.serialize().messages.map((m) => m.message)).toEqual(['received', 'own']);
    expect(queue.drainPatch()!.messages.added.map((m) => m.message)).toEqual(['own']);
  });

  it('keeps no more bookkeeping than data when nobody drains', () => {
    const queue = new MessageQueue(5);
    queue.drainPatch();
    for (let i = 0; i < 500; i++) {
      queue.send('a1', 'Alpha', i % 2 ? '*' : 'a2', 'text');
      queue.getUnread('a2');
      queue.claimHandle('a1', '/p', `name${i}`);
    }
    const patch = queue.drainPatch()!;
    expect(patch.messages.added).toHaveLength(5);
    expect(patch.read).toEqual([]);
    expect(patch.broadcastReads.length).toBeLessThanOrEqual(5);
    expect(patch.handleOwner).toEqual({ remove: [], set: [['p::@name499', 'a1']] });
    expect(queue.serialize().broadcastReads.length).toBeLessThanOrEqual(5);
  });
});

// ── TraceStore ──────────────────────────────────────────────────────────────

const traceActions: Array<(t: TraceStore, pick: (n: number) => number) => void> = [
  (t, pick) => { t.startSpan('tool_call', `tool${pick(3)}`, 'a1', 'run', { n: pick(5) }); },
  (t, pick) => { t.startSpan('task', `task${pick(3)}`, 'a2', 'run', undefined, 'parent'); },
  (t, pick) => {
    const id = t.findInflight('a1', 'tool_call', `tool${pick(3)}`);
    if (id) t.endSpan(id, { result: 'completed' });
  },
  (t, pick) => {
    const open = t.serialize().openSpans;
    if (open.length > 0) t.endSpan(open[pick(open.length)][0]);
  },
  (t) => { t.endSpan('unknown'); t.getSpans('a1'); t.getAggregate(); },
];

describe('TraceStore', () => {
  function filledStore(): TraceStore {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    const store = new TraceStore();
    const first = store.startSpan('tool_call', 'Read', 'a1', 'run', { nested: { file: 'x' } });
    vi.advanceTimersByTime(40);
    store.endSpan(first, { result: 'completed' });
    store.startSpan('task', 'build', 'a2', 'run', {}, first);
    return store;
  }

  it('passes the round trip', () => {
    expectRoundTrip(filledStore(), new TraceStore());
  });

  it('ends a restored open span and continues the IDs', () => {
    const source = filledStore();
    const copy = new TraceStore();
    copy.restore(overJson(source.serialize()));
    expect(copy.getSpans()).toEqual(source.getSpans());
    expect(copy.getAggregate()).toEqual({ tool_call: 100 });
    expect([copy.size, copy.openCount]).toEqual([1, 1]);
    vi.advanceTimersByTime(500);
    expect(copy.endSpan(copy.findInflight('a2', 'task', 'build')!)?.durationMs).toBe(500);
    expect(copy.startSpan('hook', 'h', 'a1', 'run')).toMatch(/-3$/);
  });

  it('carries the end of a span', () => {
    const store = filledStore();
    store.drainPatch();
    const id = store.findInflight('a2', 'task', 'build')!;
    store.endSpan(id);
    const patch = store.drainPatch()!;
    expect(patch.spans.added.map((s) => s.id)).toEqual([id]);
    expect(patch.openSpans).toEqual({ remove: [id], set: [] });
    expect(patch.inflightKeys).toEqual({ remove: ['a2:task:build'], set: [] });
  });

  it('evicts the same spans on both sides', () => {
    const store = new TraceStore();
    const replica = new TraceStore();
    for (let i = 0; i < 1000; i++) store.endSpan(store.startSpan('hook', `h${i}`, 'a1', 'run'));
    syncByPatch(store, replica);
    for (let i = 0; i < 3; i++) store.endSpan(store.startSpan('hook', `late${i}`, 'a1', 'run'));
    const patch = store.drainPatch()!;
    expect(patch.spans.dropped).toBe(3);
    expect(patch.spans.added).toHaveLength(3);
    replica.applyPatch(patch);
    expect(replica.size).toBe(1000);
    expect(replica.serialize()).toEqual(store.serialize());
  });

  it('gives the same state by patches as by a full copy', () => {
    expectPatchesMatchFullCopy(() => new TraceStore(), traceActions);
  });

  it('fires onChange exactly when something changed', () => {
    expectChangesMatchState(new TraceStore(), traceActions);
  });
});

// ── FileActivityTracker ─────────────────────────────────────────────────────

const activity = (n: number): FileActivityEntry => ({
  filePath: `src/${n}.ts`, agentId: 'a1', agentName: 'Alpha', action: 'edit', timestamp: n,
});

const activityActions: Array<(t: FileActivityTracker, pick: (n: number) => number) => void> = [
  (t, pick) => { t.record(activity(pick(50))); },
  (t, pick) => { t.query([`src/${pick(50)}.ts`]); },
];

describe('FileActivityTracker', () => {
  it('passes the round trip', () => {
    const source = new FileActivityTracker();
    for (let i = 0; i < 5; i++) source.record(activity(i));
    const copy = new FileActivityTracker();
    expectRoundTrip(source, copy);
    expect(copy.query()).toEqual(source.query());
    expect(copy.query(['SRC\\3.ts'])).toEqual([activity(3)]);
  });

  it('carries only new entries once the list is full', () => {
    const tracker = new FileActivityTracker(10);
    for (let i = 0; i < 10; i++) tracker.record(activity(i));
    tracker.drainPatch();
    tracker.record(activity(10));
    expect(tracker.drainPatch()).toEqual({ dropped: 1, added: [activity(10)] });
    for (let i = 0; i < 100; i++) tracker.record(activity(i));
    expect(tracker.drainPatch()).toMatchObject({ dropped: 10, added: { length: 10 } });
  });

  it('gives the same state by patches as by a full copy', () => {
    expectPatchesMatchFullCopy(() => new FileActivityTracker(7), activityActions);
  });

  it('fires onChange exactly when something changed', () => {
    expectChangesMatchState(new FileActivityTracker(), activityActions);
  });
});

// ── TokenAnalyzer ───────────────────────────────────────────────────────────

const agentEvent = (type: string, payload: Record<string, unknown>, agentId = 'a1', timestamp = 1000): AgentEvent =>
  ({ id: 'e', agentId, agentName: agentId, agentType: 'claude-code', type, payload, timestamp }) as AgentEvent;

const tokenActions: Array<(t: TokenAnalyzer, pick: (n: number) => number) => void> = [
  (t, pick) => { t.onEvent(agentEvent('task.progress', { inputTokens: pick(3), outputTokens: pick(3), costUsd: pick(2) }, AGENTS[pick(3)])); },
  (t, pick) => { t.onEvent(agentEvent('task.progress', { inputTokensDelta: pick(3), outputTokensDelta: pick(2), cacheReadTokensDelta: pick(2), cacheCreationTokensDelta: pick(2) })); },
  (t, pick) => { t.onEvent(agentEvent('tool.result', { toolName: 'Read', filePath: `f${pick(3)}`, outputTokens: pick(5) })); },
  (t, pick) => { t.onEvent(agentEvent('file.read', { filePath: pick(2) ? 'f1' : '' }, AGENTS[pick(3)])); },
  (t, pick) => { t.onEvent(agentEvent('task.progress', { compaction: pick(2) === 0 })); },
  (t, pick) => { t.onEvent(agentEvent('task.complete', { taskId: 't', costUsd: pick(4) })); },
  (t) => { t.onEvent(agentEvent('agent.idle', {})); },
  (t, pick) => { t.recordMeasuredCache('a1', { hitRatio: pick(2), missCauses: { tools_changed: pick(2) } }); },
  (t, pick) => { t.setContextWindowSize(100_000 * (1 + pick(2))); },
  (t) => { t.getInsights(); t.getRecommendations(); t.getContextLayers(); },
];

describe('TokenAnalyzer', () => {
  function filledAnalyzer(): TokenAnalyzer {
    const analyzer = new TokenAnalyzer();
    analyzer.setContextWindowSize(1_000_000);
    for (const agentId of AGENTS) {
      analyzer.onEvent(agentEvent('task.progress', { inputTokens: 5000, outputTokens: 20, cacheReadTokensDelta: 10, cacheCreationTokensDelta: 900 }, agentId));
      analyzer.onEvent(agentEvent('tool.result', { toolName: 'Read', filePath: 'C:\\x\\A.ts', outputTokens: 70 }, agentId));
    }
    analyzer.onEvent(agentEvent('task.progress', { compaction: true }, 'a1', 1000));
    analyzer.onEvent(agentEvent('task.progress', { compaction: true }, 'a1', 61_000));
    for (let i = 0; i < 5; i++) analyzer.onEvent(agentEvent('task.complete', { taskId: `t${i}`, costUsd: i === 4 ? 50 : 1 }, 'a2'));
    analyzer.recordMeasuredCache('a3', { hitRatio: 0.9, missCauses: { tools_changed: 2 }, contextUsedPercentage: 40 });
    return analyzer;
  }

  it('passes the round trip', () => {
    const source = filledAnalyzer();
    const copy = new TokenAnalyzer();
    expectRoundTrip(source, copy);
    expect(copy.getInsights()).toEqual(source.getInsights());
    expect(copy.getRecommendations()).toEqual(source.getRecommendations());
    expect(copy.getRecommendations().map((r) => r.kind)).toEqual(
      expect.arrayContaining(['duplicate-read', 'low-cache-hit', 'compaction-pressure', 'cost-anomaly']),
    );
    expect(copy.getContextLayers()).toEqual(source.getContextLayers());
  });

  it('counts on from the restored figures', () => {
    const source = filledAnalyzer();
    const copy = new TokenAnalyzer();
    copy.restore(overJson(source.serialize()));
    // The first cache creation was already seen, so this must not replace the system prompt estimate.
    const next = agentEvent('task.progress', { cacheCreationTokensDelta: 5, inputTokensDelta: 7 });
    source.onEvent(next);
    copy.onEvent(next);
    expect(copy.getContextLayers()).toEqual(source.getContextLayers());
    expect(copy.getContextLayers().a1.systemPrompt).toBe(900);
  });

  it('fires onChange exactly when something changed', () => {
    expectChangesMatchState(new TokenAnalyzer(), tokenActions);
  });

  it('gives the same state by patches as by a full copy', () => {
    expectPatchesMatchFullCopy(() => new TokenAnalyzer(), tokenActions);
  });

  it('carries only what one file read touched', () => {
    const analyzer = filledAnalyzer();
    for (let i = 0; i < 500; i++) analyzer.onEvent(agentEvent('file.read', { filePath: `src/${i}.ts` }));
    analyzer.drainPatch();
    analyzer.onEvent(agentEvent('file.read', { filePath: 'src/7.ts' }, 'a2'));
    const patch = analyzer.drainPatch()!;
    expect(patch.fileReads).toEqual({ remove: [], set: [['src/7.ts', { readers: ['a1', 'a2'], count: 2 }]] });
    expect(patch.taskCosts).toEqual({ dropped: 0, added: [] });
    expect(patch.compactions).toEqual({ remove: [], set: [] });
    expect(analyzer.drainPatch()).toBeNull();
  });
});

// ── CostTracker ─────────────────────────────────────────────────────────────

const sample = (over: Partial<CostSample> = {}): CostSample => ({
  agentId: 'a1', sessionId: 's1', source: 'transcript-estimated', costUsd: 1, timestamp: 100, ...over,
});

const costActions: Array<(t: CostTracker, pick: (n: number) => number) => void> = [
  (t, pick) => { t.record(sample({ agentId: AGENTS[pick(3)], costUsd: pick(3), timestamp: pick(3) })); },
  (t, pick) => { t.record(sample({ source: 'otel', costUsd: pick(3), model: pick(2) ? 'opus' : undefined })); },
  (t) => { t.record(sample({ costUsd: -1 })); },
  (t, pick) => { t.evict(AGENTS[pick(3)]); },
  (t) => { t.grandTotal(); },
];

describe('CostTracker', () => {
  function filledTracker(): CostTracker {
    const tracker = new CostTracker();
    tracker.record(sample({ costUsd: 4, model: 'opus', unpriced: true, tokens: { input: 5 } }));
    tracker.record(sample({ source: 'otel', costUsd: 3 }));
    tracker.record(sample({ sessionId: 's2', costUsd: 2 }));
    tracker.record(sample({ agentId: 'gone', sessionId: undefined, planId: 'p', costUsd: 8 }));
    tracker.evict('gone');
    return tracker;
  }

  it('passes the round trip', () => {
    const source = filledTracker();
    const copy = new CostTracker();
    expectRoundTrip(source, copy);
    expect(copy.grandTotal()).toBe(13);
    expect(copy.ledger.allTotals()).toEqual(source.ledger.allTotals());
    expect(copy.ledger.totalForSession('s1')).toBe(3);
    expect(copy.resolver.resolve('a1')).toEqual(source.resolver.resolve('a1'));
    expect(copy.resolver.resolve('gone')).toBeNull();
  });

  it('reports the same change for the next sample', () => {
    const source = filledTracker();
    const copy = new CostTracker();
    copy.restore(overJson(source.serialize()));
    const next = sample({ source: 'otel', costUsd: 3.5, timestamp: 200 });
    const expected = source.record(next);
    expect(copy.record(next)).toEqual(expected);
    expect(expected?.deltaUsd).toBeCloseTo(0.5);
    // Older than the restored sample, so the ledger must refuse it.
    expect(copy.record(sample({ source: 'otel', costUsd: 9, timestamp: 1 }))?.deltaUsd).toBe(0);
  });

  it('writes restored rows when the database opens later', () => {
    const copy = new CostTracker();
    copy.restore(overJson(filledTracker().serialize()));
    const upsertCostEntry = vi.fn();
    copy.ledger.attach({ upsertCostEntry, queryCostByAgent: () => [], queryCostTotals: () => [], pruneCostLedger: () => 0 } as never);
    expect(upsertCostEntry).toHaveBeenCalledTimes(4);
    expect(copy.grandTotal()).toBe(13);
  });

  it('fires onChange exactly when something changed', () => {
    expectChangesMatchState(new CostTracker(), costActions);
  });

  it('gives the same state by patches as by a full copy', () => {
    expectPatchesMatchFullCopy(() => new CostTracker(), costActions);
  });

  it('carries only the row and totals that one sample moved', () => {
    const tracker = new CostTracker();
    for (let i = 0; i < 100; i++) tracker.record(sample({ agentId: `agent-${i}`, sessionId: `s-${i}` }));
    tracker.drainPatch();
    tracker.record(sample({ agentId: 'agent-7', sessionId: 's-7', costUsd: 2, timestamp: 200 }));
    const patch = tracker.drainPatch()!;
    expect(patch.ledger!.rows.set.map(([id]) => id)).toEqual(['agent-7|s-7|transcript-estimated']);
    expect(patch.ledger!.agentTotals).toEqual({ remove: [], set: [['agent-7', 2]] });
    expect(patch.ledger!.sessionTotals).toEqual({ remove: [], set: [['s-7', 2]] });
    expect(patch.live!.set.map(([id]) => id)).toEqual(['agent-7']);
    // The same sample again changes nothing.
    tracker.record(sample({ agentId: 'agent-7', sessionId: 's-7', costUsd: 2, timestamp: 200 }));
    expect(tracker.drainPatch()).toBeNull();
  });

  it('carries removed rows after a prune, and reports the change', () => {
    const tracker = new CostTracker();
    const replica = new CostTracker();
    tracker.record(sample({ timestamp: 1 }));
    tracker.record(sample({ agentId: 'a2', sessionId: 's2', timestamp: Date.now() }));
    syncByPatch(tracker, replica);
    const changes = countChanges(tracker);
    expect(tracker.ledger.prune(60_000)).toBe(1);
    expect(changes()).toBe(1);
    syncByPatch(tracker, replica);
    expect(replica.grandTotal()).toBe(1);
  });
});

// ── SpawnRegistry ───────────────────────────────────────────────────────────

describe('SpawnRegistry', () => {
  const terminal = (): SpawnedAgentInfo['terminal'] => ({ dispose: vi.fn() }) as unknown as SpawnedAgentInfo['terminal'];
  const worker = (over: Partial<SpawnedAgentInfo> = {}): SpawnedAgentInfo => ({
    type: 'claude-code', terminalName: 'Claude', role: 'implementer', taskId: 't1', spawnedAt: Date.now(), ...over,
  });

  function filledRegistry(): SpawnRegistry {
    const registry = new SpawnRegistry();
    registry.trackAgent('claude-1', worker({ terminal: terminal(), process: { exitCode: null, killed: false } as never, pid: 42 }));
    registry.linkSession('session-1', { taskId: 't1' });
    registry.trackAgent('claude-2', worker({ terminal: terminal(), interactive: true, role: 'reviewer' }));
    return registry;
  }

  it('passes the round trip without terminal and process', () => {
    const source = filledRegistry();
    const copy = new SpawnRegistry();
    expect(JSON.stringify(source.serialize())).not.toMatch(/"terminal"|"process"/);
    expectRoundTrip(source, copy);
    expect(copy.getAgentRoleMap()).toEqual(source.getAgentRoleMap());
    expect(copy.getSpawnIdForSession('session-1')).toBe('claude-1');
    expect(copy.getSpawnedAgent('claude-1')?.pid).toBe(42);
    expect(copy.isProcessAlive('session-1')).toBe(true);
    expect(copy.isSpawnedNonInteractive('claude-1')).toBe(true);
    expect(copy.isSpawnedNonInteractive('claude-2')).toBe(false);
  });

  it('refuses to stop a worker of another window and keeps it', async () => {
    const copy = new SpawnRegistry();
    copy.restore(overJson(filledRegistry().serialize()));
    const changes = countChanges(copy);
    for (const id of ['claude-1', 'session-1']) {
      const result = await copy.stop(id);
      expect(result.stopped).toBe(false);
      expect(result.message).toContain('another VS Code window');
    }
    expect(await copy.stopAll()).toEqual({ stopped: 0, total: 2, ids: ['claude-1', 'claude-2'], stubborn: ['claude-1', 'claude-2'] });
    expect(copy.getSpawnedAgents().size).toBe(2);
    expect(copy.getTerminal('claude-1')).toBeUndefined();
    expect(copy.findTerminalForAgent('claude-1')).toBeUndefined();
    expect(changes()).toBe(0);
    copy.untrackAgent('claude-1');
    expect(copy.getSpawnedAgents().size).toBe(1);
    copy.dispose();
  });

  it('keeps the terminal of its own worker over a restore', async () => {
    const registry = new SpawnRegistry();
    const own = terminal();
    registry.trackAgent('claude-1', worker({ terminal: own }));
    registry.restore(overJson(registry.serialize()));
    expect(registry.getTerminal('claude-1')).toBe(own);
    expect((await registry.stop('claude-1')).stopped).toBe(true);
    expect(own?.dispose).toHaveBeenCalled();
  });

  it('fires onChange exactly when something changed', () => {
    const info = worker({ cwd: '/a' });
    expectChangesMatchState(new SpawnRegistry(), [
      (r: SpawnRegistry, pick: (n: number) => number) => { r.trackAgent(`claude-${pick(4)}`, info); },
      (r: SpawnRegistry, pick: (n: number) => number) => { r.untrackAgent(`claude-${pick(4)}`); },
      (r: SpawnRegistry, pick: (n: number) => number) => { r.linkSession(`session-${pick(4)}`, pick(2) ? { taskId: 't1' } : { type: 'claude-code', cwd: '/a' }); },
      (r: SpawnRegistry) => { r.getSpawnedAgents(); r.getAgentRoleMap(); r.isProcessAlive('claude-1'); },
    ]);
  });
});
