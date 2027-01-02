/**
 * Session Store — persists agent session IDs for task resumption.
 * Keyed by `${agentId}:${taskId}`, stores session IDs that can be
 * used to resume agent sessions (e.g. `claude --resume <sessionId>`).
 * Persisted to VS Code globalState externally by extension.ts.
 */

export class SessionStore {
  private sessions = new Map<string, string>();
  private listeners: Array<() => void> = [];

  private key(agentId: string, taskId: string): string {
    return `${agentId}:${taskId}`;
  }

  save(agentId: string, taskId: string, sessionId: string): void {
    const key = this.key(agentId, taskId);
    if (this.sessions.get(key) === sessionId) return;
    this.sessions.set(key, sessionId);
    this.emitChange();
  }

  get(agentId: string, taskId: string): string | null {
    return this.sessions.get(this.key(agentId, taskId)) ?? null;
  }

  clear(agentId: string, taskId: string): void {
    if (this.sessions.delete(this.key(agentId, taskId))) this.emitChange();
  }

  clearAgent(agentId: string): void {
    const count = this.sessions.size;
    for (const k of [...this.sessions.keys()]) {
      if (k.startsWith(agentId + ':')) {
        this.sessions.delete(k);
      }
    }
    if (this.sessions.size !== count) this.emitChange();
  }

  serialize(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [k, v] of this.sessions) {
      result[k] = v;
    }
    return result;
  }

  /** Replace all state. Does not fire onChange. */
  restore(data: Record<string, string> | null | undefined): void {
    this.sessions.clear();
    for (const [k, v] of Object.entries(data ?? {})) {
      this.sessions.set(k, v);
    }
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }
}
