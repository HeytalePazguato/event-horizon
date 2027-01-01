/** What agents get from `eh_query_graph`, and how much of it. */

import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphFreshness, staleNote } from '../../projectGraph/freshness';
import { NOTE_FILES, createGraphProject, type GraphProject } from './graphProject';

vi.setConfig({ testTimeout: 30_000 });

let project: GraphProject;
beforeEach(async () => { project = await createGraphProject(NOTE_FILES); });
afterEach(() => project.close());

describe('search', () => {
  const found = (query: string): Record<string, string[]> => project.ask({ op: 'search', query }).found as Record<string, string[]>;

  it('finds names by plain words', () => {
    expect(Object.keys(found('where are the notes saved'))).toContain('src/store.ts');
    expect(Object.keys(found('note store'))[0]).toBe('src/store.ts');
  });

  it('leads to the place where a switch handles a name', () => {
    expect(found('note_save')).toMatchObject({ 'src/handler.ts': ['handleCommand case note_save:4'] });
  });

  it('follows changes of the graph', async () => {
    expect(found('archive')).toEqual({});
    project.write('src/files.ts', 'export function archiveFile() {}\n');
    await project.rescan('src/files.ts');
    expect(found('archive')).toEqual({ 'src/files.ts': ['archiveFile:1'] });
  });

  it('gives the rest in parts', () => {
    const first = project.ask({ op: 'search', query: 'store', limit: 2 });
    expect(first.nextOffset).toBe(2);
    const second = project.ask({ op: 'search', query: 'store', limit: 2, offset: 2 });
    expect(second.found).not.toEqual(first.found);
    expect(first.total).toBeGreaterThan(2);
  });
});

