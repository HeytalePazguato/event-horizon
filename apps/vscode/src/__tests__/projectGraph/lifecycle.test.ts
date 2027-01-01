/**
 * ProjectGraphLifecycle: nothing is created without the user's request.
 *
 *   - `attachIfExists(root)` reads but never writes. No `.eh/` directory,
 *     no `.gitignore`, no empty DB file get created.
 *   - `openForBuild(root)` is the ONE code path allowed to create files.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectGraphLifecycle } from '../../projectGraph/lifecycle.js';
import type { GraphNode } from '../../projectGraph/index.js';

function tmpWorkspace(label: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `eh-lifecycle-${label}-`)));
}

function makeNode(id: string): GraphNode {
  const now = Date.now();
  return {
    id,
    label: id,
    type: 'function',
    sourceFile: '/abs/path/example.ts',
    sourceLocation: '1-10',
    properties: {},
    tag: 'EXTRACTED',
    confidence: 1.0,
    createdAt: now,
    updatedAt: now,
  };
}

describe('ProjectGraphLifecycle', () => {
  const workspaces: string[] = [];

  function newWorkspace(label = 'a'): string {
    const w = tmpWorkspace(label);
    workspaces.push(w);
    return w;
  }

  let lifecycle: ProjectGraphLifecycle;

  beforeEach(() => {
    lifecycle = new ProjectGraphLifecycle();
  });

  afterEach(() => {
    lifecycle.closeAll();
    for (const w of workspaces) {
      try { fs.rmSync(w, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    workspaces.length = 0;
  });

  // ── attachIfExists: read-only ──────────────────────────────────────────

  it('attachIfExists on a folder with no graph file does NOT create .eh/, .gitignore, or graph.db', async () => {
    const ws = newWorkspace('clean');
    await lifecycle.attachIfExists(ws);

    expect(fs.existsSync(path.join(ws, '.eh'))).toBe(false);
    expect(fs.existsSync(path.join(ws, '.eh', '.gitignore'))).toBe(false);
    expect(fs.existsSync(path.join(ws, '.eh', 'graph.db'))).toBe(false);

    expect(lifecycle.getStore(ws)).toBeNull();
  });

  it('attachIfExists opens an existing graph.db produced by a prior build', async () => {
    const ws = newWorkspace('preexisting');

    // Simulate a prior `/eh:optimize-context` run.
    await lifecycle.openForBuild(ws);
    lifecycle.getStore(ws)!.upsertNode(makeNode('persisted'));
    lifecycle.close(ws);

    // Activation re-attaches via attachIfExists.
    await lifecycle.attachIfExists(ws);
    const store = lifecycle.getStore(ws);
    expect(store).not.toBeNull();
    expect(store!.getNodeById('persisted')).not.toBeNull();
  });

  it('openForBuild starts fresh: stale rows from a prior build do NOT carry over', async () => {
    const ws = newWorkspace('rebuild');

    // First build seeds the graph and persists.
    await lifecycle.openForBuild(ws);
    lifecycle.getStore(ws)!.upsertNode(makeNode('first-build'));
    lifecycle.close(ws);

    // Second build (e.g. user re-runs /eh:optimize-context) must NOT
    // carry over the prior node — the user expects a clean rebuild.
    await lifecycle.openForBuild(ws);
    const store = lifecycle.getStore(ws);
    expect(store).not.toBeNull();
    expect(store!.getNodeById('first-build')).toBeNull();
  });

  // ── openForBuild: create-mode ──────────────────────────────────────────

  it('openForBuild creates .eh/ + .gitignore + graph.db on a clean folder', async () => {
    const ws = newWorkspace('build');
    const store = await lifecycle.openForBuild(ws);
    expect(store).not.toBeNull();

    expect(fs.existsSync(path.join(ws, '.eh'))).toBe(true);
    const gitignore = fs.readFileSync(path.join(ws, '.eh', '.gitignore'), 'utf8');
    expect(gitignore).toContain('*.db');

    // Push a row + close so the file is flushed.
    store.upsertNode(makeNode('n1'));
    lifecycle.close(ws);
    expect(fs.existsSync(path.join(ws, '.eh', 'graph.db'))).toBe(true);
    expect(fs.statSync(path.join(ws, '.eh', 'graph.db')).size).toBeGreaterThan(0);
  });

  it('openForBuild does NOT overwrite a user-customised .gitignore', async () => {
    const ws = newWorkspace('userGitignore');
    const ehDir = path.join(ws, '.eh');
    fs.mkdirSync(ehDir, { recursive: true });
    fs.writeFileSync(path.join(ehDir, '.gitignore'), '# user notes\n*.db\n', 'utf8');

    await lifecycle.openForBuild(ws);
    const finalContent = fs.readFileSync(path.join(ehDir, '.gitignore'), 'utf8');
    expect(finalContent).toBe('# user notes\n*.db\n');
  });

  it('openForBuild ignores the temporary files of saves from now on', async () => {
    const ws = newWorkspace('oldGitignore');
    const gitignore = path.join(ws, '.eh', '.gitignore');
    fs.mkdirSync(path.dirname(gitignore));
    fs.writeFileSync(gitignore, '*.db\n*.db-shm\n*.db-wal\n');
    await lifecycle.openForBuild(ws);
    expect(fs.readFileSync(gitignore, 'utf8')).toContain('*.tmp');
  });

  // ── Lifecycle behaviors ────────────────────────────────────────────────

  it('close saves changes to disk', async () => {
    const ws = newWorkspace('flush');
    const store = await lifecycle.openForBuild(ws);
    store.upsertNode(makeNode('flush-me'));

    lifecycle.close(ws);

    expect(fs.existsSync(path.join(ws, '.eh', 'graph.db'))).toBe(true);
    expect(lifecycle.getStore(ws)).toBeNull();
  });

  it('closeAll skips the last save that the caller refuses, and keeps the file before it', async () => {
    const [a, b] = [newWorkspace('small'), newWorkspace('large')];
    for (const ws of [a, b]) {
      await lifecycle.openForBuild(ws);
      lifecycle.flush(ws);
      lifecycle.getStore(ws)!.upsertNode(makeNode('latest'));
    }
    const asked: number[] = [];
    lifecycle.closeAll((file) => asked.push(file.unsavedBytes()) === 1);
    expect(asked.every((bytes) => bytes > 0)).toBe(true);
    expect((await lifecycle.attachIfExists(a))!.getNodeById('latest')).toBeTruthy();
    expect((await lifecycle.attachIfExists(b))!.getNodeById('latest')).toBeFalsy();
  });

  it('opens a graph once for several requests and for every spelling of its folder', async () => {
    const ws = newWorkspace('same');
    await lifecycle.openForBuild(ws);
    lifecycle.close(ws);
    const [one, two] = await Promise.all([lifecycle.attachIfExists(ws), lifecycle.attachIfExists(path.join(ws, 'x', '..'))]);
    expect(one).not.toBeNull();
    expect(two).toBe(one);
    expect(lifecycle.openRoots()).toEqual([ws]);
  });

  it('a close during the opening wins', async () => {
    const ws = newWorkspace('race');
    await lifecycle.openForBuild(ws);
    lifecycle.close(ws);
    const opening = lifecycle.attachIfExists(ws);
    lifecycle.closeAll();
    expect(await opening).toBeNull();
    expect(lifecycle.openRoots()).toEqual([]);
  });

  it('reports an unreadable graph once and leaves the file as it is', async () => {
    const ws = newWorkspace('damaged');
    const file = path.join(ws, '.eh', 'graph.db');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'not a database');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await lifecycle.attachIfExists(ws)).toBeNull();
    expect(await lifecycle.attachIfExists(ws)).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('not a database');
    error.mockRestore();
  });
});
