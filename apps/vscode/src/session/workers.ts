/**
 * Workers of all windows. A terminal belongs to the window that opened it and
 * ends with it; the host keeps the list and asks the other windows to open,
 * stop and show workers. Each window reports what really runs there, so the
 * list is right again after every change of the host.
 */
import { resolveProjectRoot } from '../projectRoot';
import type { SpawnOpts, SpawnRegistry, SpawnRequest, SpawnResult, StopResult, WorkerReport, WorkerWindows } from '../spawnRegistry';
import type { ReplicaLink } from './replicaLink';
import type { WindowRegistry } from './windowRegistry';

const REPORT = 'workers.report';
const SPAWN = 'workers.spawn';
const STOP = 'workers.stop';
const SHOW = 'workers.show';

/** A window that reconnects within this time keeps its workers, and its folders count until then. */
export const RETURN_MS = 10_000;
/** How long a new host lets agents wait for the reports of the joined windows. */
const REPORT_MS = 250;
/** By then an answer has left, after at most two waits for the other windows. */
const ANSWER_MS = 1000;
/** How long an agent may take to repeat a call that failed with the last host. */
const REPEAT_MS = 60_000;

/** The functions of SharedSession that reach other windows. */
export interface WindowRequests {
  handle(method: string, run: (params: unknown, windowId: string) => unknown): void;
  handleInWindow(method: string, run: (params: unknown) => unknown): void;
  requestWindow(windowId: string, method: string, params: unknown): Promise<unknown>;
}

export interface SessionWorkersOptions {
  windowId: string;
  workers: SpawnRegistry;
  windows: WindowRegistry;
  requests: WindowRequests;
  returnMs?: number;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The known fields of a request from another window, if they have the right type. */
function spawnOptsFrom(value: unknown): SpawnOpts {
  const from = (value ?? {}) as Record<string, unknown>;
  const text = (key: string): string | undefined => (typeof from[key] === 'string' ? from[key] : undefined);
  const prompt = text('prompt');
  if (prompt === undefined) throw new Error('The request for a worker has no prompt.');
  const { id, key } = (from.request ?? {}) as Partial<SpawnRequest>;
  return {
    prompt,
    role: text('role'),
    cwd: text('cwd'),
    model: text('model'),
    planId: text('planId'),
    taskId: text('taskId'),
    isolation: from.isolation === 'worktree' || from.isolation === 'none' ? from.isolation : undefined,
    interactive: from.interactive === true,
    spawnedBy: text('spawnedBy'),
    request: typeof id === 'string' && typeof key === 'string' ? { id, key } : undefined,
  };
}

export class SessionWorkers implements WorkerWindows {
  readonly windowId: string;
  private readonly workers: SpawnRegistry;
  private readonly windows: WindowRegistry;
  private readonly requests: WindowRequests;
  private readonly returnMs: number;
  private leading = false;
  private host: Pick<ReplicaLink, 'request'> | null = null;
  /** Reports that came before this window had the state. */
  private readonly early = new Map<string, WorkerReport>();
  private readonly reported = new Set<string>();
  /** Ends the wait for reports when none is missing, or at once. */
  private onReport: (force?: boolean) => void = () => {};
  /** Requests that this host has sent and that are not finished. */
  private readonly inFlight = new Set<string>();
  private readonly unanswered = new Map<string, { windowId: string; key: string }>();
  /** Workers of windows that have left, until they count as ended. */
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor({ windowId, workers, windows, requests, returnMs = RETURN_MS }: SessionWorkersOptions) {
    this.windowId = windowId;
    this.workers = workers;
    this.windows = windows;
    this.requests = requests;
    this.returnMs = returnMs;
    requests.handle(REPORT, (report, from) => this.receive(from, report as WorkerReport));
    requests.handleInWindow(SPAWN, (params) => {
      const { type, opts } = params as { type: string; opts: unknown };
      return workers.open(type, spawnOptsFrom(opts));
    });
    requests.handleInWindow(STOP, (agentId) => workers.stopHere(agentId as string));
    requests.handleInWindow(SHOW, (params) => {
      const { agentId, preserveFocus } = params as { agentId: string; preserveFocus: boolean };
      return workers.showHere(agentId, preserveFocus);
    });
    windows.onChange(() => { if (this.leading) this.checkWindows(); });
    workers.setWindows(this);
  }

  // ── Any window ──

  get keepsList(): boolean {
    return this.leading;
  }

  /** This window has joined a host. Between two hosts nothing needs to be sent: the next one gets everything here. */
  follow(link: Pick<ReplicaLink, 'request'>): void {
    this.endLead();
    this.host = link;
    this.report();
  }

  report(): void {
    this.host?.request(REPORT, this.workers.localReport()).catch(() => { /* the connection has ended */ });
  }

  // ── Host ──

  /**
   * From now on this window keeps the list. Call it when the shared state is
   * complete and the services can hear about ended workers. Resolves when all
   * joined windows have reported, or after a short time.
   */
  async lead(): Promise<void> {
    this.stopTimers();
    this.host = null;
    this.leading = true;
    for (const { windowId, request } of this.workers.getSpawnedAgents().values()) {
      if (windowId && request) this.noteUnanswered(windowId, request);
    }
    this.receive(this.windowId, this.workers.localReport());
    for (const [windowId, report] of this.early) if (this.isOpen(windowId)) this.receive(windowId, report);
    this.early.clear();
    this.checkWindows();

    const isMissing = (): boolean => this.windows.all().some((window) => !this.reported.has(window.windowId));
    if (!isMissing()) return;
    await new Promise<void>((resolve) => {
      this.onReport = (force) => { if (force || !isMissing()) resolve(); };
      this.after(REPORT_MS, resolve);
    });
  }

