/**
 * Atomic files in the folder that all windows share, and the saved session state.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { SessionSnapshot } from './stateHub';

const STATE_FILE = 'session-state.json';
const BACKUP_FILE = 'session-state.bak.json';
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

function removeQuietly(file: string): void {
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
async function writeGuarded(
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

function writeGuardedSync(target: string, data: string | Uint8Array, mayWrite: () => boolean): boolean {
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

function parseSnapshot(text: string): SessionSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const isCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!isObject(value) || !isCount(value.epoch) || !isCount(value.seq) || !isObject(value.slices)) return null;
  return value as unknown as SessionSnapshot;
}

export class SessionStateStore {
  private readonly file: string;
  private readonly backup: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: (() => SessionSnapshot) | undefined;
  private saving = false;
  private lastSave = -Infinity;
  /** Raised by flushSync; a scheduled save that started earlier must not overwrite it. */
  private flushes = 0;
  private temporaries = new Set<string>();

  constructor(private readonly dir: string, private readonly isHost: () => boolean) {
    this.file = path.join(dir, STATE_FILE);
    this.backup = path.join(dir, BACKUP_FILE);
  }

  /** The saved state, the backup when the main file is missing or damaged, or null. */
  async load(): Promise<SessionSnapshot | null> {
    if (this.isHost()) await this.removeLeftovers();
    for (const file of [this.file, this.backup]) {
      const text = await this.read(file);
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

    const data = JSON.stringify(snapshot);
    const mayWrite = () => this.isHost();
    if (!mayWrite()) return;
    const previous = this.previousVersion();
    if (previous !== null) writeGuardedSync(this.backup, previous, mayWrite);
    writeGuardedSync(this.file, data, mayWrite);
  }

  private arm(): void {
    if (this.timer || this.saving || !this.pending) return;
    const wait = Math.max(0, this.lastSave + SAVE_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => void this.save(), wait);
  }

  private async save(): Promise<void> {
    this.timer = undefined;
    const getSnapshot = this.pending;
    this.pending = undefined;
    if (!getSnapshot || !this.isHost()) return;

    this.saving = true;
    this.lastSave = Date.now();
    const flushes = this.flushes;
    const mayWrite = () => flushes === this.flushes && this.isHost();
    try {
      const data = JSON.stringify(getSnapshot());
      const previous = this.previousVersion();
      if (previous !== null) {
        await writeGuarded(this.backup, previous, mayWrite, this.temporaries);
      }
      await writeGuarded(this.file, data, mayWrite, this.temporaries);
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
  private previousVersion(): string | null {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      return parseSnapshot(text) ? text : null;
    } catch {
      return null;
    }
  }

  private async read(file: string): Promise<string | null> {
    for (let retry = 0; ; retry++) {
      try {
        return await fs.promises.readFile(file, 'utf8');
      } catch (err) {
        if (!isLocked(err) || retry >= MAX_RETRIES) return null;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retry + 1)));
      }
    }
  }

  /** Temporary files of a window that died during a save. */
  private async removeLeftovers(): Promise<void> {
    const names = await fs.promises.readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      const ours = name.startsWith(`${STATE_FILE}.`) || name.startsWith(`${BACKUP_FILE}.`);
      const temporary = path.join(this.dir, name);
      if (ours && name.endsWith('.tmp') && !this.temporaries.has(temporary)) removeQuietly(temporary);
    }
  }
}
