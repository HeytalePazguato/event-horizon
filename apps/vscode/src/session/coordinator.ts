/**
 * Finds the role of this window. The window that has bound the port is the
 * host; every other window joins it and tries to take its place when the
 * connection ends. Nothing but the port decides, so there is never a second host.
 */
import { isNewer, type HostLink, type Position } from './hostLink';
import { PROTOCOL_VERSION, type WindowInfo } from './protocol';
import { Listeners, type ConnectResult, type ReplicaLink } from './replicaLink';
import type { SessionSnapshot, StateHub } from './stateHub';
import type { SessionStateStore } from './stateStore';

const COLLECT_MS = 200;
const RETRY_MIN_MS = 20;
const RETRY_MAX_MS = 100;
const BLOCKED_RETRY_MS = 5000;
/** For a window that answered just before, so only a very large state needs long. */
const FETCH_MS = 1000;
/** Shutting down must free the port even when a service hangs. */
const SHUTDOWN_MS = 1000;
/** About 1.5 seconds of connections that end at once. */
const MAX_FAILURES = 25;

export type SessionRole = 'starting' | 'host' | 'replica' | 'blocked';

/**
 * - `other-program`: another program has the port.
 * - `outdated`: the host speaks a newer version of the window link than this window.
 * - `incompatible-version`: the host speaks an older one.
 * - `old-version`: an Event Horizon before 3.5 has the port; its window needs a reload.
 * - `unresponsive`: whatever has the port does not answer.
 * - `error`: see `blockedDetail`.
 */
export type BlockedReason = 'other-program' | 'outdated' | 'incompatible-version' | 'old-version' | 'unresponsive' | 'error';

/** The bound port with the link whose sockets come from it. */
export interface HostPort {
  link: HostLink;
  /** Ends open connections and resolves when the port is free. */
  release(): Promise<void>;
}

export interface SessionConnection {
  link: ReplicaLink;
  result: Promise<ConnectResult>;
}

export interface HostStart {
  link: HostLink;
  /** True when the state comes from a window, false when it comes from the file or is new. */
  takeover: boolean;
  /** Aborted when the window closes during the start. */
  signal: AbortSignal;
}

export interface CoordinatorOptions {
  windowId: string;
  /** Null when the port is busy. Until `startHost` is done, agents must get 503. */
  bind(): Promise<HostPort | null>;
  /** Starts one connection with a new ReplicaLink. */
  connect(): SessionConnection;
  /** Starts the host services and accepts agents. The state is in the hub and the other windows have it. */
  startHost(start: HostStart): Promise<void> | void;
  /** Stops accepting agents, saves and stops the services. Also called after a `startHost` that failed. */
  stopHost(): Promise<void> | void;
  hub: StateHub;
  store: Pick<SessionStateStore, 'load'>;
  /** 0 to 1, like Math.random. */
  random?(): number;
  blockedRetryMs?: number;
}

