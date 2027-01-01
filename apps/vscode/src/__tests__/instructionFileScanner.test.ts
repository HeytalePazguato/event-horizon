import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  keyForScannedFile, writeEntriesToStore, deleteScannedEntry, importInstructionFiles, INCLUDE_GLOB, EXCLUDE_GLOB,
} from '../instructionFileScanner.js';
import type { ScannedFile } from '../instructionFileScanner.js';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';
import { WindowRegistry } from '../session/windowRegistry.js';

function makeFile(partial: Partial<ScannedFile> & Pick<ScannedFile, 'relLabel' | 'tier' | 'kind'>): ScannedFile {
  return {
    absPath: partial.absPath ?? `/workspace/${partial.relLabel}`,
    relLabel: partial.relLabel,
    content: partial.content ?? `# ${partial.relLabel}\nSome rule content.`,
    tier: partial.tier,
    kind: partial.kind,
    folder: partial.folder ?? '/workspace',
    project: partial.project,
  };
}

describe('keyForScannedFile', () => {
  it('prefixes keys with "auto:" so they cannot collide with user/agent keys', () => {
    const f = makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude' });
    expect(keyForScannedFile(f)).toBe('auto:CLAUDE.md');
  });

  it('produces stable keys for same relLabel across calls', () => {
    const a = makeFile({ relLabel: '.claude/rules/device-mappings.md', tier: 'L2', kind: 'rule' });
    const b = makeFile({ relLabel: '.claude/rules/device-mappings.md', tier: 'L2', kind: 'rule', content: 'different content' });
    expect(keyForScannedFile(a)).toBe(keyForScannedFile(b));
  });

  it('keeps multi-root labels distinct when relLabel differs', () => {
    const a = makeFile({ relLabel: 'core/CLAUDE.md', tier: 'L1', kind: 'claude' });
    const b = makeFile({ relLabel: 'notifications/CLAUDE.md', tier: 'L1', kind: 'claude' });
    expect(keyForScannedFile(a)).not.toBe(keyForScannedFile(b));
  });
});

describe('writeEntriesToStore', () => {
  let store: SharedKnowledgeStore;

  beforeEach(() => {
    store = new SharedKnowledgeStore();
  });

  it('writes each scanned file as a separate workspace entry with source=auto', () => {
    const files: ScannedFile[] = [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude' }),
      makeFile({ relLabel: '.claude/rules/foo.md', tier: 'L2', kind: 'rule' }),
    ];
    writeEntriesToStore(store, files);
    const entries = store.getAllEntries().workspace;
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.source === 'auto')).toBe(true);
    expect(entries.every((e) => e.author === 'Event Horizon')).toBe(true);
    expect(entries.every((e) => e.authorId === 'system')).toBe(true);
    expect(entries.every((e) => e.scope === 'workspace')).toBe(true);
  });

  it('preserves tier assignment from scanned file', () => {
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude' }),
      makeFile({ relLabel: '.claude/rules/foo.md', tier: 'L2', kind: 'rule' }),
    ]);
    const entries = store.getAllEntries().workspace;
    const claudeEntry = entries.find((e) => e.key === 'auto:CLAUDE.md');
    const ruleEntry = entries.find((e) => e.key === 'auto:.claude/rules/foo.md');
    expect(claudeEntry?.tier).toBe('L1');
    expect(ruleEntry?.tier).toBe('L2');
  });

  it('does not overwrite user-authored entries with the same key', () => {
    // Simulate: user wrote an entry; scanner later tries to write the same key.
    store.write(
      'auto:CLAUDE.md',
      'user-authored content',
      'workspace',
      'human',
      'user',
      undefined, undefined, 'L0', 'user',
    );
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude', content: 'scanner content' }),
    ]);
    const entry = store.getAllEntries().workspace.find((e) => e.key === 'auto:CLAUDE.md');
    expect(entry?.value).toBe('user-authored content');
    expect(entry?.source).toBe('user');
    expect(entry?.tier).toBe('L0');
  });

  it('does not overwrite agent-authored entries with the same key', () => {
    store.write(
      'auto:CLAUDE.md',
      'agent wrote this',
      'workspace',
      'claude-code',
      'agent-42',
      undefined, undefined, 'L1', 'agent',
    );
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude', content: 'scanner tried this' }),
    ]);
    const entry = store.getAllEntries().workspace.find((e) => e.key === 'auto:CLAUDE.md');
    expect(entry?.value).toBe('agent wrote this');
    expect(entry?.source).toBe('agent');
  });

  it('overwrites its own auto entries on re-scan (content changes reflected)', () => {
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude', content: 'original' }),
    ]);
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude', content: 'updated' }),
    ]);
    const entry = store.getAllEntries().workspace.find((e) => e.key === 'auto:CLAUDE.md');
    expect(entry?.value).toBe('updated');
    expect(entry?.source).toBe('auto');
  });
});

