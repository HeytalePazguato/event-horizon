import { describe, it, expect, vi, afterEach } from 'vitest';
import { LockManager } from '../lockManager.js';
import { HeartbeatManager } from '../heartbeatManager.js';
import { WorktreeManager } from '../worktreeManager.js';
import { SessionStore } from '../sessionStore.js';
import { BudgetManager } from '../budgetManager.js';
import { AgentProfiler, type TaskRecord } from '../agentProfiler.js';
import { ModelTierManager } from '../modelTierManager.js';

const viaJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Fill `target` from `source` through JSON and check that restore stays silent. */
function transfer<D>(
  source: { serialize(): D },
  target: { restore(data: D): void; onChange(listener: () => void): void },
): void {
  const listener = vi.fn();
  target.onChange(listener);
  target.restore(viaJson(source.serialize()));
  expect(listener).not.toHaveBeenCalled();
}

function listen(manager: { onChange(listener: () => void): void }): () => number {
  const first = vi.fn();
  const second = vi.fn();
  manager.onChange(first);
  manager.onChange(second);
  return () => {
    expect(second.mock.calls.length).toBe(first.mock.calls.length);
    const count = first.mock.calls.length;
    first.mockClear();
    second.mockClear();
    return count;
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('LockManager serialization', () => {
  function filled(): LockManager {
    const m = new LockManager(1000);
    m.setEnabled(true);
    m.acquire('C:\\Repo\\a.ts', 'a1', 'One', 'editing');
    m.acquire('/repo/b.ts', 'a2', 'Two');
    return m;
  }

  const getters = (m: LockManager) => ({
    enabled: m.isEnabled(),
    locks: m.getActiveLocks(),
    query: m.query('c:/repo/a.ts', 'other'),
  });

  it('round-trips, keeping the absolute expiry time', () => {
    vi.useFakeTimers({ now: 10_000 });
    const source = filled();
    // A longer TTL in the new instance must not extend restored locks.
    const target = new LockManager(60_000);
    transfer(source, target);
    expect(getters(target)).toEqual(getters(source));
    expect(source.serialize().locks[0].expiresAt).toBe(11_000);

    vi.setSystemTime(11_001);
    expect(target.getActiveLocks()).toEqual([]);
  });

  it('accepts older data and leaves out waiters', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const source = filled();
    const waiting = source.waitForUnlock('/repo/b.ts', 'a1', 'One', 500);
    expect(JSON.stringify(source.serialize())).not.toContain('waitResolvers');
    vi.advanceTimersByTime(500);
    await expect(waiting).resolves.toMatchObject({ allowed: false });

    const target = new LockManager(1000);
    target.restore({ enabled: true, locks: [{ path: '/x', agentId: 'a', agentName: 'A', acquiredAt: 9500, expiresAt: undefined as unknown as number }] });
    expect(target.getActiveLocks()).toHaveLength(1);
    target.restore({});
    expect(target.isEnabled()).toBe(false);
  });

  it('fires onChange only for real changes, including expiry in getters', () => {
    vi.useFakeTimers({ now: 10_000 });
    const m = filled();
    const calls = listen(m);

    m.setEnabled(true);
    m.acquire('/repo/b.ts', 'a2', 'Two');
    m.acquire('/repo/b.ts', 'a1', 'One');
    m.release('/repo/b.ts', 'a1');
    m.releaseAll('nobody');
    m.getActiveLocks();
    expect(calls()).toBe(0);

    m.release('/repo/b.ts', 'a2');
    m.releaseAll('a1');
    m.acquire('/repo/c.ts', 'a1', 'One');
    expect(calls()).toBe(3);

    vi.setSystemTime(20_000);
    m.getActiveLocks();
    expect(calls()).toBe(1);
    m.setEnabled(false);
    expect(calls()).toBe(1);
  });
});

describe('HeartbeatManager serialization', () => {
  it('round-trips and reports only real changes', () => {
    vi.useFakeTimers({ now: 10_000 });
    const source = new HeartbeatManager(1000);
    const calls = listen(source);
    source.beat('a1');
    source.beat('a1');
    expect(calls()).toBe(1);
    vi.setSystemTime(13_000);
    source.beat('a2');

    const target = new HeartbeatManager();
    transfer(source, target);
    expect(target.getAll()).toEqual(source.getAll());
    expect(target.getStatus('a1')).toBe('stale');
    expect(target.getIntervalMs()).toBe(1000);

    calls();
    source.remove('unknown');
    expect(calls()).toBe(0);
    source.remove('a1');
    expect(calls()).toBe(1);
  });
});

describe('WorktreeManager serialization', () => {
  it('round-trips and reports create and remove', async () => {
    const source = new WorktreeManager();
    vi.spyOn(source as unknown as { execGit(): Promise<string> }, 'execGit').mockResolvedValue('');
    const calls = listen(source);
    await source.create('a1', 't1', '/repo');
    await source.create('a2', 't2', '/repo');
    expect(calls()).toBe(2);

    const target = new WorktreeManager();
    transfer(source, target);
    expect(target.list()).toEqual(source.list());
    expect(target.getForTask('a2', 't2')).toEqual(source.getForTask('a2', 't2'));
    target.serialize()[0].branch = 'changed';
    expect(target.list()).toEqual(source.list());

    await source.remove('a1', 'unknown', '/repo');
    expect(calls()).toBe(0);
    await source.remove('a1', 't1', '/repo');
    expect(calls()).toBe(1);
  });
});

describe('SessionStore serialization', () => {
  it('round-trips and reports only real changes', () => {
    const source = new SessionStore();
    const calls = listen(source);
    source.save('a1', 't1', 's1');
    source.save('a1', 't1', 's1');
    source.save('a2', 't2', 's2');
    expect(calls()).toBe(2);

    const target = new SessionStore();
    transfer(source, target);
    expect(target.get('a1', 't1')).toBe('s1');
    expect(target.serialize()).toEqual({ 'a1:t1': 's1', 'a2:t2': 's2' });

    source.clear('a1', 'unknown');
    source.clearAgent('nobody');
    expect(calls()).toBe(0);
    source.clear('a1', 't1');
    source.clearAgent('a2');
    expect(calls()).toBe(2);
  });
});

describe('BudgetManager serialization', () => {
  const getters = (m: BudgetManager) => ({
    limit: m.getLimit('p'),
    remaining: m.getRemaining('p'),
    breakdown: m.getBreakdown('p'),
    exceeded: m.isExceeded('p'),
    warning: m.isWarning('p'),
    halt: m.shouldHalt('p'),
    threshold: m.getWarningThreshold(),
    mode: m.getEnforcementMode(),
  });

  it('round-trips every field', () => {
    const source = new BudgetManager();
    source.setLimit('p', 10);
    source.setWarningThreshold(0.5);
    source.setEnforcementMode('hard');
    source.recordCost('p', 'a1', 4, 100);
    source.recordCost('p', 'a2', 2, 50);
    const target = new BudgetManager();
    transfer(source, target);
    expect(getters(target)).toEqual(getters(source));
  });

  it('keeps the spending of entries beyond the serialized limit', () => {
    const source = new BudgetManager();
    source.setLimit('p', 10_000);
    for (let i = 0; i < 1500; i++) source.recordCost('p', i < 700 ? 'a1' : 'a2', 1, 2);
    expect(source.serialize().entries).toHaveLength(1000);

    const target = new BudgetManager();
    transfer(source, target);
    const again = new BudgetManager();
    target.recordCost('p', 'a1', 1, 2);
    transfer(target, again);
    source.recordCost('p', 'a1', 1, 2);
    expect(getters(again)).toEqual(getters(source));
    expect(again.getRemaining('p').spent).toBe(1501);
  });

  it('accepts older data, non-finite values and reports only real changes', () => {
    const m = new BudgetManager();
    m.setWarningThreshold(0.6);
    m.restore({ limits: { p: 5 }, entries: [] });
    expect(m.getWarningThreshold()).toBe(0.6);
    m.restore(viaJson({ limits: { p: Infinity }, entries: [] }));
    expect(m.getLimit('p')).toBeUndefined();

    const calls = listen(m);
    m.setLimit('p', 5);
    m.setLimit('p', 5);
    m.setWarningThreshold(0.6);
    m.setEnforcementMode('warn');
    expect(calls()).toBe(1);
  });
});

describe('AgentProfiler serialization', () => {
  const record = (over: Partial<TaskRecord>): TaskRecord => ({
    taskId: 't', planId: 'p', agentId: 'a', agentType: 'claude-code', agentName: 'A', role: 'implementer',
    claimedAt: 1, completedAt: 100, status: 'done', durationMs: 99, inputTokens: 1, outputTokens: 2,
    estimatedCostUsd: 0.5, toolCalls: 3, errorCount: 0, ...over,
  });

  const getters = (m: AgentProfiler) => ({
    all: m.getAllProfiles(),
    one: m.getProfile('claude-code'),
    recommended: m.recommendForRole('implementer'),
  });

  it('round-trips records and profiles', () => {
    const source = new AgentProfiler(3);
    const calls = listen(source);
    source.recordTask(record({ agentType: 'opencode' }));
    source.recordTask(record({ taskId: '2', status: 'failed', role: null }));
    source.recordTask(record({ taskId: '3', completedAt: 300 }));
    // Evicts the only opencode record.
    source.recordTask(record({ taskId: '4', completedAt: 200 }));
    expect(calls()).toBe(4);

    const target = new AgentProfiler(3);
    transfer(source, target);
    expect(getters(target)).toEqual(getters(source));
    expect(target.getProfile('opencode')).toBeNull();
    expect(target.getProfile('claude-code')?.lastUpdated).toBe(300);
    target.serialize()[0].taskId = 'changed';
    expect(target.serialize()).toEqual(source.serialize());
  });

  it('repairs missing and non-finite numbers', () => {
    const source = new AgentProfiler();
    source.recordTask(record({ durationMs: NaN }));
    const target = new AgentProfiler();
    transfer(source, target);
    expect(target.getProfile('claude-code')?.avgDurationMs).toBe(0);
    target.restore(undefined);
    expect(target.getAllProfiles()).toEqual([]);
  });
});

describe('ModelTierManager serialization', () => {
  const getters = (m: ModelTierManager) => ({
    stats: m.getStats(),
    disabled: m.getDisabledModels(),
    recommended: m.getRecommendedModel('high', 'implementer'),
    next: m.getNextTier('sonnet'),
  });

  it('round-trips stats and configuration', () => {
    const source = new ModelTierManager({ successThreshold: 0.6 });
    source.setTiers(['sonnet', 'opus']);
    for (let i = 0; i < 6; i++) source.recordAttempt('sonnet', 'implementer', 'high', false, 0.1);
    source.recordAttempt('local:7b', 'custom:role', 'low', true, 0);
    const target = new ModelTierManager();
    transfer(source, target);
    expect(getters(target)).toEqual(getters(source));
    expect(target.serialize()).toEqual(source.serialize());
  });

  it('does not share entries, accepts older data and reports only real changes', () => {
    const m = new ModelTierManager();
    const calls = listen(m);
    m.setTiers(['haiku', 'sonnet', 'opus']);
    expect(calls()).toBe(0);
    m.recordAttempt('haiku', 'r', 'low', true, 1);
    m.setTiers(['opus']);
    expect(calls()).toBe(2);

    m.serialize().stats[0].entry.attempts = 99;
    expect(m.getStats().haiku.r.attempts).toBe(1);

    m.restore({ stats: [] });
    expect(m.getStats()).toEqual({});
    expect(m.serialize().tiers).toEqual(['opus']);
  });
});