/** Resolves after `ms`, or at once when aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** Waits for `work`, but at most SHUTDOWN_MS after `from`. */
async function limited(work: () => Promise<void> | void, from: Promise<void> = Promise.resolve()): Promise<void> {
  const finished = new AbortController();
  try {
    await Promise.race([work(), from.then(() => pause(SHUTDOWN_MS, finished.signal))]);
  } finally {
    finished.abort();
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class SessionCoordinator {
  private currentRole: SessionRole = 'starting';
  private reason: BlockedReason | null = null;
  private detail: string | null = null;
  private unresponsive = false;
  private editor: string | null = null;
  private port: HostPort | null = null;
  private replica: ReplicaLink | null = null;
  /** Other windows of the last session without its host; null before the first session. */
  private known: Set<string> | null = null;
  /** This window has been host or replica; a start that failed does not count. */
  private hadSession = false;
  private failures = 0;
  private abort: AbortController | null = null;
  private loop: Promise<void> = Promise.resolve();
  private readonly listeners = new Listeners<[SessionRole]>();

  constructor(private readonly options: CoordinatorOptions) {}

  get role(): SessionRole {
    return this.currentRole;
  }

  get blockedReason(): BlockedReason | null {
    return this.reason;
  }

  /** Error text for the reason `error`. */
  get blockedDetail(): string | null {
    return this.detail;
  }

  /** The joined host does not answer. Its window must recover or be closed. */
  get hostUnresponsive(): boolean {
    return this.unresponsive;
  }

  /** Editor of the host, or of the window that blocks this one, where known. */
  get hostEditorName(): string | null {
    return this.editor;
  }

  /** From binding the port until it is given back, so also during start and stop. Use it as `isHost` of the store. */
  get holdsPort(): boolean {
    return this.port !== null;
  }

  get hostLink(): HostLink | null {
    return this.port?.link ?? null;
  }

  get replicaLink(): ReplicaLink | null {
    return this.currentRole === 'replica' ? this.replica : null;
  }

  /** Called when the role, the blocked reason or `hostUnresponsive` changes. */
  onRoleChange(listener: (role: SessionRole) => void): () => void {
    return this.listeners.add(listener);
  }

  start(): void {
    if (this.abort && !this.abort.signal.aborted) return;
    const { signal } = (this.abort = new AbortController());
    // After a stop that is still running.
    this.loop = this.loop.then(() => this.run(signal));
  }

  /** Resolves when the port is free and nothing runs any more; the role is then `starting` again. */
  stop(): Promise<void> {
    this.abort?.abort();
    return this.loop;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let wait: number;
      try {
        const port = await this.options.bind();
        wait = port ? await this.lead(port, signal) : await this.follow(signal);
      } catch (err) {
        wait = this.block('error', signal, messageOf(err));
      }
      await pause(wait, signal);
    }
    this.failures = 0;
    this.show('starting');
  }

  // ── Host ──

  private async lead(port: HostPort, signal: AbortSignal): Promise<number> {
    const { link } = port;
    this.port = port;
    this.failures = 0;
    this.editor = null;
    let failure: unknown;
    let startCalled = false;
    try {
      if (!signal.aborted) this.show('starting');
      const takeover = await this.takeState(link, signal);
      if (!signal.aborted) {
        link.open();
        startCalled = true;
        // A start that hangs must not keep a closing window from freeing the port.
        await limited(() => this.options.startHost({ link, takeover, signal }), aborted(signal));
      }
      if (!signal.aborted) {
        this.hadSession = true;
        this.show('host');
        await aborted(signal);
      }
    } catch (err) {
      failure = err;
    }

    if (startCalled) {
      try {
        await limited(() => this.options.stopHost());
      } catch (err) {
        console.warn('[Event Horizon] Could not stop the host services:', err);
      }
    }
    await link.commit();
    this.known = new Set(link.copies().map((copy) => copy.windowId));
    link.close();
    // Releasing frees the port before its promise resolves, and then nothing may be written any more.
    this.port = null;
    await port.release();
    return failure === undefined ? 0 : this.block('error', signal, messageOf(failure));
  }

  /** Puts the most complete copy of the state in the hub and begins a new epoch. */
  private async takeState(link: HostLink, signal: AbortSignal): Promise<boolean> {
    const { hub, store } = this.options;
    const loading = store.load().catch((err: unknown) => {
      console.warn('[Event Horizon] Could not read the saved session state:', err);
      return null;
    });
    await this.collect(link, signal);

    let highest = hub.epoch;
    let takeover = this.hadSession;
    const see = (position: Position) => { highest = Math.max(highest, position.epoch); };
    const asked = new Set<string>();
    while (!signal.aborted) {
      const copies = link.copies();
      copies.forEach(see);
      if (copies.some((copy) => copy.epoch > 0)) takeover = true;
      // Equal copies: this window's own, then the lowest window ID.
      const [best] = copies
        .filter((copy) => !asked.has(copy.windowId) && isNewer(copy, hub))
        .sort((a, b) => b.epoch - a.epoch || b.seq - a.seq || (a.windowId < b.windowId ? -1 : 1));
      if (!best) break;
      asked.add(best.windowId);
      try {
        const snapshot = await link.fetchSnapshot(best.windowId, FETCH_MS);
        see(snapshot);
        if (isNewer(snapshot, hub)) hub.restore(snapshot);
      } catch (err) {
        console.warn('[Event Horizon] Could not take over the state of another window:', messageOf(err));
      }
    }

    const saved: SessionSnapshot | null = await loading;
    if (signal.aborted) return takeover;
    if (saved) {
      see(saved);
      // Also with other windows: the last host may have saved more than they received.
      if (isNewer(saved, hub)) hub.restore(saved);
    }
    link.copies().forEach(see);
    hub.beginEpoch(highest + 1);
    return takeover;
  }

  /** Waits until all known windows have joined, or for COLLECT_MS. */
  private collect(link: HostLink, signal: AbortSignal): Promise<void> {
    const { known } = this;
    return new Promise((resolve) => {
      const check = () => {
        // A window without a last session cannot know that it is alone.
        if (!known) return;
        const joined = new Set(link.copies().map((copy) => copy.windowId));
        if ([...known].every((id) => joined.has(id))) done();
      };
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, COLLECT_MS);
      const unsubscribe = link.onWindowChange(check);
      signal.addEventListener('abort', done);
      if (signal.aborted) done();
      else check();
    });
  }

  // ── Replica ──

  private async follow(signal: AbortSignal): Promise<number> {
    if (signal.aborted) return 0;
    const { link, result } = this.options.connect();
    this.replica = link;
    const closed = new Promise<void>((resolve) => link.onClosed(resolve));
    link.onUnresponsive((value) => this.setUnresponsive(value));
    const close = () => link.close();
    signal.addEventListener('abort', close);
    try {
      const outcome = await result;
      if (signal.aborted) return 0;
      if (outcome !== 'joined') return this.refused(outcome, link, signal);
      this.failures = 0;
      this.editor = link.host?.editorName ?? null;
      this.hadSession = true;
      this.show('replica');
      await closed;
      if (!signal.aborted) this.show('starting', null, null, this.editor);
      return this.retryDelay();
    } finally {
      signal.removeEventListener('abort', close);
      link.close();
      this.remember(link.windows, link.host);
      this.setUnresponsive(false);
      this.replica = null;
    }
  }

  private refused(outcome: Exclude<ConnectResult, 'joined'>, link: ReplicaLink, signal: AbortSignal): number {
    switch (outcome) {
      case 'incompatible': {
        const host = link.incompatibleHost;
        const reason = host && host.protocolVersion > PROTOCOL_VERSION ? 'outdated' : 'incompatible-version';
        return this.block(reason, signal, null, host?.editorName);
      }
      case 'old-version':
        return this.block('old-version', signal);
      case 'not-event-horizon':
        return this.block('other-program', signal);
      case 'unresponsive':
        this.block('unresponsive', signal, null, this.editor);
        // The attempt itself has waited long enough; a closed window should be replaced soon.
        return this.retryDelay();
      case 'unavailable':
        if (++this.failures < MAX_FAILURES) return this.retryDelay();
        return link.host
          ? this.block('error', signal, 'The connection to the host window keeps failing', link.host.editorName)
          : this.block('other-program', signal);
    }
  }

  private remember(windows: WindowInfo[], host: WindowInfo | null): void {
    if (windows.length === 0) return;
    const ids = windows.map((window) => window.windowId);
    this.known = new Set(ids.filter((id) => id !== this.options.windowId && id !== host?.windowId));
  }

  private retryDelay(): number {
    const random = this.options.random ?? Math.random;
    return RETRY_MIN_MS + random() * (RETRY_MAX_MS - RETRY_MIN_MS);
  }

  // ── Status ──

  private block(reason: BlockedReason, signal: AbortSignal, detail: string | null = null, editor?: string | null): number {
    if (!signal.aborted) this.show('blocked', reason, detail, editor ?? null);
    return this.options.blockedRetryMs ?? BLOCKED_RETRY_MS;
  }

  private show(
    role: SessionRole,
    reason: BlockedReason | null = null,
    detail: string | null = null,
    editor: string | null = role === 'replica' ? this.editor : null,
  ): void {
    const changed = role !== this.currentRole || reason !== this.reason || detail !== this.detail;
    this.currentRole = role;
    this.reason = reason;
    this.detail = detail;
    this.editor = editor;
    if (changed) this.listeners.emit(role);
  }

  private setUnresponsive(value: boolean): void {
    if (value === this.unresponsive) return;
    this.unresponsive = value;
    this.listeners.emit(this.currentRole);
  }
}
