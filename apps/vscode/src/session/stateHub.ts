/**
 * Holds all shared state as slices and turns their changes into a numbered
 * stream, so another window can keep a live copy.
 */

export interface StateSlice {
  id: string;
  /** All of the slice's state as JSON-safe data. */
  snapshot(): unknown;
  restore(data: unknown): void;
  /** What changed since the last call, or null. A slice with this method needs applyPatch too. */
  drainPatch?(): unknown | null;
  applyPatch?(patch: unknown): void;
}

export interface StateChange {
  epoch: number;
  seq: number;
  sliceId: string;
  kind: 'replace' | 'patch';
  data: unknown;
}

export interface SessionSnapshot {
  epoch: number;
  seq: number;
  slices: Record<string, unknown>;
}

export type ApplyResult = 'applied' | 'gap' | 'stale';

/** Detaches data from live manager state; yields what the other side of a JSON link would get. */
function copy(data: unknown): unknown {
  return data === undefined ? null : JSON.parse(JSON.stringify(data));
}

export class StateHub {
  private slices = new Map<string, StateSlice>();
  private dirty = new Set<string>();
  private listeners = new Set<(changes: StateChange[]) => void>();
  private receivers: Array<() => void> = [];
  private undelivered: StateChange[][] = [];
  private delivering = false;
  private applying = false;
  private currentEpoch = 0;
  private currentSeq = 0;

  get epoch(): number {
    return this.currentEpoch;
  }

  get seq(): number {
    return this.currentSeq;
  }

  register(slice: StateSlice): void {
    if (this.slices.has(slice.id)) throw new Error(`State slice registered twice: ${slice.id}`);
    this.slices.set(slice.id, slice);
  }

  markDirty(sliceId: string): void {
    // Managers fire their change listeners from restore and applyPatch too.
    if (this.applying) return;
    if (!this.slices.has(sliceId)) throw new Error(`Unknown state slice: ${sliceId}`);
    this.dirty.add(sliceId);
  }

  hasPending(): boolean {
    return this.dirty.size > 0;
  }

  /** One change per changed slice, in registration order. */
  flush(): StateChange[] {
    const changes: StateChange[] = [];
    for (const slice of this.slices.values()) {
      if (!this.dirty.has(slice.id)) continue;
      const patch = slice.drainPatch !== undefined;
      const data = patch ? slice.drainPatch!() : slice.snapshot();
      // Deleted after reading: a serializer that prunes and reports a change is already covered.
      this.dirty.delete(slice.id);
      if (patch && (data === null || data === undefined)) continue;
      changes.push({
        epoch: this.currentEpoch,
        seq: ++this.currentSeq,
        sliceId: slice.id,
        kind: patch ? 'patch' : 'replace',
        data: copy(data),
      });
    }
    if (changes.length > 0) this.deliver(changes);
    return changes;
  }

  /** Returns a function that removes the listener. */
  onFlush(listener: (changes: StateChange[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Pending changes are flushed first, so the snapshot's seq covers everything
   * in it and no later change repeats or misses any of it. Those changes reach
   * the onFlush listeners before this returns, so send changes from a listener,
   * not from the return value of flush().
   */
  snapshot(): SessionSnapshot {
    while (this.dirty.size > 0) this.flush();
    const slices: Record<string, unknown> = {};
    for (const slice of this.slices.values()) slices[slice.id] = copy(slice.snapshot());
    return { epoch: this.currentEpoch, seq: this.currentSeq, slices };
  }

  /** Replaces the state. Slices missing from the snapshot keep theirs; unknown ones are ignored. */
  restore(snapshot: SessionSnapshot): void {
    for (const slice of this.slices.values()) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.slices, slice.id)) continue;
      this.replace(slice, snapshot.slices[slice.id]);
    }
    this.currentEpoch = snapshot.epoch;
    this.currentSeq = snapshot.seq;
    this.notifyReceivers();
  }

  /** 'gap' means the caller needs a new snapshot; 'stale' changes can be dropped. */
  apply(change: StateChange): ApplyResult {
    if (change.epoch < this.currentEpoch) return 'stale';
    if (change.epoch > this.currentEpoch) return 'gap';
    if (change.seq <= this.currentSeq) return 'stale';
    if (change.seq !== this.currentSeq + 1) return 'gap';

    // An unknown slice still uses up its number, or every later change would be a gap.
    const slice = this.slices.get(change.sliceId);
    if (slice) {
      if (change.kind === 'replace') {
        this.replace(slice, change.data);
      } else {
        if (!slice.applyPatch) return 'gap';
        const hadOwnChanges = this.dirty.has(slice.id);
        this.quietly(() => slice.applyPatch!(copy(change.data)));
        if (!hadOwnChanges) slice.drainPatch?.();
      }
    }
    this.currentSeq = change.seq;
    this.notifyReceivers();
    return 'applied';
  }

  /** Called after `restore` and `apply`, which fire no listener of the managers. */
  onReceive(listener: () => void): void {
    this.receivers.push(listener);
  }

  beginEpoch(epoch: number): void {
    this.currentEpoch = epoch;
    this.currentSeq = 0;
  }

  private notifyReceivers(): void {
    for (const listener of this.receivers) listener();
  }

  private replace(slice: StateSlice, data: unknown): void {
    this.quietly(() => slice.restore(copy(data)));
    slice.drainPatch?.();
    this.dirty.delete(slice.id);
  }

  private quietly(work: () => void): void {
    const before = this.applying;
    this.applying = true;
    try {
      work();
    } finally {
      this.applying = before;
    }
  }

  private deliver(changes: StateChange[]): void {
    // Queued, so a listener that flushes again cannot make others see a later seq first.
    this.undelivered.push(changes);
    if (this.delivering) return;
    this.delivering = true;
    try {
      let batch: StateChange[] | undefined;
      while ((batch = this.undelivered.shift())) {
        for (const listener of this.listeners) listener(batch);
      }
    } finally {
      this.delivering = false;
    }
  }
}
