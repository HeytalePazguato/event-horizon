import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** True when `target` is strictly inside `folder`. Both must be absolute. */
export function isInside(folder: string, target: string): boolean {
  const rel = path.relative(norm(folder), norm(target));
  // Compare whole segments: a sibling entry named `..foo` is inside, `..` / `..\x` is not.
  const escapes = rel === '..' || rel.startsWith('..' + path.sep);
  return rel !== '' && !escapes && !path.isAbsolute(rel);
}

/** The same text for every spelling of a path that Windows treats as equal. */
export const pathKey = (p: string): string => norm(path.resolve(p));

export function sameRoot(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/**
 * Real path without symlinks or short Windows names. Parts that do not exist
 * are kept as written.
 */
export function realPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

async function realDir(p: string): Promise<string | null> {
  if (!path.isAbsolute(p)) return null;
  try {
    const real = await fsp.realpath(p);
    return (await fsp.stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** A filesystem root, the home folder and its ancestors are too wide to be a project. */
function isTooWide(dir: string, home: string): boolean {
  return sameRoot(dir, path.parse(dir).root) || sameRoot(dir, home) || isInside(dir, home);
}

/** Real path of a folder that may serve as a project, or null. */
export async function realProjectDir(p: string, homeDir: string = os.homedir()): Promise<string | null> {
  const dir = await realDir(p);
  if (!dir) return null;
  const home = (await realDir(homeDir)) ?? path.resolve(homeDir);
  return isTooWide(dir, home) ? null : dir;
}

/** Nearest folder at or above `start` that has a `.git` entry, never a too wide one. */
async function findGitFolder(start: string, homeDir: string): Promise<{ folder: string; isFile: boolean } | null> {
  let folder: string | null = start;
  while (folder && (await realProjectDir(folder, homeDir))) {
    try {
      const stat = await fsp.stat(path.join(folder, '.git'));
      return { folder, isFile: stat.isFile() };
    } catch { /* no .git here */ }
    const parent: string = path.dirname(folder);
    folder = parent === folder ? null : parent;
  }
  return null;
}

/**
 * Main repository of a linked worktree. Null for anything else, including a
 * submodule (`<super>/.git/modules/<name>`) and a malformed `.git` file.
 */
async function mainRepoOf(folder: string): Promise<string | null> {
  try {
    const match = /^gitdir:(.*)/.exec(await fsp.readFile(path.join(folder, '.git'), 'utf8'));
    const target = match?.[1].trim();
    if (!target) return null;
    const gitDir = path.resolve(folder, target);
    const worktrees = path.dirname(gitDir);
    const dotGit = path.dirname(worktrees);
    if (norm(path.basename(worktrees)) !== 'worktrees' || norm(path.basename(dotGit)) !== '.git') return null;
    // A stale pointer (main repository moved or deleted) must not name a project.
    return (await realDir(gitDir)) ? path.dirname(dotGit) : null;
  } catch {
    return null;
  }
}

/** Real path of the linked git worktree that contains `cwd`, or null. */
export async function findWorktree(cwd: string, homeDir: string = os.homedir()): Promise<string | null> {
  const start = await realProjectDir(cwd, homeDir);
  if (!start) return null;
  const git = await findGitFolder(start, homeDir);
  return git?.isFile && (await mainRepoOf(git.folder)) ? git.folder : null;
}

/**
 * Project an agent works in: the deepest open folder that contains `cwd`, else
 * the nearest git repository, else `cwd`. A linked worktree counts as its main
 * repository even when the worktree itself is open, so workers in worktrees
 * keep access to their plan. The result is a real path (symlinks resolved).
 */
export async function resolveProjectRoot(
  cwd: string,
  openFolders: string[],
  homeDir: string = os.homedir(),
): Promise<string | null> {
  const real = await realProjectDir(cwd, homeDir);
  if (!real) return null;
  const git = await findGitFolder(real, homeDir);
  const main = git?.isFile ? await mainRepoOf(git.folder) : null;
  const realMain = main ? await realProjectDir(main, homeDir) : null;
  const start = realMain ?? real;

  let deepest: string | null = null;
  for (const f of openFolders) {
    const folder = await realProjectDir(f, homeDir);
    if (!folder || !(sameRoot(folder, start) || isInside(folder, start))) continue;
    if (!deepest || isInside(deepest, folder)) deepest = folder;
  }
  return deepest ?? realMain ?? git?.folder ?? start;
}

/**
 * Like `resolveProjectRoot`, also for a folder that no longer exists, such as a
 * removed worktree inside its repository. Null unless the repository or open
 * folder that contained it is still there.
 */
export async function resolveFormerRoot(
  cwd: string,
  openFolders: string[],
  homeDir: string = os.homedir(),
): Promise<string | null> {
  if (!path.isAbsolute(cwd)) return null;
  let folder = path.resolve(cwd);
  while (!(await realDir(folder)) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  const root = await resolveProjectRoot(folder, openFolders, homeDir);
  if (!root || sameRoot(folder, cwd) || openFolders.some((open) => sameRoot(realPath(open), root))) return root;
  return (await findGitFolder(root, homeDir))?.folder === root ? root : null;
}
