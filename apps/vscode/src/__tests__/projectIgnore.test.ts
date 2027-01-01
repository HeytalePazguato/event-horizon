import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectIgnore } from '../projectIgnore';

let dir: string;
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-ignore-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function project(name: string, gitignore?: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  if (gitignore !== undefined) fs.writeFileSync(path.join(root, '.gitignore'), gitignore);
  return root;
}

describe('createProjectIgnore', () => {
  it('applies the rules of the project that contains the file', () => {
    const a = project('a', 'private/\n');
    const b = project('b', '*.local\n');
    const isIgnored = createProjectIgnore(() => [a, b]);
    expect(isIgnored(path.join(a, 'private', 'x.ts'))).toBe(true);
    expect(isIgnored(path.join(b, 'private', 'x.ts'))).toBe(false);
    expect(isIgnored(path.join(b, 'x.local'))).toBe(true);
    expect(isIgnored(path.join(a, 'x.local'))).toBe(false);
  });

  it('applies the rules of the repository when only a part of it, or nothing, is open', () => {
    const repo = project('repo', '*.local\n');
    fs.mkdirSync(path.join(repo, '.git'));
    const part = project('repo/part', '*.tmp\n');
    for (const folders of [[part], []]) expect(createProjectIgnore(() => folders)(path.join(part, 'x.local'))).toBe(true);
    expect(createProjectIgnore(() => [part])(path.join(part, 'x.tmp'))).toBe(true);
  });

  it('takes every file as ignored when the rules cannot be used', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const large = project('large', 'x'.repeat(1_048_577));
    const folder = project('folder');
    fs.mkdirSync(path.join(folder, '.gitignore'));
    for (const root of [large, folder]) {
      const isIgnored = createProjectIgnore(() => [root]);
      expect(isIgnored(path.join(root, 'a.ts'))).toBe(true);
      expect(isIgnored(path.join(root, 'b.ts'))).toBe(true);
    }
    expect(warn).toHaveBeenCalledTimes(2);
    const allowed = project('allowed', `*.local\n#${'x'.repeat(1_000_000)}`);
    expect(createProjectIgnore(() => [allowed])(path.join(allowed, 'a.ts'))).toBe(false);
    warn.mockRestore();
  });

  it('follows changes of the folders and of the rules', () => {
    const a = project('a');
    const folders: string[] = [];
    const isIgnored = createProjectIgnore(() => folders);
    const file = path.join(a, 'x.local');
    fs.writeFileSync(path.join(a, '.gitignore'), '*.local\n');
    expect(isIgnored(file)).toBe(false);
    folders.push(a);
    expect(isIgnored(file)).toBe(true);
    fs.writeFileSync(path.join(a, '.gitignore'), '');
    fs.utimesSync(path.join(a, '.gitignore'), 1, 1);
    expect(isIgnored(file)).toBe(false);
  });
});
