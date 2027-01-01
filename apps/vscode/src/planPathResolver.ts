import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readRegularFile, RefusedFileError, requireRegularFile } from './boundedFile.js';
import { findWorktree, isInside, realPath, realProjectDir, sameRoot } from './projectRoot.js';
import { writeGuarded } from './session/stateStore.js';

export const MAX_PLAN_FILE_BYTES = 1_048_576;

export type PlanPathResult = { ok: true; absPath: string } | { ok: false; error: string };

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a user-supplied plan path to a real absolute path contained in a
 * workspace folder, the agent's project or the agent's git worktree. Symlinks
 * are resolved before the containment check.
 */
export async function resolvePlanPath(
  input: string,
  workspaceFolders: string[],
  agent?: { cwd: string; projectRoot: string },
  homeDir?: string,
): Promise<PlanPathResult> {
  if (!input || !input.trim()) return { ok: false, error: 'Plan path is empty' };

  // The agent states its own folders, so a filesystem root or the home folder gives no access.
  const agentCwd = agent ? await realProjectDir(agent.cwd, homeDir) : null;
  const agentRoot = agent ? await realProjectDir(agent.projectRoot, homeDir) : null;
  const worktree = agentCwd ? await findWorktree(agentCwd, homeDir) : null;
  const agentBases = [agentCwd, agentRoot].filter((f): f is string => f !== null);

  if (agentBases.length === 0 && (!workspaceFolders || workspaceFolders.length === 0)) {
    return { ok: false, error: 'No workspace folders are open; cannot resolve plan path' };
  }
  if (path.extname(input).toLowerCase() !== '.md') {
    return { ok: false, error: 'Plan file must have a .md extension' };
  }

  let candidates: string[];
  if (path.isAbsolute(input)) {
    candidates = [path.normalize(input)];
  } else {
    candidates = [...agentBases, ...workspaceFolders].map((f) => path.resolve(f, input));
  }

  let found: string | null = null;
  for (const c of candidates) {
    if (await exists(c)) { found = c; break; }
  }
  if (!found) return { ok: false, error: `Plan file not found: ${input}` };

  let realFile: string;
  try {
    realFile = await fsp.realpath(found);
  } catch {
    return { ok: false, error: `Plan file not found: ${input}` };
  }

  let contained = false;
  const agentAllowed = [agentRoot, worktree].filter((f): f is string => f !== null);
  for (const f of [...workspaceFolders, ...agentAllowed]) {
    try {
      const realFolder = await fsp.realpath(f);
      if (isInside(realFolder, realFile)) { contained = true; break; }
    } catch { /* unreadable folder — skip */ }
  }
  if (!contained) {
    const scope = agent ? 'the workspace folders and your project' : 'the workspace folders';
    return { ok: false, error: `Plan path is outside ${scope}` };
  }

  if (path.extname(realFile).toLowerCase() !== '.md') {
    return { ok: false, error: 'Plan file must have a .md extension (symlink target is not .md)' };
  }

  let stat;
  try {
    stat = await fsp.stat(realFile);
  } catch {
    return { ok: false, error: `Plan file not found: ${input}` };
  }
  if (!stat.isFile()) return { ok: false, error: 'Plan path is not a regular file' };
  if (stat.size > MAX_PLAN_FILE_BYTES) {
    return { ok: false, error: `Plan file too large (${stat.size} bytes; max ${MAX_PLAN_FILE_BYTES})` };
  }

  return { ok: true, absPath: realFile };
}

/**
 * `resolvePlanPath` returned a real path. If the path has another real path now,
 * the file or a folder above it was replaced by a link, which may lead anywhere.
 */
function requireNoLink(absPath: string): void {
  if (!sameRoot(realPath(absPath), absPath)) throw new RefusedFileError(`Plan file was replaced by a link: ${absPath}`);
}

/** Read a plan file by the path from resolvePlanPath. RefusedFileError if it is not that file any more. */
export async function readPlanFile(absPath: string): Promise<string> {
  requireNoLink(absPath);
  const data = await readRegularFile(absPath, MAX_PLAN_FILE_BYTES);
  if (!data) throw new RefusedFileError(`Plan file not found: ${absPath}`);
  // Again, because the file can be replaced between the check and the reading.
  requireNoLink(absPath);
  return data.toString('utf8');
}

/** Replace the content of a plan file in one step, with the same checks as readPlanFile. */
export async function writePlanFile(absPath: string, text: string): Promise<void> {
  const check = (): fs.Stats => {
    requireNoLink(absPath);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (!stat) throw new RefusedFileError(`Plan file not found: ${absPath}`);
    requireRegularFile(absPath, stat, MAX_PLAN_FILE_BYTES);
    return stat;
  };
  check();
  // The rename would also replace a file that is read-only.
  await fsp.access(absPath, fs.constants.W_OK);
  const temporaries = new Set<string>();
  await writeGuarded(absPath, text, () => {
    const { mode } = check();
    // The new file takes the place of the old one, so it also gets its permissions.
    for (const temporary of temporaries) fs.chmodSync(temporary, mode & 0o777);
    return true;
  }, temporaries);
}
