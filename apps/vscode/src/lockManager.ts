/**
 * Distributed file lock manager for AI agents.
 * When enabled, agents must acquire a lock before accessing a file.
 * Locks auto-expire after a TTL and can be released manually or on agent termination.
 */

export interface FileLock {
  agentId: string;
  agentName: string;
  reason?: string;
  acquiredAt: number;
}

export interface LockResult {
  allowed: boolean;
  owner?: string;
  ownerAgent?: string;
  reason?: string;
}

/** Expiry is absolute, so a lock restored in another process ends at the same moment. */
type StoredLock = FileLock & { expiresAt: number };

export interface LockManagerState {
  enabled: boolean;
  locks: Array<{ path: string } & StoredLock>;
}

export class LockManager {
  private locks = new Map<string, StoredLock>();
  private listeners: Array<() => void> = [];
  private enabled = false;
  private ownershipRule: ((normPath: string, filePath: string) => string | null) | null = null;
  private readonly ttlMs: number;
  private waitResolvers = new Map<string, Array<() => void>>();

  constructor(ttlMs = 30_000) {
    this.ttlMs = ttlMs;
  }

  setEnabled(enabled: boolean): void {
    const changed = enabled !== this.enabled || (!enabled && this.locks.size > 0);
    this.enabled = enabled;
    if (!enabled) this.locks.clear();
    if (changed) this.emitChange();
  }

  /** Set a rule mapping a path, given normalized and as the agent reported it, to its sole permitted owner agentId (or null). */
  setOwnershipRule(rule: ((normPath: string, filePath: string) => string | null) | null): void {
    this.ownershipRule = rule;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Acquire a lock for writes. Returns allowed:false if another agent holds it. */
  acquire(filePath: string, agentId: string, agentName: string, reason?: string): LockResult {
    if (!this.enabled) return { allowed: true };
    this.pruneExpired();
    const norm = this.normalize(filePath);
    const ruleOwner = this.ownershipRule ? this.ownershipRule(norm, filePath) : null;
    if (ruleOwner && ruleOwner !== agentId) {
      return {
        allowed: false,
        owner: 'orchestrator',
        ownerAgent: ruleOwner,
        reason: 'Plan files can only be edited by the plan orchestrator',
      };
    }
    const existing = this.locks.get(norm);

    if (existing && existing.agentId !== agentId) {
      return { allowed: false, owner: existing.agentName, ownerAgent: existing.agentId, reason: existing.reason };
    }

    const acquiredAt = Date.now();
    this.locks.set(norm, { agentId, agentName, reason, acquiredAt, expiresAt: acquiredAt + this.ttlMs });
    const changed = !existing || existing.acquiredAt !== acquiredAt
      || existing.agentName !== agentName || existing.reason !== reason;
    if (changed) this.emitChange();
    return { allowed: true };
  }

  /** Check if locked by someone else, without acquiring (for reads). */
  query(filePath: string, agentId: string): LockResult {
    if (!this.enabled) return { allowed: true };
    this.pruneExpired();
    const norm = this.normalize(filePath);
    const existing = this.locks.get(norm);

    if (existing && existing.agentId !== agentId) {
      return { allowed: false, owner: existing.agentName, ownerAgent: existing.agentId, reason: existing.reason };
    }
    return { allowed: true };
  }

  /** Release a specific lock held by the given agent. */
  release(filePath: string, agentId: string): void {
    const norm = this.normalize(filePath);
    const existing = this.locks.get(norm);
    if (existing && existing.agentId === agentId) {
      this.locks.delete(norm);
      this.notifyWaiters(norm);
      this.emitChange();
    }
  }

  /** Release all locks held by a specific agent (on termination). */
  releaseAll(agentId: string): void {
    const released: string[] = [];
    for (const [path, lock] of this.locks) {
      if (lock.agentId === agentId) {
        this.locks.delete(path);
        released.push(path);
      }
    }
    for (const path of released) this.notifyWaiters(path);
    if (released.length > 0) this.emitChange();
  }

  /** Wait until a file's lock is released, then acquire it. */
  async waitForUnlock(filePath: string, agentId: string, agentName: string, timeoutMs = 30_000): Promise<LockResult> {
    const norm = this.normalize(filePath);

    // Check if already available
    const immediate = this.acquire(filePath, agentId, agentName);
    if (immediate.allowed) return immediate;

    // Wait for release notification or timeout
    return new Promise<LockResult>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.removeWaiter(norm, onRelease);
        const existing = this.locks.get(norm);
        resolve({
          allowed: false,
          owner: existing?.agentName,
          ownerAgent: existing?.agentId,
          reason: 'Timeout waiting for lock',
        });
      }, timeoutMs);

      const onRelease = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.acquire(filePath, agentId, agentName));
      };

      if (!this.waitResolvers.has(norm)) this.waitResolvers.set(norm, []);
      this.waitResolvers.get(norm)!.push(onRelease);
    });
  }

  /** Get all active locks (for UI display). */
  getActiveLocks(): Array<{ path: string } & FileLock> {
    this.pruneExpired();
    return [...this.locks.entries()].map(([p, { agentId, agentName, reason, acquiredAt }]) => (
      { path: p, agentId, agentName, reason, acquiredAt }
    ));
  }

  /** Waiters are pending requests of this process and are not included. */
  serialize(): LockManagerState {
    return {
      enabled: this.enabled,
      locks: Array.from(this.locks, ([path, lock]) => ({ path, ...lock })),
    };
  }

  /** Replace all state. Does not fire onChange. */
  restore(data: Partial<LockManagerState> | null | undefined): void {
    this.enabled = data?.enabled ?? false;
    this.locks.clear();
    for (const { path, ...lock } of data?.locks ?? []) {
      this.locks.set(path, { ...lock, expiresAt: lock.expiresAt ?? lock.acquiredAt + this.ttlMs });
    }
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }

  /** Public path normalization (same as used for lock keys). */
  normalizePath(p: string): string {
    return this.normalize(p);
  }

  private normalize(filePath: string): string {
    return filePath.split('\\').join('/').toLowerCase();
  }

  private pruneExpired(): void {
    const now = Date.now();
    const expired: string[] = [];
    for (const [path, lock] of this.locks) {
      if (now > lock.expiresAt) expired.push(path);
    }
    for (const path of expired) {
      this.locks.delete(path);
      this.notifyWaiters(path);
    }
    if (expired.length > 0) this.emitChange();
  }

  private notifyWaiters(normalizedPath: string): void {
    const waiters = this.waitResolvers.get(normalizedPath);
    if (waiters && waiters.length > 0) {
      // Notify first waiter only (FIFO queue)
      const first = waiters.shift()!;
      if (waiters.length === 0) this.waitResolvers.delete(normalizedPath);
      first();
    }
  }

  private removeWaiter(normalizedPath: string, fn: () => void): void {
    const waiters = this.waitResolvers.get(normalizedPath);
    if (waiters) {
      const idx = waiters.indexOf(fn);
      if (idx >= 0) waiters.splice(idx, 1);
      if (waiters.length === 0) this.waitResolvers.delete(normalizedPath);
    }
  }
}
