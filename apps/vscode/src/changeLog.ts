/**
 * Containers that remember what changed since the last drain, so a manager can
 * send another window a patch instead of all of its state.
 */

/** A copy that shares nothing with the original and survives JSON. */
export function copyJson<T>(data: T): T {
  return JSON.parse(JSON.stringify(data)) as T;
}

/** What changed in a FifoLog: how many items left at the front, and the new ones at the end. */
export interface LogPatch<T> {
  dropped: number;
  added: T[];
}

/**
 * Append-only list with a size limit that knows what changed since the last
 * drain. Two counters are enough for that, so it costs nothing when nobody
 * drains.
 */
export class FifoLog<T> {
  private list: T[] = [];
  /** Items at the end of the list that no patch has carried yet. */
  private undrained = 0;
  /** Items that left the list after a patch or a restore carried them. */
  private dropped = 0;

  constructor(private readonly maxItems: number) {}

  get items(): readonly T[] {
    return this.list;
  }

  /** Returns the items evicted to stay within the limit. */
  push(item: T): T[] {
    this.list.push(item);
    this.undrained++;
    return this.list.length > this.maxItems ? this.drop(this.list.length - this.maxItems) : [];
  }

  clear(): void {
    this.drop(this.list.length);
  }

  load(items: T[]): void {
    this.list = items;
    this.undrained = 0;
    this.dropped = 0;
  }

  hasChanges(): boolean {
    return this.undrained > 0 || this.dropped > 0;
  }

  drain(): LogPatch<T> {
    const patch = { dropped: this.dropped, added: this.list.slice(this.list.length - this.undrained) };
    this.undrained = 0;
    this.dropped = 0;
    return patch;
  }

  /** Returns the items the patch removed. Changes made here stay pending. */
  applyPatch(patch: LogPatch<T>): T[] {
    const ownFrom = this.list.length - this.undrained;
    const keptFrom = Math.min(patch.dropped, ownFrom);
    const removed = this.list.slice(0, keptFrom);
    this.list = [...this.list.slice(keptFrom, ownFrom), ...patch.added, ...this.list.slice(ownFrom)];
    return removed;
  }

  private drop(count: number): T[] {
    const drained = Math.min(count, this.list.length - this.undrained);
    this.dropped += drained;
    this.undrained -= count - drained;
    const removed = this.list.slice(0, count);
    this.list = this.list.slice(count);
    return removed;
  }
}

export interface MapPatch<V> {
  remove: string[];
  set: Array<[string, V]>;
}

/**
 * Map that knows which keys changed since the last drain. Only keys that are
 * in the map, or were at the last drain, are remembered, so the bookkeeping
 * cannot outgrow the data.
 */
export class TrackedMap<V> extends Map<string, V> {
  private added = new Set<string>();
  private updated = new Set<string>();
  private removed = new Set<string>();

  override set(key: string, value: V): this {
    if (!this.has(key)) this.added.add(key);
    else if (this.get(key) === value) return this;
    else if (!this.added.has(key)) this.updated.add(key);
    return super.set(key, value);
  }

  /** Records a change made inside a value, which set() cannot see. */
  touch(key: string): void {
    if (this.has(key) && !this.added.has(key)) this.updated.add(key);
  }

  override delete(key: string): boolean {
    if (!super.delete(key)) return false;
    if (!this.added.delete(key)) {
      this.updated.delete(key);
      this.removed.add(key);
    }
    return true;
  }

  override clear(): void {
    for (const key of [...this.keys()]) this.delete(key);
  }

  load(entries: Iterable<[string, V]>): void {
    super.clear();
    for (const [key, value] of entries) super.set(key, value);
    this.forgetChanges();
  }

  hasChanges(): boolean {
    return this.added.size > 0 || this.updated.size > 0 || this.removed.size > 0;
  }

  drain(): MapPatch<V> {
    // A key that was removed and set again is in both lists: removing it first
    // puts it at the end on the other side too.
    const patch: MapPatch<V> = { remove: [...this.removed], set: [] };
    for (const key of [...this.updated, ...this.added]) {
      if (this.has(key)) patch.set.push([key, this.get(key)!]);
    }
    this.forgetChanges();
    return patch;
  }

  /** Changes made here stay pending. */
  applyPatch(patch: MapPatch<V>): void {
    for (const key of patch.remove) super.delete(key);
    for (const [key, value] of patch.set) super.set(key, value);
  }

  private forgetChanges(): void {
    this.added.clear();
    this.updated.clear();
    this.removed.clear();
  }
}
