/**
 * Replica side of the window link, and the channel that both sides use.
 * The handshake is described in protocol.ts.
 */
import * as http from 'http';
import type { Duplex } from 'stream';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, parseLinkMessage, type LinkMessage, type WindowInfo } from './protocol';
import type { StateChange, StateHub } from './stateHub';
import { createNonce, createProof, verifyProof } from './windowKey';

const MAX_MESSAGE_BEFORE_PROOF = 4 * 1024;
// Neither side sends more than two messages before the proof.
const MAX_BYTES_BEFORE_PROOF = 2 * MAX_MESSAGE_BEFORE_PROOF;
export const MAX_MESSAGE = 64 * 1024 * 1024;
const MAX_UNSENT = 2 * MAX_MESSAGE;
const CLOSE_MS = 1000;
const PROBE_MS = 1000;
const REQUEST_MS = 30_000;

/** Request with which a new host fetches the state of a replica. */
export const SNAPSHOT_METHOD = 'session.snapshot';

export interface LinkTiming {
  /** Limit for the handshake. */
  handshakeMs: number;
  pingMs: number;
}

export const DEFAULT_TIMING: LinkTiming = { handshakeMs: 2000, pingMs: 2000 };

export type RequestMessage = Extract<LinkMessage, { type: 'request' }>;
export type ResponseMessage = Extract<LinkMessage, { type: 'response' }>;

/** Calls every listener; one that throws does not stop the link. */
export class Listeners<A extends unknown[]> {
  private readonly all = new Set<(...args: A) => void>();

  add(listener: (...args: A) => void): () => void {
    this.all.add(listener);
    return () => { this.all.delete(listener); };
  }

  emit(...args: A): void {
    for (const listener of [...this.all]) {
      try {
        listener(...args);
      } catch (err) {
        console.warn('[Event Horizon] A window link listener failed:', err);
      }
    }
  }
}

export interface ChannelEvents {
  message(raw: string): void;
  /** Once, however the connection ends. */
  closed(): void;
  /** True after two unanswered pings, false when the other side answers again. */
  unresponsive(value: boolean): void;
}