describe('deleteScannedEntry', () => {
  it('removes an auto-seeded entry by relLabel', () => {
    const store = new SharedKnowledgeStore();
    writeEntriesToStore(store, [
      makeFile({ relLabel: 'CLAUDE.md', tier: 'L1', kind: 'claude' }),
    ]);
    expect(store.getAllEntries().workspace).toHaveLength(1);
    const deleted = deleteScannedEntry(store, 'CLAUDE.md');
    expect(deleted).toBe(true);
    expect(store.getAllEntries().workspace).toHaveLength(0);
  });

  it('returns false when the entry does not exist', () => {
    const store = new SharedKnowledgeStore();
    expect(deleteScannedEntry(store, 'nonexistent.md')).toBe(false);
  });

  it('cannot delete user-authored entries that happen to share the auto: prefix', () => {
    const store = new SharedKnowledgeStore();
    // A user entry with the auto: prefix — contrived but defensive.
    store.write(
      'auto:CLAUDE.md',
      'user content',
      'workspace',
      'human',
      'user',
      undefined, undefined, 'L1', 'user',
    );
    // deleteScannedEntry uses authorId='system'; user's authorId='user' — mismatch blocks delete.
    const deleted = deleteScannedEntry(store, 'CLAUDE.md');
    expect(deleted).toBe(false);
    expect(store.getAllEntries().workspace).toHaveLength(1);
  });
});

describe('glob constants', () => {
  it('INCLUDE_GLOB covers all expected instruction filenames', () => {
    expect(INCLUDE_GLOB).toContain('CLAUDE.md');
    expect(INCLUDE_GLOB).toContain('AGENTS.md');
    expect(INCLUDE_GLOB).toContain('.cursorrules');
    expect(INCLUDE_GLOB).toContain('copilot-instructions.md');
    expect(INCLUDE_GLOB).toContain('.claude/rules/**/*.md');
  });

  it('EXCLUDE_GLOB blocks common noise directories', () => {
    expect(EXCLUDE_GLOB).toContain('node_modules');
    expect(EXCLUDE_GLOB).toContain('dist');
    expect(EXCLUDE_GLOB).toContain('.git');
  });
});

