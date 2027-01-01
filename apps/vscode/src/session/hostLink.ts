/**
 * Host side of the window link: admits replicas, sends them the state and
 * every change, and waits for their confirmation.
 */
import type { Duplex } from 'stream';
import type { ServerOptions, WebSocket } from 'ws';
import { PROTOCOL_VERSION, parseLinkMessage, type LinkMessage, type RejectReason, type WindowInfo } from './protocol';
import { DEFAULT_TIMING, LinkChannel, Listeners, MAX_MESSAGE, SNAPSHOT_METHOD, type LinkTiming } from './replicaLink';
import type { SessionSnapshot, StateChange, StateHub } from './stateHub';
import { createNonce, createProof, verifyProof } from './windowKey';

/** Options for the WebSocketServer whose sockets go to `HostLink.accept`. */
export const LINK_SERVER_OPTIONS: ServerOptions = {
  noServer: true,
  perMessageDeflate: false,
  maxPayload: MAX_MESSAGE,
};

/** Further connections are refused while so many have not proved that they know the key. */
const MAX_UNPROVEN = 32;
const COMMIT_MS = 250;
/** A replica that is still busy with its snapshot has this long to confirm it. */
const SNAPSHOT_MS = 10_000;
const FLUSH_MS = 50;
/** Without replicas, changes are numbered only for the saved state. */
const FLUSH_ALONE_MS = 500;

export interface Position {
  epoch: number;
  seq: number;
}

/** Copy of the state that a joined window had when it connected. */
export interface ReplicaCopy extends Position {
  windowId: string;
}

export interface HostLinkOptions {
  hub: StateHub;
  key: Buffer;
  /** This window. */
  window: WindowInfo;
  timing?: Partial<LinkTiming> & { snapshotMs?: number };
}

interface Waiter {
  target: Position;
  done(): void;
}

interface Replica {
  channel: LinkChannel;
  window: WindowInfo;
  /** State the window had when it connected. */
  initial: Position;
  /** Last snapshot sent; changes follow from there. Null until the state is ready. */
  base: Position | null;
  /** It has had a snapshot, so messages that belong to the state make sense to it. */
  hasState: boolean;
  confirmed: Position | null;
  /** Runs while the last snapshot is not confirmed. */
  snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  waiters: Set<Waiter>;
}

export const isNewer = (a: Position, b: Position): boolean =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.seq > b.seq);

const isPosition = (v: Partial<Position>): boolean =>
  [v.epoch, v.seq].every((n) => Number.isSafeInteger(n) && (n as number) >= 0);

/** Protocol version of a `hello`, read before anything else: other versions may have other fields. */
function helloVersion(raw: string): unknown {
  try {
    const message = JSON.parse(raw) as { type?: unknown; protocolVersion?: unknown } | null;
    return message?.type === 'hello' ? message.protocolVersion : undefined;
  } catch {
    return undefined;
  }
}

export class HostLink {
  private readonly hub: StateHub;
  private readonly key: Buffer;
  private readonly timing: LinkTiming & { snapshotMs: number };
  private window: WindowInfo;
  private readonly channels = new Set<LinkChannel>();
  private readonly replicas = new Map<string, Replica>();
  private readonly handlers = new Map<string, (params: unknown, windowId: string) => unknown>();
  private readonly messages = new Listeners<[string, LinkMessage]>();
  private readonly windowListeners = new Listeners<[string, WindowInfo | null]>();
  private readonly stopListening: () => void;
  private flushTimer: ReturnType<typeof setInterval> | undefined;
  private lastFlush = 0;
  private runningCommit: Promise<void> | null = null;
  private nextCommit: Promise<void> | null = null;
  private opened = false;
  private closed = false;

  constructor(options: HostLinkOptions) {
    this.hub = options.hub;
    this.key = options.key;
    this.window = options.window;
    this.timing = { ...DEFAULT_TIMING, snapshotMs: SNAPSHOT_MS, ...options.timing };
    this.stopListening = this.hub.onFlush((changes) => this.sendChanges(changes));
  }