interface OpenRequest {
  resolve(result: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** One socket with its limits, pings and requests. */
export class LinkChannel {
  private readonly requests = new Map<string, OpenRequest>();
  private nextRequest = 1;
  private received = 0;
  private trusted = false;
  /** The other side sent more than allowed before its proof. */
  brokeLimit = false;
  private missedPings = 0;
  private silent = false;
  private ended = false;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private connection: Duplex | undefined;

  constructor(private readonly socket: WebSocket, private readonly events: ChannelEvents) {
    socket.on('message', (data, isBinary) => {
      if (this.ended || this.closeTimer) return;
      this.alive();
      const size = (data as Buffer).length;
      if (isBinary || (!this.trusted && size > MAX_MESSAGE_BEFORE_PROOF)) {
        this.brokeLimit = !this.trusted;
        this.terminate();
        return;
      }
      events.message(String(data));
    });
    socket.on('pong', () => this.alive());
    // 'close' always follows.
    socket.on('error', () => socket.terminate());
    socket.on('close', () => this.end());
  }

  /**
   * Limits what an unknown sender can make this side buffer. ws checks only
   * against one fixed limit, so the bytes on the connection are counted.
   */
  limitUntilTrusted(connection: Duplex): void {
    this.connection = connection;
    connection.on('data', this.count);
  }

  /** The other side has proved its identity. */
  trust(): void {
    this.trusted = true;
    this.connection?.off('data', this.count);
    this.connection = undefined;
  }

  get isTrusted(): boolean {
    return this.trusted;
  }

  /** False when the message could not be sent. */
  send(message: LinkMessage | string): boolean {
    if (this.ended || this.closeTimer || this.socket.readyState !== WebSocket.OPEN) return false;
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    if (text.length > MAX_MESSAGE / 3 && Buffer.byteLength(text) > MAX_MESSAGE) {
      console.warn('[Event Horizon] A message between windows is larger than 64 MiB and was not sent.');
      return false;
    }
    if (this.socket.bufferedAmount > MAX_UNSENT) {
      this.terminate();
      return false;
    }
    this.socket.send(text, () => { /* a failed send ends in 'close' */ });
    return true;
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_MS): Promise<unknown> {
    const id = String(this.nextRequest++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`The other window did not answer: ${method}`));
      }, timeoutMs);
      this.requests.set(id, { resolve, reject, timer });
      if (!this.send({ type: 'request', id, method, params })) {
        this.requests.delete(id);
        clearTimeout(timer);
        reject(new Error(`The request could not be sent: ${method}`));
      }
    });
  }

  settle(response: ResponseMessage): void {
    const open = this.requests.get(response.id);
    if (!open) return;
    this.requests.delete(response.id);
    clearTimeout(open.timer);
    if (response.error !== undefined) open.reject(new Error(response.error));
    else open.resolve(response.result);
  }

  async answer(request: RequestMessage, run: ((params: unknown) => unknown) | undefined): Promise<void> {
    const { id, method } = request;
    try {
      if (!run) throw new Error(`Unknown request: ${method}`);
      const result = await run(request.params);
      if (!this.send({ type: 'response', id, result })) {
        this.send({ type: 'response', id, error: `The answer could not be sent: ${method}` });
      }
    } catch (err) {
      this.send({ type: 'response', id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  startPings(intervalMs: number): void {
    if (this.pingTimer || this.ended) return;
    const ping = () => {
      if (this.missedPings >= 2 && !this.silent) {
        this.silent = true;
        this.events.unresponsive(true);
      }
      if (this.ended || this.socket.readyState !== WebSocket.OPEN) return;
      this.missedPings++;
      this.socket.ping(undefined, undefined, () => { /* a failed ping ends in 'close' */ });
    };
    this.pingTimer = setInterval(ping, intervalMs);
    ping();
  }

  /** Delivers what was sent, then closes. */
  close(): void {
    if (this.ended || this.closeTimer) return;
    this.closeTimer = setTimeout(() => this.socket.terminate(), CLOSE_MS);
    this.socket.close();
  }

  terminate(): void {
    this.socket.terminate();
  }

  private readonly count = (chunk: Buffer): void => {
    this.received += chunk.length;
    if (this.received <= MAX_BYTES_BEFORE_PROOF) return;
    this.brokeLimit = true;
    this.terminate();
  };

  private alive(): void {
    this.missedPings = 0;
    if (!this.silent) return;
    this.silent = false;
    this.events.unresponsive(false);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.closeTimer);
    this.connection?.off('data', this.count);
    for (const open of this.requests.values()) {
      clearTimeout(open.timer);
      open.reject(new Error('The connection to the other window ended'));
    }
    this.requests.clear();
    this.events.closed();
  }
}

/**
 * - `old-version`: an Event Horizon before 3.5 has the port.
 * - `unresponsive`: something has the port but does not answer.
 * - `unavailable`: nobody is there, or the connection ended; try again.
 */
export type ConnectResult =
  | 'joined'
  | 'incompatible'
  | 'old-version'
  | 'not-event-horizon'
  | 'unresponsive'
  | 'unavailable';

/** One connection to the host. Use a new instance for every attempt. */
export class ReplicaLink {
  /** The host's window, known after its proof. */
  host: WindowInfo | null = null;
  /** All windows of the session, the host and this one included. */
  windows: WindowInfo[] = [];
  /** Why the host refused this window, after the result `incompatible`. */
  incompatibleHost: { protocolVersion: number; editorName?: string } | null = null;

  private readonly timing: LinkTiming;
  private readonly handlers = new Map<string, (params: unknown) => unknown>();
  private readonly messages = new Listeners<[LinkMessage]>();
  private readonly closedListeners = new Listeners<[]>();
  private readonly unresponsiveListeners = new Listeners<[boolean]>();
  private channel: LinkChannel | undefined;
  private finish: ((result: ConnectResult | 'refused') => void) | undefined;
  private probeRequest: http.ClientRequest | undefined;
  private window: WindowInfo | undefined;
  private used = false;
  private joined = false;
  private closing = false;
  private waitsForSnapshot = true;
  private ackPlanned = false;
  /** Changes that wait for the rest of their moment. */
  private incomplete: StateChange[] = [];

  constructor(private readonly hub: StateHub, timing: Partial<LinkTiming> = {}) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.handle(SNAPSHOT_METHOD, () => this.hub.snapshot());
  }

  /** Resolves `joined` once the host's state is in the hub. */
  async connect(url: string, key: Buffer, window: WindowInfo): Promise<ConnectResult> {
    if (this.used) throw new Error('A ReplicaLink connects only once');
    this.used = true;
    this.window = window;
    for (let attempt = 1; ; attempt++) {
      if (this.closing) return 'unavailable';
      const result = await this.join(url, key);
      if (result !== 'refused') return result;
      const answer = this.closing ? 'unavailable' : await this.probe(url);
      if (answer === 'unavailable' || answer === 'unresponsive') return answer;
      // The first refusal may come from a host that just closed and the
      // answer to the probe from the next one, so both are checked again.
      if (attempt === 2) return answer;
    }
  }

  /** False when not joined: a host that still prepares the state must not apply anything. */
  send(message: LinkMessage): boolean {
    return this.joined && this.channel!.send(message);
  }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.joined) return Promise.reject(new Error('Not connected to the host window'));
    return this.channel!.request(method, params, timeoutMs);
  }

  /** Answers requests of the host. */
  handle(method: string, handler: (params: unknown) => unknown): void {
    this.handlers.set(method, handler);
  }

  /** Reports changed folders of this window to the host. */
  updateWindow(window: WindowInfo): void {
    this.window = window;
    if (this.host) this.channel!.send({ type: 'windowInfo', windows: [window] });
  }

  /** Receives `event`, `webview` and `windowInfo` messages. */
  onMessage(listener: (message: LinkMessage) => void): () => void {
    return this.messages.add(listener);
  }

  /** Called once when a connection that had joined ends. */
  onClosed(listener: () => void): () => void {
    return this.closedListeners.add(listener);
  }

  /** Called with true when the host stops answering and with false when it answers again. */
  onUnresponsive(listener: (unresponsive: boolean) => void): () => void {
    return this.unresponsiveListeners.add(listener);
  }

  close(): void {
    this.closing = true;
    this.probeRequest?.destroy();
    this.channel?.terminate();
  }

  private join(url: string, key: Buffer): Promise<ConnectResult | 'refused'> {
    return new Promise((resolve) => {
      const nonce = createNonce();
      const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: MAX_MESSAGE, followRedirects: false });
      const finish = (result: ConnectResult | 'refused') => {
        if (this.finish !== finish) return;
        this.finish = undefined;
        clearTimeout(timer);
        resolve(result);
        if (result !== 'joined') channel.terminate();
      };
      this.finish = finish;
      const timer = setTimeout(() => finish('unresponsive'), this.timing.handshakeMs);

      let opened = false;
      // Registered before the channel, whose own error listener ends the socket.
      socket.on('error', (err) => {
        // After opening, only broken frames are reported here; a lost connection is just closed.
        if (opened) finish(channel.isTrusted ? 'unavailable' : 'not-event-horizon');
        else finish((err as NodeJS.ErrnoException).syscall === 'connect' ? 'unavailable' : 'refused');
      });
      const channel: LinkChannel = new LinkChannel(socket, {
        message: (raw) => {
          const message = parseLinkMessage(raw);
          if (this.host) {
            if (message) this.receive(message);
          } else if (!message || !this.shakeHands(channel, message, key, nonce)) {
            finish('not-event-horizon');
          } else if (message.type === 'welcome') {
            // The host may prepare the state now; pings watch it from here on.
            clearTimeout(timer);
            channel.startPings(this.timing.pingMs);
          }
        },
        closed: () => {
          finish(channel.brokeLimit ? 'not-event-horizon' : 'unavailable');
          if (this.joined) this.closedListeners.emit();
        },
        unresponsive: (value) => this.unresponsiveListeners.emit(value),
      });
      this.channel = channel;
      let connection: Duplex | undefined;
      socket.on('upgrade', (response) => { connection = response.socket; });
      socket.on('unexpected-response', () => finish('refused'));
      socket.on('open', () => {
        opened = true;
        // Listening any earlier would take data that arrived with the upgrade away from ws.
        if (connection) channel.limitUntilTrusted(connection);
        // Folders are confidential until the host has proved its identity.
        channel.send({
          type: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          window: { ...this.window!, folders: [] },
          lastEpoch: this.hub.epoch,
          lastSeq: this.hub.seq,
          nonce,
        });
      });
    });
  }

  /** False when the message is not the expected one or the host's proof is wrong. */
  private shakeHands(channel: LinkChannel, message: LinkMessage, key: Buffer, nonce: string): boolean {
    if (message.type === 'reject') {
      if (message.reason === 'incompatible-version') {
        const { protocolVersion, editorName } = message;
        this.incompatibleHost = { protocolVersion, ...(editorName !== undefined && { editorName }) };
        this.finish?.('incompatible');
        return true;
      }
      if (message.reason !== 'timeout') return false;
      this.finish?.('unavailable');
      return true;
    }
    if (!channel.isTrusted) {
      if (message.type !== 'challenge' || !verifyProof(key, message.proof, 'host', message.nonce, nonce)) return false;
      channel.trust();
      channel.send({ type: 'proof', proof: createProof(key, 'replica', nonce, message.nonce) });
      return true;
    }
    if (message.type !== 'welcome') return false;
    this.host = message.window;
    channel.send({ type: 'windowInfo', windows: [this.window!] });
    return true;
  }

  private receive(message: LinkMessage): void {
    switch (message.type) {
      case 'snapshot':
        this.incomplete = [];
        try {
          this.hub.restore(message.snapshot);
        } catch (err) {
          console.warn('[Event Horizon] Could not take over the state of the host window:', err);
          this.channel?.terminate();
          return;
        }
        this.waitsForSnapshot = false;
        this.channel?.send({ type: 'ack', epoch: this.hub.epoch, seq: this.hub.seq });
        this.joined = true;
        this.finish?.('joined');
        return;
      case 'change':
        // A host that ends in between must not leave half of an event here.
        this.incomplete.push(message.change);
        if (!message.more) for (const change of this.incomplete.splice(0)) this.applyChange(change);
        return;
      case 'windowInfo':
        this.windows = message.windows;
        this.messages.emit(message);
        return;
      case 'event':
      case 'webview':
        this.messages.emit(message);
        return;
      case 'request':
        void this.channel?.answer(message, this.handlers.get(message.method));
        return;
      case 'response':
        this.channel?.settle(message);
    }
  }

  private applyChange(change: StateChange): void {
    if (this.waitsForSnapshot) return;
    let gap: boolean;
    try {
      gap = this.hub.apply(change) === 'gap';
    } catch (err) {
      console.warn(`[Event Horizon] Could not apply a change of ${change.sliceId}:`, err);
      gap = true;
    }
    if (gap) {
      this.waitsForSnapshot = true;
      this.channel?.send({ type: 'ack', epoch: this.hub.epoch, seq: this.hub.seq, needSnapshot: true });
      return;
    }
    // One confirmation covers all changes that arrived together.
    if (this.ackPlanned) return;
    this.ackPlanned = true;
    setImmediate(() => {
      this.ackPlanned = false;
      if (!this.waitsForSnapshot) this.channel?.send({ type: 'ack', epoch: this.hub.epoch, seq: this.hub.seq });
    });
  }

  /** What answers on the port when it refuses the window link. */
  private probe(url: string): Promise<Exclude<ConnectResult, 'joined' | 'incompatible'>> {
    return new Promise((resolve) => {
      const target = new URL('/.well-known/oauth-protected-resource', url.replace(/^ws/, 'http'));
      const request = http.get(target, { agent: false }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (text: string) => {
          body += text;
          if (body.length > MAX_MESSAGE_BEFORE_PROOF) done('not-event-horizon');
        });
        response.on('end', () => done(isEventHorizon(body) ? 'old-version' : 'not-event-horizon'));
        response.on('error', () => done('unavailable'));
      });
      const done = (result: Exclude<ConnectResult, 'joined' | 'incompatible'>) => {
        clearTimeout(timer);
        resolve(result);
        request.destroy();
      };
      const timer = setTimeout(() => done('unresponsive'), PROBE_MS);
      request.on('error', (err: NodeJS.ErrnoException) => {
        done(this.closing || err.syscall === 'connect' ? 'unavailable' : 'not-event-horizon');
      });
      this.probeRequest = request;
    });
  }
}

/** Event Horizon has named itself in this public document since before the window link. */
function isEventHorizon(body: string): boolean {
  try {
    return (JSON.parse(body) as { resource_name?: unknown } | null)?.resource_name === 'Event Horizon';
  } catch {
    return false;
  }
}
