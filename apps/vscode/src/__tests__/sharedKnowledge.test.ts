import { describe, it, expect, beforeEach } from 'vitest';
import * as path from 'path';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';

describe('SharedKnowledgeStore.source field', () => {
  let store: SharedKnowledgeStore;

  beforeEach(() => {
    store = new SharedKnowledgeStore();
  });

  it('round-trips source="auto" through write/read', () => {
    store.write('foo', 'bar', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1', 'auto');
    const entries = store.read('foo');
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe('auto');
  });

  it('round-trips source="user" through write/read', () => {
    store.write('foo', 'bar', 'workspace', 'human', 'user', undefined, undefined, 'L0', 'user');
    expect(store.read('foo')[0].source).toBe('user');
  });

  it('round-trips source="agent" through write/read', () => {
    store.write('foo', 'bar', 'plan', 'claude-code', 'agent-42', 'plan-1', undefined, 'L2', 'agent');
    expect(store.read('foo', 'plan-1')[0].source).toBe('agent');
  });

  it('preserves existing source when tier is updated and no new source provided', () => {
    store.write('foo', 'v1', 'workspace', 'human', 'user', undefined, undefined, 'L1', 'user');
    store.write('foo', 'v2', 'workspace', 'human', 'user');
    expect(store.read('foo')[0].source).toBe('user');
  });
});

describe('SharedKnowledgeStore.writeIfNotUserAuthored', () => {
  let store: SharedKnowledgeStore;

  beforeEach(() => {
    store = new SharedKnowledgeStore();
  });

  it('writes an auto entry when no prior entry exists', () => {
    const entry = store.writeIfNotUserAuthored('k', 'v', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1');
    expect(entry).not.toBeNull();
    expect(entry?.source).toBe('auto');
    expect(entry?.value).toBe('v');
  });

  it('preserves user-authored entries with the same key', () => {
    store.write('k', 'user content', 'workspace', 'human', 'user', undefined, undefined, 'L0', 'user');
    const result = store.writeIfNotUserAuthored('k', 'auto content', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1');
    expect(result?.value).toBe('user content');
    expect(result?.source).toBe('user');
    expect(result?.tier).toBe('L0');
  });

  it('preserves agent-authored entries with the same key', () => {
    store.write('k', 'agent content', 'workspace', 'claude-code', 'agent-7', undefined, undefined, 'L1', 'agent');
    const result = store.writeIfNotUserAuthored('k', 'auto content', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1');
    expect(result?.value).toBe('agent content');
    expect(result?.source).toBe('agent');
  });

  it('overwrites prior auto entries (re-scan case)', () => {
    store.writeIfNotUserAuthored('k', 'v1', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1');
    const result = store.writeIfNotUserAuthored('k', 'v2', 'workspace', 'Event Horizon', 'system', undefined, undefined, 'L1');
    expect(result?.value).toBe('v2');
    expect(result?.source).toBe('auto');
  });

  it('works for plan scope as well', () => {
    store.writeIfNotUserAuthored('k', 'v', 'plan', 'Event Horizon', 'system', 'plan-1', undefined, 'L2');
    const entries = store.getAllEntries('plan-1').plan;
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe('auto');
  });
});

describe('SharedKnowledgeStore.getAllEntries', () => {
  it('returns workspace and plan arrays without duplicating entries', () => {
    const store = new SharedKnowledgeStore();
    store.write('ws-1', 'x', 'workspace', 'Event Horizon', 'system');
    store.write('ws-2', 'y', 'workspace', 'Event Horizon', 'system');
    store.write('plan-1', 'z', 'plan', 'Event Horizon', 'system', 'my-plan');
    const { workspace, plan } = store.getAllEntries('my-plan');
    expect(workspace.map((e) => e.key).sort()).toEqual(['ws-1', 'ws-2']);
    expect(plan.map((e) => e.key)).toEqual(['plan-1']);
  });

  it('returns empty plan array when no planId provided and no default plan exists', () => {
    const store = new SharedKnowledgeStore();
    store.write('ws-1', 'x', 'workspace', 'Event Horizon', 'system');
    const { workspace, plan } = store.getAllEntries();
    expect(workspace).toHaveLength(1);
    expect(plan).toEqual([]);
  });
});

describe('SharedKnowledgeStore.serialize', () => {
  it('round-trips the workspace and every plan without sharing entries', () => {
    const source = new SharedKnowledgeStore();
    source.write('w', '1', 'workspace', 'One', 'a1');
    source.write('p', '2', 'plan', 'One', 'a1', 'plan-1', 5, 'L0', 'agent');
    source.write('q', '3', 'plan', 'One', 'a1');
    expect(source.getPlanIds()).toEqual(['plan-1', '_default']);

    const target = new SharedKnowledgeStore();
    target.write('old', 'x', 'plan', 'One', 'a1', 'plan-9');
    let changes = 0;
    target.onChange(() => { changes++; });
    const data = source.serialize();
    target.restore(data);
    data.workspace[0].value = 'changed';
    expect(target.serialize()).toEqual(source.serialize());
    expect(target.readAll('plan-1')).toEqual(source.readAll('plan-1'));
    source.serializePlan('plan-1')[0].value = 'changed';
    expect(source.readAll('plan-1')[1].value).toBe('2');

    target.restore(undefined);
    expect(target.serialize()).toEqual({ workspace: [], plans: [] });
    expect(changes).toBe(0);
  });
});

describe('SharedKnowledgeStore projects', () => {
  const A = path.resolve('/work/a');
  const B = path.resolve('/work/b');
  let store: SharedKnowledgeStore;
  const write = (key: string, value: string, project?: string) =>
    store.write(key, value, 'workspace', 'One', 'a1', undefined, undefined, undefined, undefined, project);
  const valuesFor = (project: string | null) => store.read(undefined, undefined, false, project).map((e) => e.value);

  beforeEach(() => {
    store = new SharedKnowledgeStore();
  });

  it('keep entries with the same key apart', () => {
    write('k', 'of a', A);
    write('k', 'of b', B);
    write('k', 'of all', 'all');
    write('k', 'of nobody');
    write('k', 'of a, changed', A);

    expect(valuesFor(A)).toEqual(['of a, changed', 'of all']);
    expect(valuesFor(B)).toEqual(['of b', 'of all']);
    expect(valuesFor(null)).toEqual(['of all']);
    expect(store.read('k', undefined, false, A).map((e) => e.value)).toEqual(['of a, changed']);
    expect(store.getSummary(B)).toContain('of b');
    expect(store.getSummary(B)).not.toMatch(/of a\b|of nobody/);
    expect(store.getAllEntries().workspace).toHaveLength(4);

    expect(store.delete('k', 'workspace', 'user', undefined, A)).toBe(true);
    expect(valuesFor(A)).toEqual(['of all']);
    expect(valuesFor(B)).toEqual(['of b', 'of all']);
  });

  it.runIf(process.platform === 'win32')('are the same for every spelling that Windows accepts', () => {
    write('k', 'v1', A);
    write('k', 'v2', A.toUpperCase().replace(/\\/g, '/'));
    expect(valuesFor(A)).toEqual(['v2']);
  });

  it('give an unassigned entry to nobody until it is assigned', () => {
    const { updatedAt } = write('k', 'v');
    expect([...valuesFor(A), ...valuesFor(null)]).toEqual([]);
    expect(store.assignEntry('k', A)).toBe('assigned');
    expect(store.read('k', undefined, false, A)).toEqual([expect.objectContaining({ projectRoot: A, assignment: 'project', updatedAt })]);
    expect(valuesFor(B)).toEqual([]);

    expect(store.assignEntry('k', 'all', A)).toBe('assigned');
    expect(valuesFor(B)).toEqual(['v']);
    expect(store.getAllEntries().workspace).toEqual([expect.not.objectContaining({ projectRoot: A })]);
  });

  it('do not lose an entry when the target has the key, or the entry does not exist', () => {
    write('k', 'of a', A);
    write('k', 'of b', B);
    expect(store.assignEntry('k', B, A)).toBe('key-exists');
    expect(store.assignEntry('k', B)).toBe('not-found');
    expect([...valuesFor(A), ...valuesFor(B)]).toEqual(['of a', 'of b']);
  });

  it('have a limit each', () => {
    write('first', 'v', B);
    for (let i = 0; i < 205; i++) write(`k${i}`, 'v', A);
    expect(valuesFor(A)).toHaveLength(200);
    expect(valuesFor(B)).toHaveLength(1);
  });

  it('find the entry that the user means', () => {
    write('only', 'v', B);
    write('both', 'v', A);
    write('both', 'v', B);
    expect(store.projectWith('only', A)).toBe(B);
    expect(store.projectWith('both', A)).toBe(A);
    expect(store.projectWith('none', A)).toBe(A);
  });

  it('remove the node of a deleted, moved or evicted entry from its graph', () => {
    const ingested: string[] = [];
    store.setEventBridge({
      ingestEvent: () => {},
      ingestKnowledge: (e, op) => { ingested.push(`${op} ${e.key} ${e.projectRoot ?? e.assignment}`); },
    });
    write('k', 'v', A);
    store.assignEntry('k', B, A);
    store.delete('k', 'workspace', 'user', undefined, B);
    store.write('p', 'v', 'plan', 'One', 'a1', 'p1', undefined, undefined, undefined, A);
    store.clearPlan('p1');
    expect(ingested).toEqual([`write k ${A}`, `delete k ${A}`, `write k ${B}`, `delete k ${B}`, `write p ${A}`, `delete p ${A}`]);
  });

  it('load a state that was saved without them, and assign its entries once', () => {
    const old = { scope: 'workspace' as const, author: 'One', authorId: 'a1', createdAt: 1, updatedAt: 1 };
    store.restore({
      workspace: [
        { ...old, key: 'found', value: 'v1' },
        { ...old, key: 'unknown', value: 'v2' },
        { ...old, key: 'later', value: 'v3' },
        { ...old, key: 'auto:a:CLAUDE.md', value: 'v4', source: 'auto' },
        { ...old, key: 'held', value: 'older' },
      ],
      plans: [['_default', [{ ...old, scope: 'plan', key: 'unknown', value: 'note' }]], ['p1', [{ ...old, scope: 'plan', key: 'x', value: 'kept' }]]],
    });
    write('held', 'newer', A);
    expect(valuesFor(A)).toEqual(['newer']);

    const assign = () => store.assignOldEntries(({ key }) => (key === 'later' ? undefined : key === 'unknown' ? null : A));
    assign();
    const after = store.serialize();
    expect(Object.fromEntries(after.workspace.map((e) => [e.key, [e.value, e.projectRoot ?? e.assignment]]))).toEqual({
      held: ['newer', A],
      found: ['v1', A],
      later: ['v3', undefined],
      unknown: ['v2', 'unassigned'],
      'unknown (2)': ['note', 'unassigned'],
    });
    expect(after.plans.map(([id]) => id)).toEqual(['p1']);
    let changes = 0;
    store.onChange(() => { changes++; });
    assign();
    expect(store.serialize()).toEqual(after);
    expect(changes).toBe(0);
  });
});