describe('answers', () => {
  it('state the folder once and leave out ids and defaults', () => {
    const answer = project.ask({ op: 'callers', nodeId: 'NoteStore.save' });
    expect(answer).toEqual({
      relativeTo: project.root,
      of: 'NoteStore.save src/store.ts:5',
      callers: { 'src/handler.ts': ['handleCommand:5,6'], 'src/__tests__/store.test.ts': ['saveNotes:2'] },
    });
  });

  it('count what is not resolved and show it only on request', () => {
    const answer = project.ask({ op: 'callees', nodeId: 'NoteStore.save' });
    expect(answer.callees).toEqual({ 'src/store.ts': ['NoteStore.check:6'], 'src/files.ts': ['open:1'] });
    expect(answer.unresolved).toBe(1);
    expect(JSON.stringify(project.ask({ op: 'callees', nodeId: 'NoteStore.save', tag: 'INFERRED' }))).toContain('console.log');
  });

  it('go one step unless more are asked for', () => {
    expect(project.ask({ op: 'callers', nodeId: 'open' })).not.toHaveProperty('depth 2');
    expect(project.ask({ op: 'callers', nodeId: 'open', depth: 2 })['depth 2']).toMatchObject({ 'src/handler.ts': ['handleCommand:5,6'] });
  });

  it.each([
    'NoteStore.save', 'save', 'src/store.ts:5', 'src/store.ts:save', 'src\\store.ts:save', './src/store.ts:5',
  ])('accept %s as a node', (nodeId) => {
    expect(project.ask({ op: 'explain', nodeId }).node).toBe('NoteStore.save src/store.ts:5');
  });

  it('accept absolute paths of both kinds and ids of the graph', () => {
    const file = path.join(project.root, 'src', 'store.ts');
    for (const nodeId of [file, file.replace(/\\/g, '/'), `${file}:5`, project.store.getNodesByLabel('save')[0].id]) {
      expect(JSON.stringify(project.ask({ op: 'explain', nodeId }))).toContain('NoteStore');
    }
  });

  it('list the meanings of a name that several nodes have', async () => {
    project.write('src/other.ts', 'export class Other {\n  save() {}\n}\n');
    await project.rescan('src/other.ts');
    const answer = project.ask({ op: 'callers', nodeId: 'save' });
    expect(answer.error).toMatch(/2 nodes have the name save/);
    expect(answer.nodes).toEqual({ 'src/store.ts': ['NoteStore.save:5'], 'src/other.ts': ['Other.save:2'] });
  });

  it('name similar nodes and grep when a name is unknown', () => {
    const answer = project.ask({ op: 'callers', nodeId: 'saveNote' });
    expect(answer.error).toMatch(/Not in the graph: saveNote.*grep/);
    expect(JSON.stringify(answer.similar)).toContain('save');
  });

  it('say what a file declares and who imports it', () => {
    const answer = project.ask({ op: 'explain', nodeId: 'src/store.ts' });
    expect(answer.declares).toEqual(['class NoteStore:3']);
    expect(answer.importedBy).toEqual(['src/handler.ts', 'src/__tests__/store.test.ts']);
  });

  it('give each long list in parts, with its length', () => {
    const first = project.ask({ op: 'neighbors', nodeId: 'src/store.ts', direction: 'in', limit: 1 });
    expect(first).toMatchObject({ importedBy: ['src/handler.ts'], importedByTotal: 2, nextOffset: 1 });
    const next = project.ask({ op: 'neighbors', nodeId: 'src/store.ts', direction: 'in', limit: 1, offset: 1 });
    expect(next.importedBy).toEqual(['src/__tests__/store.test.ts']);
    expect(next).not.toHaveProperty('nextOffset');
  });

  it('show the shortest path', () => {
    expect(project.ask({ op: 'path', sourceId: 'handleCommand', targetId: 'open' }).path).toEqual([
      'handleCommand src/handler.ts:2', 'NoteStore.save src/store.ts:5', 'open src/files.ts:1',
    ]);
  });

  it('find the activity on a file by any spelling of its path', () => {
    const module = project.store.getNodesByFile(path.join(project.root, 'src', 'store.ts')).find((n) => n.type === 'module');
    const now = Date.now();
    project.store.upsertNode({
      id: 'activity:1', label: 'a', type: 'agent_activity', tag: 'EXTRACTED', confidence: 1, createdAt: now, updatedAt: now,
      properties: { agentId: 'agent-7', timestamp: now, kind: 'file.write' },
    });
    project.store.upsertEdge({ id: 'e', sourceId: 'activity:1', targetId: module!.id, relationType: 'authored', tag: 'EXTRACTED', confidence: 1, createdAt: now });
    const native = path.join(project.root, 'src', 'store.ts');
    for (const filePath of ['src/store.ts', 'src\\store.ts', native, native.replace(/\\/g, '/')]) {
      expect(project.ask({ op: 'recent_activity', filePath }).activities).toEqual([{ agent: 'agent-7', timestamp: now, what: 'file.write' }]);
    }
    // The tab asks the engine directly.
    expect(project.engine.recentActivity(native, 0).agents).toEqual(['agent-7']);
  });
});

describe('the note about old graphs', () => {
  it('names changed files of the answer and counts the others', async () => {
    const freshness = new GraphFreshness();
    const note = async (): Promise<string | undefined> => {
      freshness.forget(project.store);
      return staleNote(project.store, await freshness.changedFiles(project.store), [{ file: path.join(project.root, 'src/store.ts'), label: 'src/store.ts' }]);
    };
    expect(await note()).toBeUndefined();
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(project.root, 'src/files.ts'), later, later);
    expect(await note()).toMatch(/1 files changed.*none of this answer.*eh_rescan_files/);
    fs.rmSync(path.join(project.root, 'src/store.ts'));
    expect(await note()).toMatch(/2 files changed.*of this answer: src\/store\.ts/);
  });

  it('looks at the files only once in a while', async () => {
    let now = 0;
    const freshness = new GraphFreshness(() => now);
    const stat = vi.spyOn(fs.promises, 'stat');
    await freshness.changedFiles(project.store);
    const calls = stat.mock.calls.length;
    await freshness.changedFiles(project.store);
    expect(stat.mock.calls.length).toBe(calls);
    now = 60_000;
    await freshness.changedFiles(project.store);
    expect(stat.mock.calls.length).toBe(2 * calls);
    stat.mockRestore();
  });
});