  /**
   * Takes a socket of a server with LINK_SERVER_OPTIONS. `connection` is the
   * raw connection from the server's `upgrade` event.
   */
  accept(socket: WebSocket, connection: Duplex): void {
    if ([...this.channels].filter((c) => !c.isTrusted).length >= MAX_UNPROVEN) {
      socket.on('error', () => { /* it is ending anyway */ });
      socket.terminate();
      return;
    }
    const nonce = createNonce();
    let hello: Extract<LinkMessage, { type: 'hello' }> | undefined;
    let replica: Replica | undefined;

    const channel = new LinkChannel(socket, {
      message: (raw) => {
        if (replica) {
          const message = parseLinkMessage(raw);
          if (message) this.receive(replica, message);
          return;
        }
        if (!hello) {
          const version = helloVersion(raw);
          if (typeof version === 'number' && version !== PROTOCOL_VERSION) return reject('incompatible-version');
        }
        const message = parseLinkMessage(raw);
        if (!hello && message?.type === 'hello' && message.window.windowId !== this.window.windowId) {
          hello = message;
          channel.send({ type: 'challenge', nonce, proof: createProof(this.key, 'host', nonce, hello.nonce) });
        } else if (hello && !channel.isTrusted && message?.type === 'proof') {
          if (!verifyProof(this.key, message.proof, 'replica', hello.nonce, nonce)) return reject('bad-proof');
          channel.trust();
          channel.startPings(this.timing.pingMs);
          channel.send({ type: 'welcome', window: this.window });
        } else if (hello && channel.isTrusted && message?.type === 'windowInfo' && this.isOwnInfo(message.windows, hello.window)) {
          clearTimeout(timer);
          replica = {
            channel,
            window: message.windows[0],
            initial: { epoch: hello.lastEpoch, seq: hello.lastSeq },
            base: null,
            hasState: false,
            confirmed: null,
            snapshotTimer: undefined,
            waiters: new Set(),
          };
          this.join(replica);
        } else {
          reject('bad-message');
        }
      },
      closed: () => {
        clearTimeout(timer);
        this.channels.delete(channel);
        if (replica) this.leave(replica);
      },
      unresponsive: (value) => {
        if (value) channel.terminate();
      },
    });
    const reject = (reason: RejectReason): void => {
      clearTimeout(timer);
      const { editorName } = this.window;
      channel.send({ type: 'reject', reason, protocolVersion: PROTOCOL_VERSION, editorName });
      channel.close();
    };
    const timer = setTimeout(() => reject('timeout'), this.timing.handshakeMs);
    this.channels.add(channel);
    channel.limitUntilTrusted(connection);
    if (this.closed) channel.terminate();
  }

  /**
   * The hub now holds the session's state: sends it to all joined windows and
   * to those that join later. Until then windows join but get no state.
   */
  open(): void {
    if (this.opened || this.closed) return;
    this.opened = true;
    for (const replica of [...this.replicas.values()]) this.sendSnapshot(replica);
    this.flushTimer = setInterval(() => {
      if (!this.hub.hasPending()) return;
      if (this.replicas.size === 0 && Date.now() - this.lastFlush < FLUSH_ALONE_MS) return;
      this.flush();
    }, FLUSH_MS);
  }

  /** All windows of the session, this one first. */
  windows(): WindowInfo[] {
    return [this.window, ...[...this.replicas.values()].map((r) => r.window)];
  }

  /** What the joined windows had when they connected. */
  copies(): ReplicaCopy[] {
    return [...this.replicas.values()].map((r) => ({ windowId: r.window.windowId, ...r.initial }));
  }

  /** The state of a joined window. */
  async fetchSnapshot(windowId: string, timeoutMs: number): Promise<SessionSnapshot> {
    const snapshot = (await this.request(windowId, SNAPSHOT_METHOD, undefined, timeoutMs)) as SessionSnapshot | null;
    const slices: unknown = snapshot?.slices;
    if (!snapshot || !isPosition(snapshot) || typeof slices !== 'object' || slices === null || Array.isArray(slices)) {
      throw new Error('The window sent an invalid state');
    }
    return snapshot;
  }