  endLead(): void {
    this.leading = false;
    this.stopTimers();
    this.early.clear();
  }

  async windowFor(cwd: string | undefined): Promise<string> {
    if (!cwd) return this.windowId;
    const direct = this.windows.windowForPath(cwd);
    if (direct) return direct.windowId;
    // A git worktree next to the open folder of its project.
    const root = await resolveProjectRoot(cwd, this.windows.allFolders());
    return (root && this.windows.windowForPath(root)?.windowId) || this.windowId;
  }

  takeUnanswered(key: string): { windowId: string; id: string } | null {
    for (const [id, request] of this.unanswered) {
      if (request.key !== key || !this.isOpen(request.windowId)) continue;
      this.unanswered.delete(id);
      return { windowId: request.windowId, id };
    }
    return null;
  }

  async open(windowId: string, type: string, opts: SpawnOpts): Promise<SpawnResult> {
    const request = opts.request!;
    this.inFlight.add(request.id);
    try {
      const result = await this.requests.requestWindow(windowId, SPAWN, { type, opts }) as SpawnResult;
      this.after(ANSWER_MS, () => this.forgetRequest(request.id));
      return result;
    } catch (err) {
      this.inFlight.delete(request.id);
      this.noteUnanswered(windowId, request);
      const message = `The window of this project did not open the worker: ${messageOf(err)}. Repeat the same call; a worker that was opened anyway is not started twice.`;
      return { agentId: '', type, status: 'error', message };
    } finally {
      this.inFlight.delete(request.id);
    }
  }

  async stop(windowId: string, agentId: string): Promise<StopResult> {
    try {
      return await this.requests.requestWindow(windowId, STOP, agentId) as StopResult;
    } catch (err) {
      return { stopped: false, message: `Agent ${agentId} was not stopped, because its window does not answer: ${messageOf(err)}. Try again in a few seconds.` };
    }
  }

  async show(windowId: string, agentId: string, preserveFocus: boolean): Promise<boolean> {
    return await this.requests.requestWindow(windowId, SHOW, { agentId, preserveFocus }) as boolean;
  }

  private receive(windowId: string, report: WorkerReport): void {
    if (!this.leading) {
      this.early.set(windowId, report);
      return;
    }
    const known = this.workers.getSpawnedAgents();
    const running = new Map(report.workers);
    for (const [agentId, info] of known) {
      if (info.windowId === windowId && !running.has(agentId)) {
        this.stay(agentId);
        this.workers.end(agentId, 'process-exit');
      }
    }
    for (const [agentId, info] of running) {
      this.stay(agentId);
      const { windowLeftAt: _, ...record } = known.get(agentId) ?? info;
      this.workers.adopt(agentId, { ...record, windowId });
      // Nobody was told about a worker that is not in the shared state.
      if (!known.has(agentId) && info.request) this.noteUnanswered(windowId, info.request);
    }
    for (const request of report.opening) this.noteUnanswered(windowId, request);
    this.reported.add(windowId);
    this.onReport();
  }

  private isOpen(windowId: string | undefined): boolean {
    return this.windows.all().some((window) => window.windowId === windowId);
  }

  /** The time of leaving is part of the shared state, so the next host goes on counting from it. */
  private checkWindows(): void {
    for (const [agentId, info] of this.workers.getSpawnedAgents()) {
      const { windowId, windowLeftAt = Date.now() } = info;
      if (this.isOpen(windowId) || this.leaving.has(agentId)) continue;
      this.workers.adopt(agentId, { ...info, windowLeftAt });
      const rest = Math.min(Math.max(windowLeftAt + this.returnMs - Date.now(), 0), this.returnMs);
      this.leaving.set(agentId, setTimeout(() => {
        this.leaving.delete(agentId);
        if (!this.isOpen(windowId)) this.workers.end(agentId, 'window-closed');
      }, rest));
    }
  }

  private stay(agentId: string): void {
    clearTimeout(this.leaving.get(agentId));
    this.leaving.delete(agentId);
  }

  private noteUnanswered(windowId: string, { id, key }: SpawnRequest): void {
    if (this.inFlight.has(id) || this.unanswered.has(id)) return;
    this.unanswered.set(id, { windowId, key });
    this.after(REPEAT_MS, () => {
      if (this.unanswered.delete(id)) this.forgetRequest(id);
    });
  }

  private forgetRequest(id: string): void {
    for (const [agentId, info] of this.workers.getSpawnedAgents()) {
      if (info.request?.id !== id) continue;
      const { request: _, ...record } = info;
      this.workers.adopt(agentId, record);
    }
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }

  private stopTimers(): void {
    for (const timer of [...this.timers, ...this.leaving.values()]) clearTimeout(timer);
    this.timers.clear();
    this.leaving.clear();
    this.unanswered.clear();
    this.inFlight.clear();
    this.reported.clear();
    this.onReport(true);
    this.onReport = () => {};
  }
}
