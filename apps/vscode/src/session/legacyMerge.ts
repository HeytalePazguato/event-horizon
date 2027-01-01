/**
 * One-time merge of the data that each editor kept for itself into the folder
 * that all windows share. Each source is merged completely or not at all, and
 * its files are only read.
 */
import * as fs from 'fs';
import * as path from 'path';
import { KnowledgeStore } from '../knowledgeStore';
import { TelemetryStore } from '../otlp/telemetryStore';
import { EventHorizonDB } from '../persistence';
import {
  addSavedKnowledge, checkRecords, collectSavedState, isObject, isText, mergeState, readLegacyState,
  type LegacyRecords, type LegacyState, type SavedState,
} from './legacyState';
import type { StateHub } from './stateHub';
import {
  completeGeneration, createGeneration, DATABASE_FILE, openGeneration, readIfPresent, removeGeneration, TELEMETRY_FILE,
  UNSAVED_FILE, useGeneration,
  writeFileAtomic, writeSnapshot, type Generation,
} from './stateStore';

// ── Source ──────────────────────────────────────────────────────────────────

/**
 * The old data of one editor as plain JSON, so that it can come from another
 * window. It contains the agents' signing token: never log it. The databases
 * have fixed names in `storageDir`, and the host reads them itself.
 */
export interface LegacySource {
  storageDir: string;
  state: SavedState;
}

export function collectLegacySource(getState: (key: string) => unknown, storageDir: string): LegacySource {
  return { storageDir, state: collectSavedState(getState) };
}

function checkSource(value: unknown, commonDir: string): LegacySource | null {
  if (!isObject(value) || !isText(value.storageDir) || !isObject(value.state)) return null;
  const { storageDir } = value;
  if (!path.isAbsolute(storageDir) || storageDir.includes('\0')) return null;
  // The shared data itself is not a source.
  const inside = path.relative(sourceId(commonDir), sourceId(storageDir));
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) return null;
  return { storageDir, state: value.state };
}

export function isMerged(generation: Generation, storageDir: string): boolean {
  return generation.mergedSources.includes(sourceId(storageDir));
}

