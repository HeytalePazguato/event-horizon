import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveProjectRoot, findWorktree, sameRoot } from '../projectRoot';

let root: string;
let home: string;

const dir = (...parts: string[]): string => {
  const p = path.join(root, ...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
};
const gitFile = (folder: string, content: string): void => {
  fs.writeFileSync(path.join(folder, '.git'), content);
};
const find = (cwd: string, open: string[] = []) => resolveProjectRoot(cwd, open, home);

beforeAll(async () => {
  root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'project-root-')));
  home = dir('users', 'me');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveProjectRoot', () => {
  it('returns the deepest open folder that contains cwd', async () => {
    const parent = dir('open', 'parent');
    const child = dir('open', 'parent', 'child');
    const cwd = dir('open', 'parent', 'child', 'src');
    expect(await find(cwd, [child, parent])).toBe(child);
    expect(await find(cwd, [parent, child])).toBe(child);
    expect(await find(child, [child])).toBe(child);
  });

  it('does not treat a folder with a common name prefix as containing cwd', async () => {
    const proj = dir('prefix', 'proj');
    const proj2 = dir('prefix', 'proj2');
    expect(await find(proj2, [proj])).toBe(proj2);
  });

  it('returns the nearest ancestor with .git', async () => {
    dir('repo', '.git');
    const cwd = dir('repo', 'packages', 'core');
    expect(await find(cwd)).toBe(path.join(root, 'repo'));
  });

  it('returns cwd when nothing else matches', async () => {
    const cwd = dir('plain', 'folder');
    expect(await find(cwd)).toBe(cwd);
  });

  it.each(['absolute', 'relative'])('returns the main repository for a worktree (%s gitdir)', async (kind) => {
    const main = dir(`wt-${kind}`, 'main');
    const gitDir = dir(`wt-${kind}`, 'main', '.git', 'worktrees', 'feature');
    const tree = dir(`wt-${kind}`, 'feature');
    gitFile(tree, `gitdir: ${kind === 'absolute' ? gitDir : path.relative(tree, gitDir)}\n`);
    const cwd = dir(`wt-${kind}`, 'feature', 'src');
    expect(await find(cwd)).toBe(main);
    expect(await findWorktree(cwd, home)).toBe(tree);
  });

  it('returns the main repository even when the worktree itself is open', async () => {
    const main = dir('wt-open', 'main');
    const gitDir = dir('wt-open', 'main', '.git', 'worktrees', 'feature');
    const tree = dir('wt-open', 'feature');
    gitFile(tree, `gitdir: ${gitDir}\n`);
    expect(await resolveProjectRoot(tree, [tree], home)).toBe(main);
    expect(await resolveProjectRoot(tree, [tree, main], home)).toBe(main);
  });

  it('treats a submodule as its own project', async () => {
    dir('super', '.git', 'modules', 'lib');
    const sub = dir('super', 'lib');
    gitFile(sub, 'gitdir: ../.git/modules/lib\n');
    expect(await find(sub)).toBe(sub);
    expect(await findWorktree(sub, home)).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['no gitdir line', 'garbage'],
    ['empty target', 'gitdir:   \n'],
    ['NUL in target', 'gitdir: a\0b/.git/worktrees/x\n'],
    ['stale target', 'gitdir: ../gone/.git/worktrees/x\n'],
  ])('does not throw on a malformed .git file (%s)', async (name, content) => {
    const folder = dir('bad', name);
    gitFile(folder, content);
    expect(await find(folder)).toBe(folder);
    expect(await findWorktree(folder, home)).toBeNull();
  });

  it('refuses relative, missing and file paths', async () => {
    const file = path.join(dir('files'), 'a.txt');
    fs.writeFileSync(file, 'x');
    expect(await find('.')).toBeNull();
    expect(await find(path.join(root, 'nope'))).toBeNull();
    expect(await find(file)).toBeNull();
  });

  it('refuses a filesystem root, the home folder and its ancestors', async () => {
    const users = path.join(root, 'users');
    for (const cwd of [path.parse(root).root, home, users, root]) {
      expect(await find(cwd, [cwd])).toBeNull();
    }
  });

  it('never returns an open folder that is the home folder or an ancestor of it', async () => {
    const cwd = dir('users', 'me', 'notes');
    expect(await find(cwd, [home, path.join(root, 'users'), root])).toBe(cwd);
  });

  it('ignores a .git in the home folder', async () => {
    dir('users', 'me', '.git');
    const cwd = dir('users', 'me', 'scratch');
    expect(await find(cwd)).toBe(cwd);
  });

  it('keeps the worktree when its main repository is the home folder', async () => {
    dir('users', 'me', '.git', 'worktrees', 'dots');
    const tree = dir('dots');
    gitFile(tree, `gitdir: ${path.join(home, '.git', 'worktrees', 'dots')}\n`);
    expect(await find(tree)).toBe(tree);
  });
});

describe('sameRoot', () => {
  it('ignores trailing separators', () => {
    expect(sameRoot(home, home + path.sep)).toBe(true);
    expect(sameRoot(home, home + '2')).toBe(false);
  });

  it('ignores case only on Windows', () => {
    expect(sameRoot(home, home.toUpperCase())).toBe(process.platform === 'win32');
  });
});
