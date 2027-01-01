import * as fs from 'fs';
import * as path from 'path';
import { isInside, realPath } from './projectRoot';
import { createGitignoreMatcher } from './secretScanner';

/** The nearest git repository above a file, or null. */
function repositoryOf(file: string): string | null {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Tells whether the `.gitignore` of a file's project covers it. The project is
 * each open folder that contains the file, and its git repository.
 */
export function createProjectIgnore(folders: () => string[]): (file: string) => boolean {
  const matchers = new Map<string, { mtimeMs: number; isIgnored: (file: string) => boolean }>();

  function isIgnoredBy(root: string, file: string): boolean {
    const gitignore = path.join(root, '.gitignore');
    const mtimeMs = fs.statSync(gitignore, { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs === undefined) return false;
    let matcher = matchers.get(root);
    if (matcher?.mtimeMs !== mtimeMs) {
      matcher = { mtimeMs, isIgnored: createGitignoreMatcher(fs.readFileSync(gitignore, 'utf8'), root) };
      matchers.set(root, matcher);
    }
    return matcher.isIgnored(file);
  }

  return (file) => {
    const real = realPath(file);
    return [file, real].some((spelling) => {
      const repository = repositoryOf(spelling);
      const open = folders().flatMap((folder) => [folder, realPath(folder)]).filter((folder) => isInside(folder, spelling));
      return [...new Set([...open, ...(repository ? [repository] : [])])].some((root) => isIgnoredBy(root, spelling));
    });
  };
}