  /**
   * Sends pending changes and resolves once all joined windows have them.
   * A window that exceeds the limit is disconnected; it gets a new snapshot
   * when it returns. Never rejects.
   */
  async commit(timeoutMs = COMMIT_MS): Promise<void> {
    const replicas = [...this.replicas.values()].filter((r) => r.base);
    if (replicas.length === 0) return;
    this.flush();
    const target = { epoch: this.hub.epoch, seq: this.hub.seq };
    await Promise.all(replicas.map((r) => this.confirmation(r, target, timeoutMs)));
  }

  /**
   * Like commit, but calls that come while one is running share the next one.
   * So each call waits for at most two, however many there are.
   */
  commitShared(): Promise<void> {
    if (this.runningCommit) {
      this.nextCommit ??= this.runningCommit.then(() => {
        this.nextCommit = null;
        return this.commitShared();
      });
      return this.nextCommit;
    }
    this.runningCommit = this.commit().finally(() => { this.runningCommit = null; });
    return this.runningCommit;
  }

  /** To all joined windows, without this one. */
  broadcast(message: LinkMessage): void {
    const text = JSON.stringify(message);
    for (const replica of [...this.replicas.values()]) {
      if (replica.hasState) replica.channel.send(text);
    }
  }

  /** False when the window is not connected. */
  sendTo(windowId: string, message: LinkMessage): boolean {
    return this.replicas.get(windowId)?.channel.send(message) ?? false;
  }

  request(windowId: string, method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    const replica = this.replicas.get(windowId);
    if (!replica) return Promise.reject(new Error('The window is not connected'));
    return replica.channel.request(method, params, timeoutMs);
  }

  /** Answers requests of the replicas. */
  handle(method: string, handler: (params: unknown, windowId: string) => unknown): void {
    this.handlers.set(method, handler);
  }

  /** Receives `event` and `action` messages with the ID of their window. */
  onMessage(listener: (windowId: string, message: LinkMessage) => void): () => void {
    return this.messages.add(listener);
  }

  /** Called when a window joins or changes its folders, and with null when it leaves. */
  onWindowChange(listener: (windowId: string, window: WindowInfo | null) => void): () => void {
    return this.windowListeners.add(listener);
  }

  /** Reports changed folders of this window to the replicas. */
  updateWindow(window: WindowInfo): void {
    this.window = window;
    this.sendWindows();
  }

  /** Ends all connections at once; call `commit` before to deliver the last changes. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.flushTimer);
    this.stopListening();
    for (const channel of [...this.channels]) channel.terminate();
  }

  private isOwnInfo(windows: WindowInfo[], known: WindowInfo): boolean {
    return windows.length === 1 && windows[0].windowId === known.windowId;
  }

  private join(replica: Replica): void {
    if (this.closed) return;
    const { windowId } = replica.window;
    // A window that reconnects can be faster than the end of its old connection.
    const old = this.replicas.get(windowId);
    this.replicas.set(windowId, replica);
    if (old) {
      this.release(old);
      old.channel.terminate();
    }
    this.sendWindows();
    if (this.opened) {
      this.flush();
      if (isNewer(replica.initial, this.hub)) this.raiseEpoch(replica.initial.epoch);
      if (!replica.base) this.sendSnapshot(replica);
    }
    this.windowListeners.emit(windowId, replica.window);
  }

  private leave(replica: Replica): void {
    this.release(replica);
    const { windowId } = replica.window;
    if (this.replicas.get(windowId) !== replica) return;
    this.replicas.delete(windowId);
    if (this.closed) return;
    this.sendWindows();
    this.windowListeners.emit(windowId, null);
  }

  private release(replica: Replica): void {
    clearTimeout(replica.snapshotTimer);
    for (const waiter of [...replica.waiters]) waiter.done();
  }

  /**
   * A window that answered too late for the takeover has a newer number than
   * this session. A higher epoch keeps the two apart in the next takeover.
   */
  private raiseEpoch(seen: number): void {
    this.hub.beginEpoch(seen + 1);
    for (const replica of [...this.replicas.values()]) this.sendSnapshot(replica);
  }