describe('importInstructionFiles', () => {
  interface Watcher {
    folder: string;
    disposed: boolean;
    create(file: string): void;
    change(file: string): void;
    delete(file: string): void;
  }
  type Listener = (uri: { fsPath: string }) => void;

  const workspace = vscode.workspace as unknown as Record<string, unknown>;
  let previous: Record<string, unknown>;
  let root: string;
  let watchers: Watcher[];
  let registry: WindowRegistry;
  let store: SharedKnowledgeStore;
  let stop: () => void;

  const entries = (): Record<string, string> =>
    Object.fromEntries(store.getAllEntries().workspace.map((e) => [e.key, e.value]));

  async function until(expected: Record<string, string>): Promise<void> {
    await expect.poll(entries, { timeout: 5000 }).toEqual(expected);
  }

  /** A project folder with the given files. */
  function project(name: string, files: Record<string, string>): string {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), content);
    }
    return folder;
  }

  const open = (windowId: string, ...folders: string[]): void =>
    registry.set({ windowId, editorName: 'Editor', extensionVersion: '1', folders });

  const watching = (): string[] => watchers.filter((w) => !w.disposed).map((w) => w.folder).sort();

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-instructions-')));
    watchers = [];
    previous = { fs: workspace.fs, findFiles: workspace.findFiles, createFileSystemWatcher: workspace.createFileSystemWatcher };
    Object.assign(workspace, {
      fs: { readFile: (uri: { fsPath: string }) => fs.promises.readFile(uri.fsPath) },
      // Finds the two kinds of files that these tests create.
      findFiles: async (include: { base: { fsPath: string } }) =>
        (await fs.promises.readdir(include.base.fsPath, { recursive: true }))
          .filter((file) => /(CLAUDE|AGENTS)\.md$/.test(file))
          .map((file) => ({ fsPath: path.join(include.base.fsPath, file) })),
      createFileSystemWatcher: (pattern: { base: { fsPath: string } }) => {
        const listeners: Record<string, Listener> = {};
        const watcher: Watcher = {
          folder: pattern.base.fsPath,
          disposed: false,
          create: (file) => listeners.create({ fsPath: file }),
          change: (file) => listeners.change({ fsPath: file }),
          delete: (file) => listeners.delete({ fsPath: file }),
        };
        watchers.push(watcher);
        return {
          onDidCreate: (l: Listener) => { listeners.create = l; },
          onDidChange: (l: Listener) => { listeners.change = l; },
          onDidDelete: (l: Listener) => { listeners.delete = l; },
          dispose: () => { watcher.disposed = true; },
        };
      },
    });
    registry = new WindowRegistry();
    store = new SharedKnowledgeStore();
    stop = () => {};
  });

  afterEach(() => {
    stop();
    Object.assign(workspace, previous);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const start = (): void => {
    stop = importInstructionFiles(store, {
      folders: () => registry.allFolders(),
      onChange: (listener) => registry.onChange(listener),
    });
  };

  it('keeps the plain key while one folder is open', async () => {
    open('host', project('a', { 'CLAUDE.md': 'rules of a' }));
    start();
    await until({ 'auto:CLAUDE.md': 'rules of a' });
  });

  it('imports the files of all windows without one replacing another', async () => {
    const a = project('a', { 'CLAUDE.md': 'rules of a' });
    const b = project('b', { 'CLAUDE.md': 'rules of b', 'sub/AGENTS.md': 'agents of b' });
    open('host', a);
    start();
    await until({ 'auto:CLAUDE.md': 'rules of a' });

    open('replica', b);
    await until({ 'auto:a:CLAUDE.md': 'rules of a', 'auto:b:CLAUDE.md': 'rules of b', 'auto:b:sub/AGENTS.md': 'agents of b' });
    expect(watching()).toEqual([a, b]);
  });

  it('tells apart folders with the same name', async () => {
    open('host', project('one/app', { 'CLAUDE.md': 'first' }));
    open('replica', project('two/app', { 'CLAUDE.md': 'second' }));
    start();
    await expect.poll(() => Object.values(entries()).sort(), { timeout: 5000 }).toEqual(['first', 'second']);
    for (const key of Object.keys(entries())) expect(key).toMatch(/^auto:app~[0-9a-f]{6}:CLAUDE\.md$/);
  });

  it('stops watching a closed folder and keeps its entries', async () => {
    const a = project('a', { 'CLAUDE.md': 'rules of a' });
    open('host', a);
    open('replica', project('b', { 'CLAUDE.md': 'rules of b' }));
    start();
    await until({ 'auto:a:CLAUDE.md': 'rules of a', 'auto:b:CLAUDE.md': 'rules of b' });

    registry.remove('replica');
    await until({ 'auto:CLAUDE.md': 'rules of a', 'auto:b:CLAUDE.md': 'rules of b' });
    expect(watching()).toEqual([a]);
    // Each folder is watched once, also when the windows change again.
    open('second', a);
    expect(watchers).toHaveLength(2);
  });

  it('follows changes of files in the folder of another window', async () => {
    const a = project('a', { 'CLAUDE.md': 'rules of a' });
    const b = project('b', {});
    open('host', a);
    open('replica', b);
    start();
    await until({ 'auto:a:CLAUDE.md': 'rules of a' });
    const ofB = watchers.find((w) => w.folder === b)!;
    const file = path.join(b, 'CLAUDE.md');

    fs.writeFileSync(file, 'new');
    ofB.create(file);
    await until({ 'auto:a:CLAUDE.md': 'rules of a', 'auto:b:CLAUDE.md': 'new' });

    fs.rmSync(file);
    ofB.delete(file);
    await until({ 'auto:a:CLAUDE.md': 'rules of a' });

    stop();
    expect(watching()).toEqual([]);
  });
});
