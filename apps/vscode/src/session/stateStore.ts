/**
 * Atomic files in the folder that all windows share, and the saved session state.
 *
 * State and databases lie in a subfolder `generation-<n>`, and `current.json`
 * names the one in use. Merging the old data of an editor writes a complete new
 * generation and then replaces that one file, so it happens completely or not at all.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { SessionSnapshot } from './stateHub';

const STATE_FILE = 'session-state.json';
const BACKUP_FILE = 'session-state.bak.json';
/** File names within a generation. */
export const DATABASE_FILE = 'event-horizon.db';
export const TELEMETRY_FILE = 'telemetry.sqlite';
/** Events that a closing host left for the next start to add to the database. */
export const UNSAVED_FILE = 'unsaved-events.json';
const SOURCES_FILE = 'merged-sources.json';
const CURRENT_FILE = 'current.json';
const GENERATION_NAME = /^generation-([1-9]\d{0,14})$/;
const SAVE_INTERVAL_MS = 1000;
const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 20;

export async function ensureCommonFolder(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir leaves the mode of an existing folder as it is.
  await fs.promises.chmod(dir, 0o700);
}

export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
  await writeGuarded(target, data, () => true);
}

export function writeFileAtomicSync(target: string, data: string | Uint8Array): void {
  writeGuardedSync(target, data, () => true);
}

