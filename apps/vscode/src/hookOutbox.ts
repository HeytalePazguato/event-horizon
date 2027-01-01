/**
 * Reports that hooks could not deliver. A hook writes each one to
 * `outbox/<time in ms>-<id>.<route>.json`; the window that serves the agents
 * reads them back in time order.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Server routes whose payloads may be stored. Requests that need an answer are not among them. */
export const REPORT_ROUTES = ['claude', 'cursor', 'copilot', 'opencode'] as const;
export type ReportRoute = (typeof REPORT_ROUTES)[number];

export const REPORT_ID = /^[A-Za-z0-9-]{8,64}$/;
const REPORT_FILE = new RegExp(`^(\\d{13})-([A-Za-z0-9-]{8,64})\\.(${REPORT_ROUTES.join('|')})\\.json$`);

/** The hook scripts and the OpenCode plugin apply the same limits while no window is open. */
export const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_MAX_BYTES = 50 * 1024 * 1024;
const BAD_MAX_BYTES = 5 * 1024 * 1024;
const REPORT_MAX_BYTES = 16 * 1024 * 1024;
/** A hook finishes its file within seconds, so an older one belongs to a hook that was killed. */
const TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000;
const STAT_BATCH = 64;
const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 20;

export const outboxDir = (commonDir: string): string => path.join(commonDir, 'outbox');

/** `reportedAt` is the time at which the hook made the report. */
export type DeliverReport = (route: string, id: string, payload: unknown, reportedAt: number) => Promise<void>;

interface StoredFile {
  name: string;
  time: number;
  size: number;
}

const running = new Map<string, Promise<unknown>>();

/**
 * Delivers the stored reports in `dir` (see `outboxDir`) in time order, deletes
 * each one afterwards and resolves with their number. Calls for the same folder
 * run one after the other. A delivery that fails ends the run: its report and
 * all later ones stay for the next call, so the order is kept.
 */
export function drainOutbox(dir: string, deliver: DeliverReport): Promise<number> {
  const folder = path.resolve(dir);
  const run = (running.get(folder) ?? Promise.resolve()).then(() => drain(folder, deliver));
  const settled: Promise<unknown> = run
    .catch(() => {})
    .then(() => { if (running.get(folder) === settled) running.delete(folder); });
  running.set(folder, settled);
  return run;
}

async function drain(dir: string, deliver: DeliverReport): Promise<number> {
  if (!(await isRealFolder(dir))) return 0;
  const reports = await takeStock(dir);
  await prune(path.join(dir, 'bad'));

  let delivered = 0;
  for (const { name } of reports) {
    const file = path.join(dir, name);
    const [, time, id, route] = REPORT_FILE.exec(name)!;
    let text: string | null;
    try {
      text = await readReport(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[Event Horizon] Could not read a stored hook report:', err);
      }
      continue;
    }
    const payload = text === null ? null : parsePayload(text);
    if (!payload) {
      await moveToBad(dir, name);
      continue;
    }
    try {
      await deliver(route, id, payload, Number(time));
    } catch (err) {
      console.warn('[Event Horizon] Could not deliver a stored hook report; trying again later:', err);
      break;
    }
    delivered++;
    await remove(file);
  }
  return delivered;
}

/** Sorts out foreign files, applies the limits and returns the rest, oldest first. */
async function takeStock(dir: string): Promise<StoredFile[]> {
  const now = Date.now();
  const reports: StoredFile[] = [];
  for (const { name, stat } of await listFiles(dir)) {
    const match = REPORT_FILE.exec(name);
    if (match && stat.isFile()) {
      reports.push({ name, time: Number(match[1]), size: stat.size });
    } else if (name.endsWith('.tmp') && stat.isFile()) {
      if (now - stat.mtimeMs > TEMPORARY_MAX_AGE_MS) await remove(path.join(dir, name));
    } else if (name.endsWith('.json') && !stat.isDirectory()) {
      await moveToBad(dir, name);
    }
  }
  return applyLimits(dir, reports, OUTBOX_MAX_BYTES, now);
}

/** Limits a folder whose files may have any name. */
async function prune(dir: string): Promise<void> {
  if (!(await isRealFolder(dir))) return;
  const files = (await listFiles(dir)).filter(({ stat }) => !stat.isDirectory());
  const stored = files.map(({ name, stat }) => ({ name, time: stat.mtimeMs, size: stat.size }));
  await applyLimits(dir, stored, BAD_MAX_BYTES, Date.now());
}

/** Deletes files that are too old, then the oldest until the rest fits. */
async function applyLimits(dir: string, files: StoredFile[], maxBytes: number, now: number): Promise<StoredFile[]> {
  // Names of one script continue the time in microseconds, so they order reports of the same millisecond.
  files.sort((a, b) => a.time - b.time || (a.name < b.name ? -1 : 1));
  const kept: StoredFile[] = [];
  let bytes = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (bytes > maxBytes || now - file.time > OUTBOX_MAX_AGE_MS) {
      bytes -= file.size;
      await remove(path.join(dir, file.name));
    } else {
      kept.push(file);
    }
  }
  return kept;
}

/** The entries themselves: links are never followed. */
async function listFiles(dir: string): Promise<Array<{ name: string; stat: fs.Stats }>> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  const files: Array<{ name: string; stat: fs.Stats }> = [];
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    await Promise.all(names.slice(i, i + STAT_BATCH).map(async (name) => {
      const stat = await fs.promises.lstat(path.join(dir, name)).catch(() => null);
      if (stat) files.push({ name, stat });
    }));
  }
  return files;
}

async function isRealFolder(dir: string): Promise<boolean> {
  const stat = await fs.promises.lstat(dir).catch(() => null);
  return stat?.isDirectory() ?? false;
}

/** Null when the file is not an acceptable report. */
function readReport(file: string): Promise<string | null> {
  return retryLocked(async () => {
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    // O_NOFOLLOW does not exist on Windows; there the check above must do.
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      return stat.isFile() && stat.size <= REPORT_MAX_BYTES ? await handle.readFile('utf8') : null;
    } finally {
      await handle.close();
    }
  });
}

function parsePayload(text: string): object | null {
  try {
    const payload: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

async function moveToBad(dir: string, name: string): Promise<void> {
  const bad = path.join(dir, 'bad');
  try {
    await fs.promises.mkdir(bad, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    if (!(await isRealFolder(bad))) throw new Error(`${bad} is not a folder`);
    await retryLocked(() => fs.promises.rename(path.join(dir, name), path.join(bad, name)));
  } catch (err) {
    console.warn('[Event Horizon] Could not move a damaged hook report:', err);
  }
}

async function remove(file: string): Promise<void> {
  try {
    await retryLocked(() => fs.promises.unlink(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    // It is delivered again next time; the server recognises the ID.
    console.warn('[Event Horizon] Could not delete a hook report:', err);
  }
}

/** Windows reports these codes while a scanner has the file open. */
async function retryLocked<T>(action: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await action();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || retry >= MAX_RETRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retry + 1)));
    }
  }
}
