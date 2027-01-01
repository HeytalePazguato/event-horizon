/**
 * CostLedger tests — cumulative (not additive) semantics, source precedence,
 * durability across terminate/reload, prune, and db-null mode.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventHorizonDB } from '../persistence.js';
import { CostLedger, type CostEntry } from '../costLedger.js';
import { CostTracker } from '../costTracker.js';

function entry(overrides?: Partial<CostEntry>): CostEntry {
  return {
    agentId: 'a1',
    sessionId: 's1',
    source: 'statusline',
    costUsd: 1,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('CostLedger', () => {
  let db: EventHorizonDB;
  let ledger: CostLedger;

  beforeEach(async () => {
    db = await EventHorizonDB.create();
    ledger = new CostLedger(db);
  });

  afterEach(() => {
    db.close();
  });

  it('records and reads totals per agent and session', () => {
    ledger.record(entry({ costUsd: 0.5 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(0.5);
    expect(ledger.totalForSession('s1')).toBeCloseTo(0.5);
    expect(ledger.allTotals().get('a1')).toBeCloseTo(0.5);
    expect(ledger.totalForAgent('nobody')).toBe(0);
    expect(ledger.totalForSession('nope')).toBe(0);
  });

  it('does not double-count cumulative samples', () => {
    const t = Date.now();
    ledger.record(entry({ costUsd: 1, timestamp: t }));
    ledger.record(entry({ costUsd: 2, timestamp: t + 1 }));
    ledger.record(entry({ costUsd: 3, timestamp: t + 2 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(3);
    expect(ledger.totalForSession('s1')).toBeCloseTo(3);
  });

  it('ignores stale (older) samples and invalid costs', () => {
    const t = Date.now();
    ledger.record(entry({ costUsd: 5, timestamp: t }));
    ledger.record(entry({ costUsd: 1, timestamp: t - 100 }));
    ledger.record(entry({ costUsd: Number.NaN, timestamp: t + 1 }));
    ledger.record(entry({ costUsd: -2, timestamp: t + 2 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(5);
  });

  it('sums across sessions of one agent', () => {
    ledger.record(entry({ sessionId: 's1', costUsd: 2 }));
    ledger.record(entry({ sessionId: 's2', costUsd: 3 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(5);
    expect(ledger.totalForSession('s2')).toBeCloseTo(3);
  });

  it('applies source precedence otel > statusline > transcript-estimated', () => {
    const t = Date.now();
    ledger.record(entry({ source: 'transcript-estimated', costUsd: 9, timestamp: t }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(9);
    ledger.record(entry({ source: 'statusline', costUsd: 4, timestamp: t + 1 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(4);
    ledger.record(entry({ source: 'otel', costUsd: 2, timestamp: t + 2 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(2);
    // A later low-precedence sample never overrides or adds to otel.
    ledger.record(entry({ source: 'transcript-estimated', costUsd: 50, timestamp: t + 3 }));
    expect(ledger.totalForAgent('a1')).toBeCloseTo(2);
    expect(ledger.totalForSession('s1')).toBeCloseTo(2);
  });

  it('keeps cost after the owning agent terminates (no terminate API)', () => {
    ledger.record(entry({ costUsd: 1.25 }));
    expect((ledger as unknown as Record<string, unknown>)['clear']).toBeUndefined();
    expect((ledger as unknown as Record<string, unknown>)['terminate']).toBeUndefined();
    expect(ledger.totalForAgent('a1')).toBeCloseTo(1.25);
  });

  it('cost survives agent eviction', () => {
    // Regression for the #4/#5 collision: auto-eviction calls the resolver's
    // clear() and removes the planet, but the ledger is never told, so the
    // agent's spend stays in its totals and in allTotals().
    ledger.record(entry({ agentId: 'evicted', sessionId: 'sx', source: 'otel', costUsd: 3.21 }));
    ledger.record(entry({ agentId: 'live', sessionId: 'sy', source: 'otel', costUsd: 1 }));
    expect(ledger.totalForAgent('evicted')).toBeCloseTo(3.21);
    expect(ledger.allTotals().get('evicted')).toBeCloseTo(3.21);
    const grand = [...ledger.allTotals().values()].reduce((a, b) => a + b, 0);
    expect(grand).toBeCloseTo(4.21);
  });

  it('survives reload from the serialized DB', async () => {
    ledger.record(entry({ agentId: 'a1', sessionId: 's1', source: 'statusline', costUsd: 1.5, tokens: { input: 10, output: 5 } }));
    ledger.record(entry({ agentId: 'a1', sessionId: 's1', source: 'otel', costUsd: 1.2 }));
    ledger.record(entry({ agentId: 'a2', sessionId: 's9', costUsd: 7 }));

    const reloadedDb = await EventHorizonDB.create(db.save());
    try {
      const reloaded = new CostLedger(reloadedDb);
      expect(reloaded.totalForAgent('a1')).toBeCloseTo(1.2);
      expect(reloaded.totalForAgent('a2')).toBeCloseTo(7);
      expect(reloaded.totalForSession('s1')).toBeCloseTo(1.2);
      expect(reloaded.allTotals().size).toBe(2);
      // Further cumulative samples still replace, not add.
      reloaded.record(entry({ agentId: 'a2', sessionId: 's9', costUsd: 8, timestamp: Date.now() + 10 }));
      expect(reloaded.totalForAgent('a2')).toBeCloseTo(8);
    } finally {
      reloadedDb.close();
    }
  });

  it('prunes old samples and updates totals', () => {
    const now = Date.now();
    ledger.record(entry({ agentId: 'old', sessionId: 'so', costUsd: 3, timestamp: now - 10_000 }));
    ledger.record(entry({ agentId: 'new', sessionId: 'sn', costUsd: 4, timestamp: now }));
    expect(ledger.prune(5_000)).toBe(1);
    expect(ledger.totalForAgent('old')).toBe(0);
    expect(ledger.totalForSession('so')).toBe(0);
    expect(ledger.totalForAgent('new')).toBeCloseTo(4);
    expect(ledger.allTotals().has('old')).toBe(false);
  });

  it('works purely in memory when persistence is disabled (db null)', () => {
    const mem = new CostLedger(null);
    const t = Date.now() - 10_000;
    mem.record(entry({ costUsd: 1, timestamp: t }));
    mem.record(entry({ costUsd: 2, timestamp: t + 1 }));
    mem.record(entry({ source: 'otel', costUsd: 1.5, timestamp: t + 2 }));
    expect(mem.totalForAgent('a1')).toBeCloseTo(1.5);
    expect(mem.prune(5_000)).toBe(2); // statusline + otel rows
    expect(mem.allTotals().size).toBe(0);
  });
});

describe('CostLedger detach and attach', () => {
  it('keeps the rows without writing, and writes them into the next database', async () => {
    const first = await EventHorizonDB.create();
    const second = await EventHorizonDB.create();
    try {
      const tracker = new CostTracker();
      let changes = 0;
      tracker.onChange(() => { changes++; });
      tracker.ledger.attach(first);
      expect(changes).toBe(0); // nothing to load
      tracker.record(entry({ agentId: 'a1', costUsd: 1, timestamp: 100 }));

      tracker.ledger.detach();
      tracker.record(entry({ agentId: 'a2', sessionId: 's2', costUsd: 2, timestamp: 100 }));
      expect(tracker.grandTotal()).toBe(3);
      expect(first.queryCostByAgent('a2')).toEqual([]);

      new CostLedger(second).record(entry({ agentId: 'a1', costUsd: 5, timestamp: 200 }));
      new CostLedger(second).record(entry({ agentId: 'a3', sessionId: 's3', costUsd: 4, timestamp: 50 }));
      tracker.drainPatch();
      changes = 0;
      tracker.ledger.attach(second);
      expect(changes).toBe(1);
      expect(tracker.grandTotal()).toBe(11);
      expect(tracker.ledger.totalForSession('s3')).toBe(4);
      expect(new CostLedger(second).allTotals()).toEqual(tracker.ledger.allTotals());
      // Only what the database added or replaced goes to the other windows.
      expect(tracker.drainPatch()!.ledger!.rows.set.map(([id]) => id).sort())
        .toEqual(['a1|s1|statusline', 'a3|s3|statusline']);
    } finally {
      first.close();
      second.close();
    }
  });

  it('has nothing pending after loading a database on construction', async () => {
    const db = await EventHorizonDB.create();
    try {
      new CostLedger(db).record(entry());
      expect(new CostLedger(db).drainPatch()).toBeNull();
    } finally {
      db.close();
    }
  });

  it('restores and applies 10,000 rows without recomputing totals', () => {
    const source = new CostTracker();
    const rows = Array.from({ length: 10_000 }, (_, i) =>
      [`a${i % 50}|s${i}|otel`, entry({ agentId: `a${i % 50}`, sessionId: `s${i}`, source: 'otel' })] as [string, CostEntry]);
    const recompute = vi.spyOn(CostLedger.prototype as unknown as { recomputeAll(): void }, 'recomputeAll');
    try {
      source.restore({ ledgerRows: rows, agentTotals: [['a0', 200]] });
      const replica = new CostTracker();
      replica.restore(source.serialize());
      source.ledger.applyPatch({
        rows: { remove: [], set: [rows[0]] },
        agentTotals: { remove: [], set: [['a0', 201]] },
        sessionTotals: { remove: [], set: [] },
      });
      expect(source.ledger.totalForAgent('a0')).toBe(201);
      expect(replica.ledger.totalForAgent('a0')).toBe(200);
      expect(recompute).not.toHaveBeenCalled();
    } finally {
      recompute.mockRestore();
    }
  });
});