/** All windows of one editor have the same storage folder. */
function sourceId(storageDir: string): string {
  const resolved = path.resolve(storageDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// ── Target ──────────────────────────────────────────────────────────────────

/**
 * The running session of the host. Its memory is what counts: the merge writes
 * a copy of it with the old data to a new generation, and adds the old data to
 * the memory in the same step that makes this generation the current one.
 */
export interface MergeTarget {
  /** Folder that all windows share, already opened with `openGeneration`. */
  commonDir: string;
  hub: StateHub;
  /** The open databases. Null while the host has none open; the files of the current generation are used then. */
  readonly database: EventHorizonDB | null;
  readonly telemetry: TelemetryStore | null;
  /** The merge ends without effect when this is false. */
  isHost(): boolean;
  /**
   * Called once the new generation is current and hub and databases hold the old
   * data. From now on everything must be saved to `generation.dir`. It is
   * synchronous, so that no save in between can go to the old folder. Must not throw.
   */
  onSwitch(generation: Generation): void;
}

export type MergeReport =
  | { status: 'merged'; storageDir: string; generation: Generation; addedEvents: number }
  /** Nothing was read or changed. */
  | { status: 'already-merged'; storageDir: string }
  /** The source counts as not merged, and the next call tries again. Only events may have been added already. */
  | { status: 'failed'; storageDir: string; reason: MergeFailure; message: string };

export type MergeFailure = 'invalid-source' | 'unreadable-source' | 'not-host' | 'error';

class MergeError extends Error {
  constructor(readonly reason: MergeFailure, message: string) {
    super(message);
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ── Merge ───────────────────────────────────────────────────────────────────

/** Two merges at a time would both continue the same generation. */
let queue: Promise<unknown> = Promise.resolve();

/** Never rejects; one source that fails does not affect the others. */
export function mergeLegacySource(source: LegacySource, target: MergeTarget): Promise<MergeReport> {
  const result = queue.then(() => run(source, target));
  queue = result;
  return result;
}

async function run(value: LegacySource, target: MergeTarget): Promise<MergeReport> {
  const storageDir = isObject(value) && isText(value.storageDir) ? value.storageDir : '';
  try {
    const source = checkSource(value, target.commonDir);
    if (!source) throw new MergeError('invalid-source', 'The old data has an invalid form');
    return await merge(source, target);
  } catch (err) {
    return { status: 'failed', storageDir, reason: err instanceof MergeError ? err.reason : 'error', message: messageOf(err) };
  }
}

async function merge({ storageDir, state }: LegacySource, target: MergeTarget): Promise<MergeReport> {
  const { commonDir, hub, database, telemetry } = target;
  const checkHost = (): void => {
    if (!target.isHost()) throw new MergeError('not-host', 'This window is no longer the host');
    if (target.database !== database || target.telemetry !== telemetry) {
      throw new MergeError('error', 'The databases were opened or closed during the merge');
    }
  };
  checkHost();
  const current = await openGeneration(commonDir, target.isHost);
  const id = sourceId(storageDir);
  if (isMerged(current, storageDir)) return { status: 'already-merged', storageDir };

  const open: Array<{ close(): void }> = [];
  const keep = <T extends { close(): void }>(db: T): T => {
    open.push(db);
    return db;
  };
  const release = (db: { close(): void } | null): void => {
    const index = db ? open.indexOf(db) : -1;
    if (index >= 0) open.splice(index, 1)[0].close();
  };
  let created: Omit<Generation, 'mergedSources'> | null = null;
  let switched = false;
  try {
    /** Null when there is no such file. */
    const openFile = async <T extends { close(): void }>(
      dir: string,
      name: string,
      create: (data: Uint8Array) => Promise<T>,
    ): Promise<T | null> => {
      const file = path.join(dir, name);
      try {
        const data = await readDatabase(file);
        return data && keep(await create(data));
      } catch (err) {
        throw new MergeError(dir === storageDir ? 'unreadable-source' : 'error', `${file}: ${messageOf(err)}`);
      }
    };
    const openEvents = (dir: string) => openFile(dir, DATABASE_FILE, (data) => EventHorizonDB.create(data, { verify: true }));
    const openTelemetry = async (dir: string) =>
      (await openFile(dir, TELEMETRY_FILE, (data) => TelemetryStore.create(data, { verify: true })))
        ?? keep(await TelemetryStore.create());

    const oldDatabase = await openEvents(storageDir);
    const oldTelemetry = await openTelemetry(storageDir);
    const old = readLegacyState(state);
    const records = readRecords(oldDatabase, old, path.join(storageDir, DATABASE_FILE));

    // Events are by far the most data. Their IDs make this step repeatable, so
    // a running session can take them over little by little before the switch.
    let copy = database ? null : (await openEvents(current.dir)) ?? keep(await EventHorizonDB.create());
    const addedEvents = oldDatabase ? await (database ?? copy!).copyEventsFrom(oldDatabase) : 0;
    release(oldDatabase);

    // The files: a copy of the session with the old data.
    checkHost();
    copy ??= keep(await EventHorizonDB.create(database!.exportCopy()));
    const telemetryCopy = telemetry
      ? keep(await TelemetryStore.create(telemetry.exportCopy()))
      : await openTelemetry(current.dir);
    const snapshot = hub.snapshot();
    const merged = mergeState(snapshot.slices, old, records);
    addRecords(copy, merged.records);
    telemetryCopy.mergeFrom(oldTelemetry);
    const databaseBytes = copy.save();
    release(copy);
    const telemetryBytes = telemetryCopy.save();
    release(telemetryCopy);

    checkHost();
    created = await createGeneration(commonDir);
    await writeFileAtomic(path.join(created.dir, DATABASE_FILE), databaseBytes);
    await writeFileAtomic(path.join(created.dir, TELEMETRY_FILE), telemetryBytes);
    if (!database) await copyUnsavedEvents(current.dir, created.dir);
    await writeSnapshot(created.dir, { ...snapshot, slices: { ...snapshot.slices, ...merged.slices } });
    const generation = await completeGeneration(created, [...current.mergedSources, id]);

    // The session went on meanwhile, so the old data is merged into what it
    // holds now. Nothing below waits, and the databases change only if the
    // switch succeeds.
    const live = mergeState(hub.snapshot().slices, old, records);
    const switchGeneration = (): void => {
      checkHost();
      useGeneration(commonDir, generation);
      switched = true;
    };
    const mergeTelemetry = (): void => {
      if (telemetry) telemetry.mergeFrom(oldTelemetry, switchGeneration);
      else switchGeneration();
    };
    if (database) {
      database.atomically(() => {
        addRecords(database, live.records);
        mergeTelemetry();
      });
    } else {
      mergeTelemetry();
    }
    // A new epoch makes every replica ask for a new snapshot, and one change tells them about it.
    hub.restore({ epoch: hub.epoch + 1, seq: 0, slices: live.slices });
    hub.markDirty('medals');
    target.onSwitch(generation);
    return { status: 'merged', storageDir, generation, addedEvents };
  } finally {
    for (const db of open) db.close();
    if (created && !switched) await removeGeneration(created.dir);
  }
}

/** Slices for which merging the same data twice changes nothing. */
const REPEATABLE = ['plans', 'roles', 'messages', 'profiles', 'sessions', 'medals', 'signingToken'];

/**
 * Adds plans, roles, addresses, medals and the signing token to the state at
 * once, so that agents find them while mergeLegacySource, which adds them again
 * with the rest, works on the databases for seconds.
 */
export function mergeStateFirst({ state }: LegacySource, hub: StateHub): void {
  const snapshot = hub.snapshot();
  const merged = mergeState(snapshot.slices, readLegacyState(state), { knowledge: [], sessions: [], costs: [] }).slices;
  // See the end of `merge` for the epoch.
  hub.restore({ epoch: hub.epoch + 1, seq: 0, slices: Object.fromEntries(REPEATABLE.map((id) => [id, merged[id]])) });
  hub.markDirty('medals');
}

/** An open database has them already. */
async function copyUnsavedEvents(from: string, to: string): Promise<void> {
  const events = await readIfPresent(path.join(from, UNSAVED_FILE));
  if (events) await writeFileAtomic(path.join(to, UNSAVED_FILE), events);
}

function readRecords(database: EventHorizonDB | null, state: LegacyState, file: string): LegacyRecords {
  let records: LegacyRecords = { knowledge: [], sessions: [], costs: [] };
  if (database) {
    try {
      records = checkRecords({
        knowledge: new KnowledgeStore(database).load({ includeExpired: true }),
        sessions: database.getSessions(),
        costs: database.getCostEntries(),
      });
    } catch (err) {
      throw new MergeError('unreadable-source', `${file}: ${messageOf(err)}`);
    }
  }
  return addSavedKnowledge(records, state, database !== null);
}

function addRecords(database: EventHorizonDB, records: LegacyRecords): void {
  const store = new KnowledgeStore(database);
  for (const planId of new Set(records.knowledge.map((k) => k.planId))) {
    store.importEntries(records.knowledge.filter((k) => k.planId === planId).map((k) => k.entry), planId);
  }
  database.mergeSessions(records.sessions);
  database.mergeCostEntries(records.costs);
}

// ── Reading a database file ─────────────────────────────────────────────────

const READ_ATTEMPTS = 10;
const READ_RETRY_MS = 200;
const SQLITE_MAGIC = 'SQLite format 3\0';

/**
 * A complete copy of the file, or null when it does not exist. An editor with
 * an older version may still be writing it, in place and as a whole, so a copy
 * counts only when the file did not change meanwhile and has its full length.
 */
async function readDatabase(file: string): Promise<Uint8Array | null> {
  for (let attempt = 1; ; attempt++) {
    let problem: string;
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) throw new Error('This is not a file');
      const data = await fs.promises.readFile(file);
      const after = await fs.promises.stat(file);
      if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) problem = 'The file keeps changing';
      else if (isComplete(data)) return data;
      else problem = 'The database is damaged or incomplete';
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT') return null;
      if (code !== 'EBUSY' && code !== 'EPERM') throw err;
      problem = messageOf(err);
    }
    if (attempt === READ_ATTEMPTS) throw new Error(problem);
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
  }
}

/** Compares the length with the page size and page count in the header. */
function isComplete(data: Buffer): boolean {
  if (data.length < 100 || data.toString('latin1', 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC) return false;
  const pageSize = data.readUInt16BE(16);
  return data.length === (pageSize === 1 ? 65_536 : pageSize) * data.readUInt32BE(28);
}
