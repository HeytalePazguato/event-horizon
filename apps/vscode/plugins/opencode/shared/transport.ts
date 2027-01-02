// Shared transport for the OpenCode plugins (v1 and v2).
// The token stays in the private folder of Event Horizon and is read for every
// request, so a new one needs no restart of OpenCode.
// No subprocesses: the token must never reach the process table via argv.

import { EH_PORT } from '../../../src/port';

const BASE_URL = `http://127.0.0.1:${EH_PORT}`;
const TIMEOUT_MS = 2000;

function headers(): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!modules) return result;
  const [fs, os, path] = modules;
  try {
    // Written by src/hookScripts.ts.
    const config = fs.readFileSync(path.join(os.homedir(), '.event-horizon', 'eh-curl.conf'), 'utf8');
    const bearer = config.match(/^header = "Authorization: (.*)"$/m)?.[1];
    if (bearer) result.Authorization = bearer.replace(/\\(.)/g, '$1');
  } catch {
    // Without the file the server refuses the request.
  }
  return result;
}

export type EventExtra = Record<string, unknown>;

interface Report {
  id: string;
  time: number;
  body: string;
}

let lastTime = 0;

function createReport(eventName: string, extra?: EventExtra): Report {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const id = c?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}0000`;
  // Stored reports are delivered in the order of their times, so no two are equal.
  lastTime = Math.max(Date.now(), lastTime + 1);
  return { id, time: lastTime, body: JSON.stringify({ event: eventName, ...extra }) };
}

/**
 * Resolves false when the report should be stored: nobody answered in time, or
 * the server is not ready (503) or busy (429). Any other refusal would only be
 * repeated.
 */
async function post(report: Report, keepalive = false): Promise<boolean> {
  // No await once they are loaded: a request during shutdown must start at once.
  if (!modules) await loading;
  try {
    const resp = await fetch(`${BASE_URL}/opencode`, {
      method: 'POST',
      headers: { ...headers(), 'X-EH-Report-Id': report.id },
      body: report.body,
      keepalive,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return resp.status !== 503 && resp.status !== 429;
  } catch {
    return false;
  }
}

/**
 * Heartbeats matter only now, and the server ignores streamed text. Storing
 * them would fill the outbox while no window is open. A question delivered
 * later would show an agent as waiting that has long gone on.
 */
function isWorthStoring(eventName: string, extra?: EventExtra): boolean {
  const payload = extra?.payload as { heartbeat?: unknown; properties?: { part?: { type?: unknown } } } | undefined;
  if (payload?.heartbeat === true || eventName.endsWith('.delta') || eventName.endsWith('.asked')) return false;
  const part = payload?.properties?.part?.type;
  return eventName !== 'message.part.updated' || part === 'subtask' || part === 'tool';
}

/** Fire-and-forget event post. */
export function send(eventName: string, extra?: EventExtra): void {
  const report = createReport(eventName, extra);
  void post(report).then((taken) => {
    if (!taken && isWorthStoring(eventName, extra)) store(report);
  });
}

const sentFinal = new Set<string>();

/**
 * Event post for shutdown: keepalive lets the request outlive the process
 * teardown. The process may end before the answer, so the report is stored
 * first; the server recognises the ID if both arrive.
 */
export function sendFinal(eventName: string, extra?: EventExtra): void {
  const report = createReport(eventName, extra);
  // Several exit signals may follow each other, and `beforeExit` repeats after every request.
  if (sentFinal.has(report.body)) return;
  sentFinal.add(report.body);
  const file = store(report);
  void post(report, true).then((taken) => {
    if (taken && file) remove(file);
  });
}

// ── Outbox (see src/hookOutbox.ts) ──

type Modules = [typeof import('node:fs'), typeof import('node:os'), typeof import('node:path')];
let modules: Modules | undefined;
// Loaded at once because storing during shutdown must not wait for anything.
const loading = Promise.all([import('node:fs'), import('node:os'), import('node:path')]).then(
  (loaded) => { modules = loaded; },
  () => { /* without file access there is no token, and nothing is stored */ },
);

// The same limits as in src/hookOutbox.ts, whose Node imports must stay out of this bundle.
const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_BYTES = 50 * 1024 * 1024;
const PRUNE_EVERY = 50;
let stored = 0;

/** Returns the path of the complete file, or null. */
function store(report: Report): string | null {
  if (!modules) return null;
  const [fs, os, path] = modules;
  const dir = path.join(os.homedir(), '.event-horizon', 'outbox');
  const temporary = path.join(dir, `${report.id}.tmp`);
  const file = path.join(dir, `${report.time}-${report.id}.opencode.json`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, report.body, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
    if (++stored % PRUNE_EVERY === 0) prune(dir);
    return file;
  } catch {
    remove(temporary);
    return null;
  }
}

/** Deletes old reports, and the oldest ones above the size limit. */
function prune(dir: string): void {
  const [fs, , path] = modules!;
  let bytes = 0;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().reverse()) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    bytes += stat?.size ?? 0;
    if (stat && (bytes > OUTBOX_MAX_BYTES || Date.now() - stat.mtimeMs > OUTBOX_MAX_AGE_MS)) remove(file);
  }
}

function remove(file: string): void {
  try {
    modules?.[0].unlinkSync(file);
  } catch {
    // already gone
  }
}

/** Throws if another agent holds the lock; network errors are ignored (EH may not be running). */
export async function checkLock(filePath: string, agentId: string, agentName: string): Promise<void> {
  if (!modules) await loading;
  try {
    const resp = await fetch(`${BASE_URL}/lock`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ action: 'check', filePath, agentId, agentName }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (resp.status === 409) {
      const data = (await resp.json()) as { owner?: string };
      throw new Error(
        '[Event Horizon file lock] BLOCKED: ' + filePath + ' is locked by ' + (data.owner || 'another agent') +
        ' who is actively editing it. You MUST NOT write to this file by ANY means — no Write, no Edit, no Bash echo/cat/sed, no workarounds. The lock will release automatically when they finish (within 30 seconds of their last write). Work on OTHER files first, then retry this file later.',
      );
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('is locked by')) throw e;
    // Ignore network errors — Event Horizon might not be running
  }
}

export async function releaseLock(filePath: string, agentId: string): Promise<void> {
  if (!modules) await loading;
  try {
    await fetch(`${BASE_URL}/lock`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ action: 'release', filePath, agentId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // ignore
  }
}

/**
 * Six random hex characters for a session id. Uniqueness only, not a secret,
 * but the runtime's crypto generator is the right primitive (Node and Bun both
 * provide it); the clock is a fallback for an environment without it.
 */
export function randomSuffix(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const uuid = c?.randomUUID?.();
  return uuid ? uuid.replace(/-/g, '').slice(0, 6) : (Date.now() % 1_000_000).toString(36);
}