  private sendWindows(): void {
    const text = JSON.stringify({ type: 'windowInfo', windows: this.windows() } satisfies LinkMessage);
    for (const replica of [...this.replicas.values()]) replica.channel.send(text);
  }

  private sendSnapshot(replica: Replica): void {
    replica.base = null;
    let snapshot: SessionSnapshot;
    try {
      snapshot = this.hub.snapshot();
    } catch (err) {
      console.warn('[Event Horizon] Could not read the session state:', err);
      replica.channel.terminate();
      return;
    }
    clearTimeout(replica.snapshotTimer);
    replica.snapshotTimer = setTimeout(() => replica.channel.terminate(), this.timing.snapshotMs);
    replica.base = { epoch: snapshot.epoch, seq: snapshot.seq };
    replica.hasState = true;
    if (!replica.channel.send({ type: 'snapshot', snapshot })) replica.channel.terminate();
  }

  private sendChanges(changes: StateChange[]): void {
    const replicas = [...this.replicas.values()];
    if (replicas.length === 0) return;
    for (const [i, change] of changes.entries()) {
      const more = i < changes.length - 1;
      const text = JSON.stringify({ type: 'change', change, ...(more && { more }) } satisfies LinkMessage);
      for (const replica of replicas) {
        if (replica.base && isNewer(change, replica.base)) replica.channel.send(text);
      }
    }
  }

  private flush(): void {
    this.lastFlush = Date.now();
    try {
      this.hub.flush();
    } catch (err) {
      console.warn('[Event Horizon] Could not read changes of the session state:', err);
    }
  }

  private confirmation(replica: Replica, target: Position, timeoutMs: number): Promise<void> {
    if (this.replicas.get(replica.window.windowId) !== replica) return Promise.resolve();
    if (replica.confirmed && !isNewer(target, replica.confirmed)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter: Waiter = {
        target,
        done: () => {
          clearTimeout(timer);
          replica.waiters.delete(waiter);
          resolve();
        },
      };
      const expire = () => {
        if (!replica.waiters.has(waiter)) return;
        // Restoring a large snapshot may take longer and has its own limit.
        if (!replica.snapshotTimer) replica.channel.terminate();
        waiter.done();
      };
      // When this window itself was busy, the confirmation may have arrived but not been read yet.
      const timer = setTimeout(() => setImmediate(expire), timeoutMs);
      replica.waiters.add(waiter);
    });
  }

  private receive(replica: Replica, message: LinkMessage): void {
    switch (message.type) {
      case 'ack': {
        const { epoch, seq } = message;
        replica.confirmed = { epoch, seq };
        if (message.needSnapshot) {
          if (this.opened) this.sendSnapshot(replica);
          return;
        }
        if (replica.base && !isNewer(replica.base, replica.confirmed)) {
          clearTimeout(replica.snapshotTimer);
          replica.snapshotTimer = undefined;
        }
        for (const waiter of [...replica.waiters]) {
          if (!isNewer(waiter.target, replica.confirmed)) waiter.done();
        }
        return;
      }
      case 'windowInfo':
        if (!this.isOwnInfo(message.windows, replica.window)) return;
        replica.window = message.windows[0];
        this.sendWindows();
        this.windowListeners.emit(replica.window.windowId, replica.window);
        return;
      case 'event':
      case 'action':
        this.messages.emit(replica.window.windowId, message);
        return;
      case 'request': {
        const handler = this.handlers.get(message.method);
        void replica.channel.answer(message, handler && ((params) => handler(params, replica.window.windowId)));
        return;
      }
      case 'response':
        replica.channel.settle(message);
    }
  }
}
