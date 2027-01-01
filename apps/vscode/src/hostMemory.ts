/**
 * What the host remembers besides the state of the managers, so that the next
 * host neither repeats nor forgets it: agents that have ended, notices that
 * were sent, reports that were processed, how far transcripts were read.
 */
import { TrackedMap, copyJson, type MapPatch } from './changeLog';

/** Begins the ID of every event that came from a hook report. */
export const REPORT_EVENT_PREFIX = 'report-';

interface Tables {
  /** IDs of ended agents. */
  terminated: true;
  /** Event IDs of processed hook reports. */
  reports: true;
  /** Copilot session of a subagent → its parent. */
  subagentParents: string;
  /** Agent and task that got role instructions. */
  roleNotices: true;
  /** Agent → the active plans it was last told about. */
  planNotices: string;
  /** Plans whose checkboxes are not in their file yet. */
  unwrittenPlans: true;
  /** Agent → the part of its transcript that has been processed. */
  transcripts: { path: string; bytes: number };
  facts: string;
}

/** The oldest entries leave first. */
const LIMITS: Record<keyof Tables, number> = {
  terminated: 1000,
  reports: 5000,
  subagentParents: 1000,
  roleNotices: 2000,
  planNotices: 1000,
  unwrittenPlans: 1000,
  transcripts: 1000,
  facts: 10,
};
const NAMES = Object.keys(LIMITS) as Array<keyof Tables>;

export type HostMemoryState = { [K in keyof Tables]: Array<[string, Tables[K]]> };
export type HostMemoryPatch = Partial<{ [K in keyof Tables]: MapPatch<Tables[K]> }>;

/** A limited map that reports its changes. */
export class MemoryTable<V> {
  readonly map = new TrackedMap<V>();

  constructor(private readonly limit: number, private readonly changed: () => void) {}

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): V | undefined {
    return this.map.get(key);
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  set(key: string, value: V): void {
    this.map.set(key, value);
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value!);
    if (this.map.hasChanges()) this.changed();
  }

  delete(key: string): void {
    if (this.map.delete(key)) this.changed();
  }
}

export class HostMemory {
  private readonly listeners: Array<() => void> = [];
  readonly terminated = this.table('terminated');
  readonly reports = this.table('reports');
  readonly subagentParents = this.table('subagentParents');
  readonly roleNotices = this.table('roleNotices');
  readonly planNotices = this.table('planNotices');
  readonly unwrittenPlans = this.table('unwrittenPlans');
  readonly transcripts = this.table('transcripts');
  readonly facts = this.table('facts');

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Remembers the event if it came from a hook report, which may arrive again. */
  noteReport(eventId: string): void {
    if (eventId.startsWith(REPORT_EVENT_PREFIX)) this.reports.set(eventId, true);
  }

  serialize(): HostMemoryState {
    return copyJson(Object.fromEntries(NAMES.map((name) => [name, [...this[name].map]]))) as HostMemoryState;
  }

  /** Replace everything. Does not fire onChange. */
  restore(data: Partial<HostMemoryState> | null | undefined): void {
    for (const name of NAMES) this.mapOf(name).load(copyJson(data?.[name] ?? []));
  }

  drainPatch(): HostMemoryPatch | null {
    const changed = NAMES.filter((name) => this[name].map.hasChanges());
    if (changed.length === 0) return null;
    return copyJson(Object.fromEntries(changed.map((name) => [name, this.mapOf(name).drain()]))) as HostMemoryPatch;
  }

  applyPatch(patch: HostMemoryPatch): void {
    for (const name of NAMES) {
      const part = patch[name];
      if (part) this.mapOf(name).applyPatch(copyJson(part));
    }
  }

  private table<K extends keyof Tables>(name: K): MemoryTable<Tables[K]> {
    return new MemoryTable(LIMITS[name], () => { for (const fn of this.listeners) fn(); });
  }

  private mapOf(name: keyof Tables): TrackedMap<unknown> {
    return this[name].map as TrackedMap<unknown>;
  }
}
