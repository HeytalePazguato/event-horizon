/**
 * The user's own files that the setup changes, such as ~/.claude/settings.json.
 * They contain the agents' token or other secrets, so only the user may read them.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { writeFileAtomic } from './session/stateStore.js';

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Null when the file is missing or contains no JSON. Any other problem is an
 * error: a file can be replaced without the right to read it, and the caller
 * would replace the user's settings by an empty file with its own additions.
 */
export async function readJsonFile<T>(file: string): Promise<T | null> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Where a write to `file` ends, also when the last link points to a file that does not exist yet. */
async function followLinks(file: string): Promise<string> {
  try {
    return await fsp.realpath(file);
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  const link = await fsp.readlink(file).catch(() => null);
  return link === null ? file : followLinks(path.resolve(await fsp.realpath(path.dirname(file)), link));
}

/**
 * Atomic, and readable only by the user. Keeps a stricter mode, and a symbolic
 * link: people keep their settings in another folder and link to them.
 */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  const target = await followLinks(file);
  const mode = await fsp.stat(target).then((stat) => stat.mode & 0o600, () => 0o600);
  await writeFileAtomic(target, content);
  if (mode !== 0o600) await fsp.chmod(target, mode);
}

/** Corrects a file that needs no new content. Earlier versions made theirs readable for everybody. */
export async function makePrivate(file: string): Promise<void> {
  try {
    const { mode } = await fsp.stat(file);
    if (mode & 0o177) await fsp.chmod(file, mode & 0o600);
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
}
