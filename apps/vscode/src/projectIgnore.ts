import * as fs from 'fs';
import * as path from 'path';
import { readRegularFileSync } from './boundedFile';
import { isInside, realPath } from './projectRoot';
import { createGitignoreMatcher } from './secretScanner';

const MAX_GITIGNORE_BYTES = 1_048_576;

/** The nearest git repository above a file, or null. */
function repositoryOf(file: string): string | null {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** What a `.gitignore` covers: everything if it cannot be used, because its rules then cannot be followed. */
function readMatcher(gitignore: string, root: string): (file: string) => boolean {
  try {
    return createGitignoreMatcher(readRegularFileSync(gitignore, MAX_GITIGNORE_BYTES)?.toString('utf8') ?? '', root);
  } catch (err) {
    console.warn(`[Event Horizon] Could not use ${gitignore}. All files of this folder count as ignored:`, err);
    return () => true;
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
      matcher = { mtimeMs, isIgnored: readMatcher(gitignore, root) };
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
