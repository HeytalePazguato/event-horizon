/** What `eh_curate_context` picks for a task, and that it stays within its budget. */

import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileReadCache } from '../../fileReadCache';
import { ContextCurator, MIN_BUDGET, type CurateInput } from '../../projectGraph/contextCurator';
import { NOTE_FILES, createGraphProject, type GraphProject } from './graphProject';

vi.setConfig({ testTimeout: 30_000 });

let project: GraphProject;
beforeEach(async () => { project = await createGraphProject(NOTE_FILES); });
afterEach(() => project.close());

describe('a curated context', () => {
  const curate = (input: Partial<CurateInput> & { taskDescription: string }, cache?: FileReadCache) =>
    new ContextCurator(project.engine, project.store, project.root, cache).curate({ tokenBudget: 4000, ...input });
  const size = (answer: unknown): number => Math.ceil(JSON.stringify(answer).length / 4);

  it('starts from plain words and adds what is around it', () => {
    const answer = curate({ taskDescription: 'Fix how notes are saved in the store' });
    expect(Object.keys(answer.files)[0]).toBe('src/store.ts');
    expect(answer.files['src/store.ts']).toContain('NoteStore.save:5');
    expect(answer.files['src/handler.ts']).toContain('handleCommand:2');
    expect(answer.calls).toContain('handleCommand > save');
    expect(answer.relativeTo).toBe(project.root);
  });

  it('never exceeds its budget and says what was cut', async () => {
    for (let i = 0; i < 40; i++) {
      project.write(`src/user${i}.ts`, `import { NoteStore } from './store';\nexport function useStoreNumber${i}(s: NoteStore) { s.save('${i}'); }\n`);
    }
    await project.rescan(...Array.from({ length: 40 }, (_, i) => `src/user${i}.ts`));
    const cache = new FileReadCache();
    cache.record(path.join(project.root, 'src/store.ts'), 'x'.repeat(50_000), 1, 'agent', 1);
    for (const tokenBudget of [1, MIN_BUDGET, 300, 700, 4000]) {
      const answer = curate({ taskDescription: 'Change `NoteStore.save` and `save`', tokenBudget, note: (files) => `${files.length} files changed.` }, cache);
      expect(size(answer)).toBeLessThanOrEqual(Math.max(tokenBudget, MIN_BUDGET));
      expect(Math.abs(answer.tokens - size(answer))).toBeLessThanOrEqual(1);
      if (tokenBudget <= 300) expect(answer.cut?.nodes).toBeGreaterThan(0);
    }
    expect(curate({ taskDescription: 'Change `save`' }, cache).cached).toEqual({ 'src/store.ts': 12_500 });
  });

  it('takes the named files first, whatever their slashes', () => {
    for (const file of ['src/files.ts', 'src\\files.ts']) {
      expect(Object.keys(curate({ taskDescription: 'handleCommand', seedFiles: [file] }).files)).toContain('src/files.ts');
    }
  });

  it('adds knowledge and activity unless told not to', () => {
    const now = Date.now();
    const common = { tag: 'EXTRACTED', confidence: 1, createdAt: now, updatedAt: now } as const;
    project.store.upsertNode({ id: 'knowledge:x', label: 'Notes are saved as UTF-8', type: 'knowledge', properties: {}, ...common });
    project.store.upsertNode({ id: 'activity:1', label: 'a', type: 'agent_activity', properties: { agentId: 'agent-7', timestamp: now }, ...common });
    const module = project.store.getNodesByFile(path.join(project.root, 'src', 'store.ts')).find((n) => n.type === 'module');
    project.store.upsertEdge({ id: 'e', sourceId: 'activity:1', targetId: module!.id, relationType: 'authored', tag: 'EXTRACTED', confidence: 1, createdAt: now });
    const taskDescription = 'Fix how notes are saved in the store';
    const answer = curate({ taskDescription });
    expect(answer.knowledge).toEqual(['Notes are saved as UTF-8']);
    expect(answer.activity).toEqual({ 'src/store.ts': 'agent-7' });
    const without = curate({ taskDescription, includeActivity: false, includeKnowledge: false });
    expect(without).not.toHaveProperty('knowledge');
    expect(without).not.toHaveProperty('activity');
  });

  it('is empty when nothing fits the task', () => {
    expect(curate({ taskDescription: 'zzz' }).files).toEqual({});
  });
});
