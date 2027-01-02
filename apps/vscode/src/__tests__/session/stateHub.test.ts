import { describe, expect, it } from 'vitest';
import { StateHub, type StateChange, type StateSlice } from '../../session/stateHub';

/** A manager that fires its change listener from every method, restore included. */
function valueSlice(hub: StateHub, id: string) {
  const state = { items: [] as string[] };
  const slice: StateSlice = {
    id,
    snapshot: () => state,
    restore: (data) => {
      state.items = (data as typeof state).items;
      hub.markDirty(id);
    },
  };
  hub.register(slice);
  return {
    state,
    add(item: string) {
      state.items.push(item);
      hub.markDirty(id);
    },
  };
}

/** Patches append, so a change applied twice or lost shows in the result. */
function logSlice(hub: StateHub, id: string) {
  let items: string[] = [];
  let added: string[] = [];
  const add = (item: string) => {
    items.push(item);
    added.push(item);
    hub.markDirty(id);
  };
  hub.register({
    id,
    snapshot: () => items,
    restore: (data) => {
      items = data as string[];
      added = [...items];
      hub.markDirty(id);
    },
    drainPatch: () => {
      if (added.length === 0) return null;
      const patch = added;
      added = [];
      return patch;
    },
    applyPatch: (patch) => (patch as string[]).forEach(add),
  });
  return { add, items: () => items };
}

function session() {
  const hub = new StateHub();
  const value = valueSlice(hub, 'value');
  const log = logSlice(hub, 'log');
  const sent: StateChange[] = [];
  hub.onFlush((changes) => sent.push(...changes));
  return { hub, value, log, sent };
}

describe('StateHub', () => {
  it('numbers one change per changed slice in registration order', () => {
    const { hub, value, log, sent } = session();
    log.add('a');
    value.add('x');
    value.add('y');
    expect(hub.hasPending()).toBe(true);

    const changes = hub.flush();

    expect(changes.map((c) => [c.seq, c.sliceId, c.kind])).toEqual([[1, 'value', 'replace'], [2, 'log', 'patch']]);
    expect(changes[0].data).toEqual({ items: ['x', 'y'] });
    expect(sent).toEqual(changes);
    expect(hub.hasPending()).toBe(false);
    expect(hub.flush()).toEqual([]);
  });

  it('keeps a change and a snapshot as they were when created', () => {
    const { hub, value, log } = session();
    value.add('x');
    log.add('a');
    const changes = hub.flush();
    const snapshot = hub.snapshot();

    value.add('y');
    log.add('b');

    expect(changes.map((c) => c.data)).toEqual([{ items: ['x'] }, ['a']]);
    expect(snapshot.slices).toEqual({ value: { items: ['x'] }, log: ['a'] });
  });

  it('does not let a replica alter the data it was given', () => {
    const host = session();
    host.value.add('x');
    const snapshot = host.hub.snapshot();
    const replica = session();
    replica.hub.restore(snapshot);

    replica.value.state.items.push('own');

    expect(snapshot.slices.value).toEqual({ items: ['x'] });
  });

  it('skips a patch slice that has nothing to report', () => {
    const { hub } = session();
    hub.markDirty('log');
    expect(hub.flush()).toEqual([]);
    expect(hub.seq).toBe(0);
    expect(hub.hasPending()).toBe(false);
  });

  it('flushes pending changes before a snapshot, so a joining replica gets each one once', () => {
    const host = session();
    host.log.add('a');
    host.value.add('x');

    const snapshot = host.hub.snapshot();
    expect(host.sent.map((c) => c.seq)).toEqual([1, 2]);
    expect(snapshot.seq).toBe(2);

    const replica = session();
    replica.hub.restore(snapshot);
    host.log.add('b');
    const results = [...host.sent.slice(0, 2), ...host.hub.flush()].map((c) => replica.hub.apply(c));

    expect(results).toEqual(['stale', 'stale', 'applied']);
    expect(replica.log.items()).toEqual(['a', 'b']);
    expect(replica.hub.snapshot()).toEqual(host.hub.snapshot());
  });

  it('never marks a slice as changed by restoring or applying', () => {
    const host = session();
    host.value.add('x');
    host.log.add('a');
    const replica = session();
    replica.hub.restore(host.hub.snapshot());
    expect(replica.hub.hasPending()).toBe(false);

    host.value.add('y');
    host.log.add('b');
    for (const change of host.hub.flush()) expect(replica.hub.apply(change)).toBe('applied');

    expect(replica.hub.hasPending()).toBe(false);
    expect(replica.hub.flush()).toEqual([]);
    // What was applied must not come back as the replica's own patch.
    replica.log.add('c');
    expect(replica.hub.flush().map((c) => c.data)).toEqual([['c']]);
  });

  it('reports a missing sequence number', () => {
    const host = session();
    const replica = session();
    host.log.add('a');
    host.hub.flush();
    host.log.add('b');
    const [second] = host.hub.flush();

    expect(replica.hub.apply(second)).toBe('gap');
    expect(replica.log.items()).toEqual([]);
    expect(replica.hub.seq).toBe(0);
  });

  it('drops changes of an older epoch and asks for a snapshot after a newer one', () => {
    const host = session();
    host.value.add('x');
    const [old] = host.hub.flush();

    const replica = session();
    replica.hub.beginEpoch(1);
    expect(replica.hub.apply(old)).toBe('stale');

    host.hub.beginEpoch(2);
    expect(host.hub.seq).toBe(0);
    host.value.add('y');
    const [next] = host.hub.flush();
    expect(next).toMatchObject({ epoch: 2, seq: 1 });
    expect(replica.hub.apply(next)).toBe('gap');
    expect(replica.value.state.items).toEqual([]);
  });

  it('ignores an unknown slice but counts its number', () => {
    const { hub, value } = session();
    expect(hub.apply({ epoch: 0, seq: 1, sliceId: 'later', kind: 'replace', data: 1 })).toBe('applied');
    expect(hub.seq).toBe(1);

    hub.restore({ epoch: 0, seq: 5, slices: { later: 1 } });
    expect(hub.seq).toBe(5);
    expect(value.state.items).toEqual([]);
    expect(() => hub.markDirty('later')).toThrow();
  });

  it('asks for a snapshot when a patch cannot be applied', () => {
    const { hub } = session();
    expect(hub.apply({ epoch: 0, seq: 1, sliceId: 'value', kind: 'patch', data: [] })).toBe('gap');
    expect(hub.seq).toBe(0);
  });

  it('delivers in order when a listener causes another flush', () => {
    const { hub, value } = session();
    const seen: number[] = [];
    hub.onFlush((changes) => {
      if (changes[0].seq === 1) {
        value.add('again');
        hub.flush();
      }
    });
    hub.onFlush((changes) => seen.push(...changes.map((c) => c.seq)));

    value.add('x');
    hub.flush();

    expect(seen).toEqual([1, 2]);
  });

  it('gives equal snapshots after a round trip through JSON', () => {
    const host = session();
    host.hub.beginEpoch(3);
    host.value.add('x');
    host.log.add('a');
    const snapshot = host.hub.snapshot();

    const other = session();
    other.hub.restore(JSON.parse(JSON.stringify(snapshot)));

    expect(other.hub.snapshot()).toEqual(snapshot);
    expect(other.sent).toEqual([]);
  });
});
