/**
 * The open graph databases, one per project, each in `<project>/.eh/graph.db`.
 *
 * Only the user lets a graph be created:
 *   - `attachIfExists(root)` opens a graph that an earlier build has saved. It
 *     creates nothing: no `.eh/` folder, no `.gitignore`, no empty database.
 *   - `openForBuild(root)` creates these files. Only the tool `eh_build_graph`
 *     gets here, which the skill `/eh:optimize-context` calls.
 *
 * sql.js keeps a whole database in memory. A graph is therefore opened when it
 * is first needed and closed when nobody has used it for a while. There is no
 * other limit: of ten open projects, those used in the last minutes are in memory.
 */

import * as fs from 'fs';
import * as path from 'path';
import { readRegularFile } from '../boundedFile.js';
import { DatabaseFile } from '../databaseFile.js';
import { pathKey, realPath } from '../projectRoot.js';
import { ProjectGraphDB } from './projectGraphDb.js';
import type { ProjectGraphStore } from './store.js';

const GRAPH_FILE = 'graph.db';
const MAX_GRAPH_BYTES = 200 * 1024 * 1024;
const MAX_GITIGNORE_BYTES = 1_048_576;
const OLD_GITIGNORE = '*.db\n*.db-shm\n*.db-wal\n';
const GITIGNORE_CONTENT = `${OLD_GITIGNORE}*.tmp\n`;

export interface GraphLifecycleOptions {
  /** False while another window opens the graphs. */
  mayOpen?(): boolean;
  /** Asked directly before a file is replaced. */
  mayWrite?(): boolean;
  /** Called with each graph that was read from disk or built, before others use it. */
  onOpen?(root: string, store: ProjectGraphStore): void;
  now?(): number;
}

interface OpenGraph {
  root: string;
  db: ProjectGraphDB;
  file: DatabaseFile;
  usedAt: number;
  /** Work in progress, which must not lose its database to `closeIdle`. */
  users: number;
  /** False during a build. The file then keeps the previous graph. */
  complete: boolean;
  closed: AbortController;
}

type Opening = Promise<ProjectGraphStore | null>;

/** A path as key, the same for symlinks and short names. */
const keyOf = (root: string): string => pathKey(realPath(root));

/** Writes of a window that died during a save. */
async function removeLeftovers(folder: string): Promise<void> {
  const names = await fs.promises.readdir(folder).catch(() => [] as string[]);
  for (const name of names) {
    if (name.startsWith(`${GRAPH_FILE}.`) && name.endsWith('.tmp')) await fs.promises.rm(path.join(folder, name), { force: true }).catch(() => {});
  }
}

export class ProjectGraphLifecycle {
  private readonly graphs = new Map<string, OpenGraph>();
  private readonly openings = new Map<string, Opening>();
  /** The last build or update of each project, for the next one to wait for. */
  private readonly writers = new Map<string, Promise<void>>();
  /** Files that could not be read, to report each one once. */
  private readonly unreadable = new Set<string>();
  private readonly listeners: Array<(root: string) => void> = [];
  private readonly mayOpen: () => boolean;
  private readonly mayWrite: () => boolean;
  private readonly onOpen: (root: string, store: ProjectGraphStore) => void;
  private readonly now: () => number;

  constructor({ mayOpen = () => true, mayWrite = () => true, onOpen = () => {}, now = Date.now }: GraphLifecycleOptions = {}) {
    this.mayOpen = mayOpen;
    this.mayWrite = mayWrite;
    this.onOpen = onOpen;
    this.now = now;
  }

  /** Reports a project whose graph has other content: after a build, also a failed one. Opening and closing change nothing. */
  onDataChange(listener: (root: string) => void): void {
    this.listeners.push(listener);
  }

  /** The graph if it is open. Counts as use. */
  getStore(root: string): ProjectGraphStore | null {
    const graph = this.graphs.get(keyOf(root));
    if (!graph) return null;
    graph.usedAt = this.now();
    return graph.db.getStore();
  }

  openRoots(): string[] {
    return [...this.graphs.values()].map((graph) => graph.root);
  }

  /** Opens the saved graph of a project. Null if there is none or it cannot be read. */
  async attachIfExists(root: string): Opening {
    const open = this.getStore(root);
    if (open || !this.mayOpen()) return open;
    const key = keyOf(root);
    let opening = this.openings.get(key);
    if (!opening) {
      // `load` checks that it is still registered, which close and build end.
      const own: Opening = this.load(root, () => this.openings.get(key) === own).finally(() => {
        if (this.openings.get(key) === own) this.openings.delete(key);
      });
      this.openings.set(key, own);
      opening = own;
    }
    return (await opening) ?? this.getStore(root);
  }

  /** Opens a new, empty graph. The saved one is replaced at the next save. */
  async openForBuild(root: string): Promise<ProjectGraphStore> {
    const ended = (): Error => new Error('This window does not run the shared session any more.');
    if (!this.mayOpen()) throw ended();
    const folder = path.join(realPath(root), '.eh');
    await fs.promises.mkdir(folder, { recursive: true });
    const gitignore = path.join(folder, '.gitignore');
    const ignored = await readRegularFile(gitignore, MAX_GITIGNORE_BYTES);
    if (!ignored || ignored.toString('utf8') === OLD_GITIGNORE) await fs.promises.writeFile(gitignore, GITIGNORE_CONTENT, 'utf8');
    const db = await ProjectGraphDB.create();
    if (!this.mayOpen()) {
      db.close();
      throw ended();
    }
    this.close(root);
    this.unreadable.delete(keyOf(root));
    return this.add(root, db).db.getStore();
  }