function temporaryPath(target: string): string {
  return `${target}.${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
}

/** Windows reports these while a scanner or another process has the file open. */
function isLocked(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY';
}

export function removeQuietly(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone, or renamed into place.
  }
}

/**
 * Resolves false, without touching the target, once mayWrite says no.
 * The rename is synchronous so that nothing can run between the check and it.
 */
export async function writeGuarded(
  target: string,
  data: string | Uint8Array,
  mayWrite: () => boolean,
  temporaries?: Set<string>,
): Promise<boolean> {
  if (!mayWrite()) return false;
  const temporary = temporaryPath(target);
  temporaries?.add(temporary);
  try {
    const handle = await fs.promises.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let retry = 0; ; retry++) {
      if (!mayWrite()) return false;
      try {
        fs.renameSync(temporary, target);
        return true;
      } catch (err) {
        if (!isLocked(err) || retry >= MAX_RETRIES) throw err;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retry + 1)));
      }
    }
  } finally {
    temporaries?.delete(temporary);
    removeQuietly(temporary);
  }
}

/** Like writeGuarded, for a process that may end at once. */
export function writeGuardedSync(target: string, data: string | Uint8Array, mayWrite: () => boolean): boolean {
  if (!mayWrite()) return false;
  const temporary = temporaryPath(target);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let retry = 0; ; retry++) {
      if (!mayWrite()) return false;
      try {
        fs.renameSync(temporary, target);
        return true;
      } catch (err) {
        if (!isLocked(err) || retry >= MAX_RETRIES) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_DELAY_MS * (retry + 1));
      }
    }
  } finally {
    removeQuietly(temporary);
  }
}

/** Null only when there is no such file; any other problem is an error. */
export async function readIfPresent(file: string): Promise<Buffer | null> {
  for (let retry = 0; ; retry++) {
    try {
      return await fs.promises.readFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (!isLocked(err) || retry >= MAX_RETRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retry + 1)));
    }
  }
}

const readText = async (file: string): Promise<string | null> => (await readIfPresent(file))?.toString('utf8') ?? null;

// ── Generations ─────────────────────────────────────────────────────────────

export interface Generation {
  number: number;
  /** Folder of the state file and the databases. */
  dir: string;
  /** Storage folders of the editors whose old data it contains. */
  mergedSources: string[];
}

const generationDir = (commonDir: string, number: number): string => path.join(commonDir, `generation-${number}`);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Null when the folder has no list, so it was never completed. */
async function readGeneration(commonDir: string, number: number): Promise<Generation | null> {
  const dir = generationDir(commonDir, number);
  const text = await readText(path.join(dir, SOURCES_FILE));
  if (text === null) return null;
  const sources = parseJson(text);
  if (!Array.isArray(sources) || !sources.every((s): s is string => typeof s === 'string')) {
    throw new Error(`Damaged file: ${path.join(dir, SOURCES_FILE)}`);
  }
  return { number, dir, mergedSources: sources };
}

async function generationNumbers(commonDir: string): Promise<number[]> {
  const names = await fs.promises.readdir(commonDir);
  return names.map((name) => Number(GENERATION_NAME.exec(name)?.[1] ?? 0)).filter((n) => n > 0).sort((a, b) => b - a);
}

/**
 * The generation in use; creates the first one. Removes all others, which are
 * replaced or belong to an interrupted merge. Only the host may call it. Fails
 * rather than starting with empty data when files exist but cannot be read.
 */
export async function openGeneration(commonDir: string, isHost: () => boolean): Promise<Generation> {
  const checkHost = (): void => {
    if (!isHost()) throw new Error('This window is no longer the host');
  };
  await ensureCommonFolder(commonDir);
  const numbers = await generationNumbers(commonDir);
  const pointer = await readText(path.join(commonDir, CURRENT_FILE));
  const named = pointer === null ? undefined : (parseJson(pointer) as { generation?: unknown } | null)?.generation;
  const current = typeof named === 'string' ? Number(GENERATION_NAME.exec(named)?.[1] ?? 0) : 0;

  let generation: Generation | null = null;
  if (numbers.includes(current)) {
    generation = await readGeneration(commonDir, current);
    if (!generation) throw new Error(`Missing file: ${path.join(generationDir(commonDir, current), SOURCES_FILE)}`);
  } else {
    // The pointer is missing or damaged, so the newest complete folder counts.
    for (const number of numbers) {
      generation = await readGeneration(commonDir, number);
      if (generation) break;
    }
    checkHost();
    generation ??= await completeGeneration(await createGeneration(commonDir), []);
    checkHost();
    useGeneration(commonDir, generation);
  }

  for (const number of numbers) {
    if (number === generation.number) continue;
    checkHost();
    await removeGeneration(generationDir(commonDir, number));
  }
  for (const name of await fs.promises.readdir(commonDir)) {
    if (name.startsWith(`${CURRENT_FILE}.`) && name.endsWith('.tmp')) removeQuietly(path.join(commonDir, name));
  }
  return generation;
}

/** An empty folder for the next generation. It counts only after completeGeneration and useGeneration. */
export async function createGeneration(commonDir: string): Promise<Omit<Generation, 'mergedSources'>> {
  const [highest = 0] = await generationNumbers(commonDir);
  const dir = generationDir(commonDir, highest + 1);
  await fs.promises.mkdir(dir, { mode: 0o700 });
  return { number: highest + 1, dir };
}

/** Call it after all other files of the generation are written. */
export async function completeGeneration(
  created: Omit<Generation, 'mergedSources'>,
  mergedSources: string[],
): Promise<Generation> {
  await writeFileAtomic(path.join(created.dir, SOURCES_FILE), JSON.stringify(mergedSources));
  return { ...created, mergedSources };
}

/** Synchronous, so nothing can run between the caller's last check and the switch. */
export function useGeneration(commonDir: string, { dir }: Generation): void {
  writeFileAtomicSync(path.join(commonDir, CURRENT_FILE), JSON.stringify({ generation: path.basename(dir) }));
}

/** Best effort: the next openGeneration tries again. */
export async function removeGeneration(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
}

export async function writeSnapshot(dir: string, snapshot: SessionSnapshot): Promise<void> {
  await writeFileAtomic(path.join(dir, STATE_FILE), JSON.stringify(snapshot));
}

// ── Session state ───────────────────────────────────────────────────────────

function parseSnapshot(text: string): SessionSnapshot | null {
  const value = parseJson(text);
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const isCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!isObject(value) || !isCount(value.epoch) || !isCount(value.seq) || !isObject(value.slices)) return null;
  return value as unknown as SessionSnapshot;
}

export class SessionStateStore {
  private dir: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: (() => SessionSnapshot) | undefined;
  private saving = false;
  private lastSave = -Infinity;
  /** Raised by flushSync; a scheduled save that started earlier must not overwrite it. */
  private flushes = 0;
  private temporaries = new Set<string>();

  /**
   * `folder` is a function when the folder can change while this window is not
   * the host; `load` calls it each time. Nothing is saved before it has answered.
   */
  constructor(private readonly folder: string | (() => Promise<string>), private readonly isHost: () => boolean) {
    if (typeof folder === 'string') this.dir = folder;
  }

  /**
   * Continues in another folder, which already holds a state. A save that is
   * running ends without writing there, because its state is older.
   */
  moveTo(dir: string): void {
    this.flushes++;
    this.dir = dir;
  }

  /** The saved state, the backup when the main file is missing or damaged, or null. */
  async load(): Promise<SessionSnapshot | null> {
    if (typeof this.folder === 'function') {
      this.dir = null;
      this.dir = await this.folder();
    }
    const dir = this.dir!;
    if (this.isHost()) await this.removeLeftovers(dir);
    for (const name of [STATE_FILE, BACKUP_FILE]) {
      const text = await readText(path.join(dir, name)).catch(() => null);
      const snapshot = text === null ? null : parseSnapshot(text);
      if (snapshot) return snapshot;
    }
    return null;
  }

  /** Saves at most once per second; only the latest getSnapshot is used. */
  scheduleSave(getSnapshot: () => SessionSnapshot): void {
    this.pending = getSnapshot;
    this.arm();
  }

  /** Saves at once and drops any scheduled or running save. */
  flushSync(snapshot: SessionSnapshot): void {
    this.flushes++;
    this.pending = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // The process may exit before a running save gets to clean up.
    for (const temporary of this.temporaries) removeQuietly(temporary);

    const { dir } = this;
    const mayWrite = () => this.isHost();
    if (dir === null || !mayWrite()) return;
    const data = JSON.stringify(snapshot);
    const previous = this.previousVersion(dir);
    if (previous !== null) writeGuardedSync(path.join(dir, BACKUP_FILE), previous, mayWrite);
    writeGuardedSync(path.join(dir, STATE_FILE), data, mayWrite);
  }

  private arm(): void {
    if (this.timer || this.saving || !this.pending) return;
    const wait = Math.max(0, this.lastSave + SAVE_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => void this.save(), wait);
  }

  private async save(): Promise<void> {
    this.timer = undefined;
    const getSnapshot = this.pending;
    const { dir } = this;
    this.pending = undefined;
    if (!getSnapshot || dir === null || !this.isHost()) return;

    this.saving = true;
    this.lastSave = Date.now();
    const flushes = this.flushes;
    const mayWrite = () => flushes === this.flushes && this.isHost();
    try {
      const data = JSON.stringify(getSnapshot());
      const previous = this.previousVersion(dir);
      if (previous !== null) {
        await writeGuarded(path.join(dir, BACKUP_FILE), previous, mayWrite, this.temporaries);
      }
      await writeGuarded(path.join(dir, STATE_FILE), data, mayWrite, this.temporaries);
    } catch (err) {
      if (mayWrite()) console.warn('[Event Horizon] Could not save the session state:', err);
    } finally {
      this.saving = false;
      this.arm();
    }
  }

  /**
   * The main file if it is good enough to become the backup; a damaged one must
   * not replace a good backup. Read synchronously: on Windows a handle that stays
   * open across event loop turns would make a flushSync rename fail.
   */
  private previousVersion(dir: string): string | null {
    try {
      const text = fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
      return parseSnapshot(text) ? text : null;
    } catch {
      return null;
    }
  }

  /** Temporary files of a window that died during a save. */
  private async removeLeftovers(dir: string): Promise<void> {
    const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      const ours = [STATE_FILE, BACKUP_FILE, DATABASE_FILE, TELEMETRY_FILE, UNSAVED_FILE].some((file) => name.startsWith(`${file}.`));
      const temporary = path.join(dir, name);
      if (ours && name.endsWith('.tmp') && !this.temporaries.has(temporary)) removeQuietly(temporary);
    }
  }
}