  /**
   * Replaces the graph of a project by what `fill` writes. If that fails or the
   * graph is closed meanwhile, the previous graph stays.
   */
  build<T>(root: string, fill: (store: ProjectGraphStore, closed: AbortSignal) => Promise<T>): Promise<T> {
    return this.inOrder(root, async () => {
      await this.openForBuild(root);
      const graph = this.graphs.get(keyOf(root));
      if (!graph) throw new Error('The project graph was closed.');
      graph.complete = false;
      try {
        const result = await this.hold(graph, fill);
        graph.closed.signal.throwIfAborted();
        this.onOpen(graph.root, graph.db.getStore());
        graph.complete = true;
        this.flush(root);
        return result;
      } catch (err) {
        if (graph.closed.signal.aborted) throw graph.closed.signal.reason;
        this.close(root);
        throw err;
      } finally {
        if (this.mayOpen()) this.emit(graph.root);
      }
    });
  }

  /** Runs longer work on the saved graph, after earlier builds and updates of the same project. Null if there is no graph. */
  update<T>(root: string, work: (store: ProjectGraphStore, closed: AbortSignal) => Promise<T>): Promise<T | null> {
    return this.inOrder(root, async () => {
      await this.attachIfExists(root);
      const graph = this.graphs.get(keyOf(root));
      return graph ? this.hold(graph, work) : null;
    });
  }

  /** Saves and closes a graph, and ends the work on it. All of that is done when it returns. */
  close(root: string, mayWrite: (file: DatabaseFile) => boolean = () => true): void {
    const key = keyOf(root);
    this.openings.delete(key);
    const graph = this.graphs.get(key);
    if (!graph) return;
    this.graphs.delete(key);
    graph.closed.abort(new Error('The scan was ended because the project graph was closed. Start a new scan with eh_build_graph.'));
    try {
      graph.file.close(graph.complete && mayWrite(graph.file));
    } catch (err) {
      // Also closed then, or a project on a read-only disk would stay in memory.
      console.warn(`[Event Horizon] Could not save the project graph of ${graph.root}:`, err);
    }
    graph.db.close();
  }

  closeIdle(maxIdleMs = 600_000): void {
    for (const graph of [...this.graphs.values()]) {
      if (graph.users === 0 && this.now() - graph.usedAt >= maxIdleMs) this.close(graph.root);
    }
  }

  /** Without the last save of a graph that `mayWrite` refuses. Its file then lacks the changes since the save before. */
  closeAll(mayWrite?: (file: DatabaseFile) => boolean): void {
    this.openings.clear();
    for (const graph of [...this.graphs.values()]) this.close(graph.root, mayWrite);
  }

  /** Saves changed graphs in the background. */
  save(): void {
    for (const graph of this.graphs.values()) graph.file.save();
  }

  /** Saves the graph of one project, or all, before it returns. */
  flush(root?: string): void {
    const key = root === undefined ? null : keyOf(root);
    for (const [id, graph] of this.graphs) {
      if (key !== null && id !== key) continue;
      try {
        graph.file.saveNow();
      } catch (err) {
        console.warn(`[Event Horizon] Could not save the project graph of ${graph.root}:`, err);
      }
    }
  }

  private async load(root: string, isWanted: () => boolean): Opening {
    const file = path.join(realPath(root), '.eh', GRAPH_FILE);
    const key = keyOf(root);
    try {
      const data = await readRegularFile(file, MAX_GRAPH_BYTES);
      if (!data || !isWanted()) return null;
      if (data.byteLength === 0) throw new Error('The file is empty');
      await removeLeftovers(path.dirname(file));
      const db = await ProjectGraphDB.create(data);
      if (!isWanted() || !this.mayOpen()) {
        db.close();
        return null;
      }
      this.unreadable.delete(key);
      const graph = this.add(root, db);
      this.onOpen(graph.root, db.getStore());
      return db.getStore();
    } catch (err) {
      if (!this.unreadable.has(key)) console.error(`[Event Horizon] Could not read ${file}. Run /eh:optimize-context to build the graph again:`, err);
      this.unreadable.add(key);
      return null;
    }
  }

  private add(root: string, db: ProjectGraphDB): OpenGraph {
    const real = realPath(root);
    const graph: OpenGraph = {
      root: real,
      db,
      file: new DatabaseFile(path.join(real, '.eh', GRAPH_FILE), {
        flush: () => {},
        isDirty: () => graph.complete && db.isDirty(),
        save: () => db.save(),
        sizeBytes: () => db.sizeBytes(),
      }, this.mayWrite),
      usedAt: this.now(),
      users: 0,
      complete: true,
      closed: new AbortController(),
    };
    this.graphs.set(keyOf(real), graph);
    return graph;
  }

  private async hold<T>(graph: OpenGraph, work: (store: ProjectGraphStore, closed: AbortSignal) => Promise<T>): Promise<T> {
    graph.users++;
    try {
      return await work(graph.db.getStore(), graph.closed.signal);
    } finally {
      graph.users--;
      graph.usedAt = this.now();
    }
  }

  private inOrder<T>(root: string, work: () => Promise<T>): Promise<T> {
    const key = keyOf(root);
    const result = (this.writers.get(key) ?? Promise.resolve()).then(work);
    const settled: Promise<void> = result.then(() => {}, () => {}).then(() => {
      if (this.writers.get(key) === settled) this.writers.delete(key);
    });
    this.writers.set(key, settled);
    return result;
  }

  private emit(root: string): void {
    for (const listener of this.listeners) listener(root);
  }
}
