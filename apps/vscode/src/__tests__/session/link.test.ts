import * as http from 'http';
import type { AddressInfo, Socket } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer, type ServerOptions } from 'ws';
import { HostLink, LINK_SERVER_OPTIONS, type HostLinkOptions } from '../../session/hostLink';
import { PROTOCOL_VERSION, type LinkMessage, type WindowInfo } from '../../session/protocol';
import { ReplicaLink, type LinkTiming } from '../../session/replicaLink';
import { StateHub } from '../../session/stateHub';
import { createNonce, createProof, verifyProof } from '../../session/windowKey';

// Above the deadlines of until(), whose errors say what was missing.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const KEY = Buffer.alloc(32, 1);
const OTHER_KEY = Buffer.alloc(32, 2);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(condition: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const info = (windowId: string): WindowInfo => ({
  windowId,
  editorName: `Editor ${windowId}`,
  extensionVersion: '3.5.0',
  folders: [`/work/${windowId}`],
});

/** Patches append, so a change applied twice or lost shows in the result. */
function createState() {
  const hub = new StateHub();
  let items: string[] = [];
  let added: string[] = [];
  const add = (item: string) => {
    items.push(item);
    added.push(item);
    hub.markDirty('log');
  };
  hub.register({
    id: 'log',
    snapshot: () => items,
    restore: (data) => { items = data as string[]; added = []; },
    drainPatch: () => (added.length ? added.splice(0) : null),
    applyPatch: (patch) => (patch as string[]).forEach(add),
  });
  return { hub, add, items: () => items };
}

async function listen(server: http.Server): Promise<string> {
  const connections = new Set<Socket>();
  server.on('connection', (socket: Socket) => connections.add(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of connections) socket.destroy();
  }));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/session`;
}

/** A server that passes WebSocket connections on. */
async function serve(onSocket: (socket: WebSocket, request: http.IncomingMessage) => void, options: ServerOptions = {}) {
  const sockets = new WebSocketServer({ ...LINK_SERVER_OPTIONS, ...options });
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => {
    sockets.handleUpgrade(req, socket, head, (ws) => {
      cleanups.push(() => ws.terminate());
      onSocket(ws, req);
    });
  });
  return listen(server);
}

async function startHost(options: Partial<HostLinkOptions> & { open?: boolean; server?: ServerOptions } = {}) {
  const { open = true, server, ...rest } = options;
  const state = createState();
  state.hub.beginEpoch(1);
  const link = new HostLink({ hub: state.hub, key: KEY, window: info('host'), ...rest });
  if (open) link.open();
  cleanups.push(() => link.close());
  const url = await serve((ws, req) => link.accept(ws, req.socket), server);
  return { ...state, link, url };
}

function createReplica(timing: Partial<LinkTiming> = {}) {
  const state = createState();
  const link = new ReplicaLink(state.hub, timing);
  cleanups.push(() => link.close());
  return { ...state, link };
}

async function join(url: string, windowId: string, timing?: Partial<LinkTiming>) {
  const replica = createReplica(timing);
  expect(await replica.link.connect(url, KEY, info(windowId))).toBe('joined');
  return replica;
}

/** A client that speaks the protocol by hand. */
function rawClient(url: string, options = {}) {
  const ws = new WebSocket(url, options);
  const received: LinkMessage[] = [];
  const client = {
    ws,
    received,
    closed: false,
    send: (message: unknown) => ws.send(JSON.stringify(message)),
    async next<T extends LinkMessage['type']>(type: T) {
      await until(() => received.some((m) => m.type === type), `message ${type}`);
      return received.find((m) => m.type === type) as Extract<LinkMessage, { type: T }>;
    },
    async hello(windowId: string, overrides = {}) {
      await until(() => ws.readyState === WebSocket.OPEN, 'open socket');
      const nonce = createNonce();
      client.send({
        type: 'hello', protocolVersion: PROTOCOL_VERSION, window: { ...info(windowId), folders: [] },
        lastEpoch: 0, lastSeq: 0, nonce, ...overrides,
      });
      return nonce;
    },
    async join(windowId: string, overrides = {}) {
      const nonce = await client.hello(windowId, overrides);
      const challenge = await client.next('challenge');
      client.send({ type: 'proof', proof: createProof(KEY, 'replica', nonce, challenge.nonce) });
      await client.next('welcome');
      client.send({ type: 'windowInfo', windows: [info(windowId)] });
    },
  };
  ws.on('message', (data) => received.push(JSON.parse(String(data))));
  ws.on('close', () => { client.closed = true; });
  ws.on('error', () => { /* seen as closed */ });
  cleanups.push(() => ws.terminate());
  return client;
}

describe('joining', () => {
  it('gives a window the state, then every change', async () => {
    const host = await startHost();
    host.add('before');
    const replica = await join(host.url, 'a');
    expect(replica.items()).toEqual(['before']);

    host.add('after');
    await host.link.commit();
    expect(replica.items()).toEqual(['before', 'after']);
    expect(replica.hub.snapshot()).toEqual(host.hub.snapshot());

    // Without a commit changes follow in batches.
    host.add('later');
    await until(() => replica.items().length === 3, 'batched change');
  });

  it('tells all windows who is there', async () => {
    const host = await startHost();
    const seen: Array<[string, string[] | null]> = [];
    host.link.onWindowChange((id, window) => seen.push([id, window && window.folders]));
    const a = await join(host.url, 'a');
    const b = await join(host.url, 'b');
    expect(a.link.host).toEqual(info('host'));
    await until(() => a.link.windows.length === 3, 'list with both windows');
    expect(b.link.windows).toEqual([info('host'), info('a'), info('b')]);

    b.link.updateWindow({ ...info('b'), folders: ['/new'] });
    await until(() => a.link.windows[2]?.folders[0] === '/new', 'new folders');
    b.link.close();
    await until(() => a.link.windows.length === 2, 'list without the closed window');
    expect(seen).toEqual([['a', ['/work/a']], ['b', ['/work/b']], ['b', ['/new']], ['b', null]]);
  });

  it('lets windows join but sends no state before it is open', async () => {
    const host = await startHost({ open: false });
    const replica = createReplica();
    replica.add('old');
    replica.hub.beginEpoch(7);
    const joined = replica.link.connect(host.url, KEY, info('a'));
    await until(() => host.link.copies().length === 1, 'window');
    expect(host.link.copies()).toEqual([{ windowId: 'a', epoch: 7, seq: 0 }]);
    expect((await host.link.fetchSnapshot('a', 1000)).slices).toEqual({ log: ['old'] });
    expect(replica.link.send({ type: 'event', name: 'x' })).toBe(false);

    host.hub.beginEpoch(8);
    host.link.open();
    expect(await joined).toBe('joined');
    expect(replica.items()).toEqual([]);
  });

  it('delivers changes made while snapshots are on their way exactly once', async () => {
    const host = await startHost();
    let count = 0;
    const timer = setInterval(() => { host.add(`item ${count++}`); host.hub.flush(); }, 1);
    cleanups.push(() => clearInterval(timer));
    const replicas = await Promise.all(['a', 'b', 'c'].map((id) => join(host.url, id)));
    await until(() => count > 60, 'more changes');
    clearInterval(timer);
    await host.link.commit(5000);
    for (const replica of replicas) expect(replica.items()).toEqual(host.items());
  });

  it('replaces the old connection of a window that returns', async () => {
    const host = await startHost();
    const changes: unknown[] = [];
    const first = await join(host.url, 'a');
    let closed = false;
    first.link.onClosed(() => { closed = true; });
    host.link.onWindowChange((id, window) => changes.push([id, window !== null]));
    const second = await join(host.url, 'a');
    await until(() => closed, 'end of the old connection');
    host.add('x');
    await host.link.commit();
    expect(second.items()).toEqual(['x']);
    expect(changes).toEqual([['a', true]]);
  });

  it('raises the epoch for a window with a newer copy', async () => {
    const host = await startHost();
    const a = await join(host.url, 'a');
    const late = createReplica();
    late.add('lost');
    late.hub.beginEpoch(4);
    expect(await late.link.connect(host.url, KEY, info('late'))).toBe('joined');
    expect(host.hub.epoch).toBe(5);
    host.add('x');
    await host.link.commit();
    for (const replica of [a, late]) {
      expect(replica.hub.epoch).toBe(5);
      expect(replica.items()).toEqual(['x']);
    }
  });
});

describe('identity', () => {
  it('a replica with another key does not accept the host', async () => {
    const host = await startHost();
    const replica = createReplica();
    expect(await replica.link.connect(host.url, OTHER_KEY, info('a'))).toBe('not-event-horizon');
    expect(host.link.windows()).toHaveLength(1);
  });

  it('a host refuses a wrong or reflected proof and sends nothing', async () => {
    const host = await startHost();
    host.add('secret');
    for (const reflect of [false, true]) {
      const client = rawClient(host.url);
      const nonce = await client.hello('a');
      const challenge = await client.next('challenge');
      const proof = reflect ? challenge.proof : createProof(OTHER_KEY, 'replica', nonce, challenge.nonce);
      client.send({ type: 'proof', proof });
      expect((await client.next('reject')).reason).toBe('bad-proof');
      await until(() => client.closed, 'closed socket');
      expect(client.received.map((m) => m.type)).toEqual(['challenge', 'reject']);
    }
    expect(host.link.windows()).toHaveLength(1);
  });

  it('a replica shows nothing confidential to a host with a wrong proof', async () => {
    const received: string[] = [];
    const url = await serve((ws) => {
      ws.on('message', (data) => {
        received.push(String(data));
        ws.send(JSON.stringify({ type: 'challenge', nonce: createNonce(), proof: createNonce() }));
      });
    });
    const replica = createReplica();
    replica.add('secret');
    expect(await replica.link.connect(url, KEY, info('a'))).toBe('not-event-horizon');
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]).window.folders).toEqual([]);
    expect(received[0]).not.toMatch(/secret|work/);
  });

  it('both proofs are bound to fresh nonces', async () => {
    const host = await startHost();
    const nonces = new Set<string>();
    for (const id of ['a', 'b']) {
      const client = rawClient(host.url);
      const nonce = await client.hello(id);
      const challenge = await client.next('challenge');
      expect(verifyProof(KEY, challenge.proof, 'host', challenge.nonce, nonce)).toBe(true);
      nonces.add(challenge.nonce);
    }
    expect(nonces.size).toBe(2);
  });
});

describe('other versions and programs', () => {
  it('a host names both versions to an incompatible window, whatever its hello looks like', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await until(() => client.ws.readyState === WebSocket.OPEN, 'open socket');
    client.send({ type: 'hello', protocolVersion: PROTOCOL_VERSION + 1, other: true });
    expect(await client.next('reject')).toEqual({
      type: 'reject', reason: 'incompatible-version', protocolVersion: PROTOCOL_VERSION, editorName: 'Editor host',
    });
    await until(() => client.closed, 'closed socket');
  });

  it('a replica reports an incompatible host', async () => {
    const url = await serve((ws) => ws.on('message', () => ws.send(JSON.stringify({
      type: 'reject', reason: 'incompatible-version', protocolVersion: 9, editorName: 'Cursor',
    }))));
    const replica = createReplica();
    expect(await replica.link.connect(url, KEY, info('a'))).toBe('incompatible');
    expect(replica.link.incompatibleHost).toEqual({ protocolVersion: 9, editorName: 'Cursor' });
  });

  it('tells an old window, another program, a silent one and a free port apart', async () => {
    const connect = (url: string, timing?: Partial<LinkTiming>) => createReplica(timing).link.connect(url, KEY, info('a'));
    // 3.4 drops upgrades outside /ws, or answers 404 when its WebSocket is switched off.
    for (const dropsUpgrade of [true, false]) {
      const old = http.createServer((req, res) => {
        const known = req.url === '/.well-known/oauth-protected-resource';
        res.writeHead(known ? 200 : 404).end(JSON.stringify(known ? { resource_name: 'Event Horizon' } : {}));
      });
      if (dropsUpgrade) old.on('upgrade', (_req, socket) => socket.destroy());
      expect(await connect(await listen(old))).toBe('old-version');
    }
    const other = http.createServer((_req, res) => res.end('hello'));
    expect(await connect(await listen(other))).toBe('not-event-horizon');
    const notHttp = http.createServer();
    notHttp.on('connection', (socket) => socket.end('SSH-2.0-x\r\n'));
    expect(await connect(await listen(notHttp))).toBe('not-event-horizon');
    const otherSocket = await serve((ws) => ws.send('{"hello":"world"}'));
    expect(await connect(otherSocket)).toBe('not-event-horizon');

    const silent = http.createServer(() => { /* never answers */ });
    silent.on('upgrade', () => { /* never answers */ });
    expect(await connect(await listen(silent), { handshakeMs: 50 })).toBe('unresponsive');

    const gone = http.createServer();
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
    const { port } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));
    expect(await connect(`ws://127.0.0.1:${port}/session`)).toBe('unavailable');
  });
});

describe('limits', () => {
  it('admits 32 connections without a proof, and more after one of them ends', async () => {
    const host = await startHost({ timing: { handshakeMs: 60_000 } });
    // Joined windows do not count.
    const first = await join(host.url, 'first');
    const clients = Array.from({ length: 32 }, () => rawClient(host.url));
    await Promise.all(clients.map(async (client, i) => {
      await client.hello(`w${i}`);
      await client.next('challenge');
    }));
    const refused = rawClient(host.url);
    await until(() => refused.closed, 'refused connection');
    expect(refused.received).toEqual([]);
    expect(await createReplica().link.connect(host.url, KEY, info('late'))).toBe('unavailable');
    expect(clients.some((client) => client.closed)).toBe(false);

    clients[0].ws.terminate();
    // The host notices the end a moment later.
    let result = '';
    while (result !== 'joined') result = await createReplica().link.connect(host.url, KEY, info('late'));
    expect(host.link.windows().map((w) => w.windowId)).toEqual(['host', 'first', 'late']);
    first.link.close();
  });

  it('closes a socket without a completed proof', async () => {
    const host = await startHost({ timing: { handshakeMs: 50 } });
    const client = rawClient(host.url);
    await client.hello('a');
    expect((await client.next('reject')).reason).toBe('timeout');
    await until(() => client.closed, 'closed socket');
  });

  it('allows 4 KB before the proof', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await client.hello('a', { padding: 'x'.repeat(4096) });
    await until(() => client.closed, 'closed socket');
    expect(client.received).toEqual([]);
  });

  it('does not buffer an unfinished message before the proof', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await until(() => client.ws.readyState === WebSocket.OPEN, 'open socket');
    client.ws.send('x'.repeat(10_000), { fin: false });
    await until(() => client.closed, 'closed socket');
  });

  it('allows large messages, but not above 64 MiB, after the proof', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await client.join('a');
    const sizes: number[] = [];
    host.link.onMessage((_id, message) => sizes.push(((message as { data: string }).data).length));
    client.send({ type: 'event', name: 'large', data: 'x'.repeat(1024 * 1024) });
    await until(() => sizes.length === 1, 'large message');
    expect(sizes).toEqual([1024 * 1024]);
    client.ws.send(Buffer.alloc(64 * 1024 * 1024 + 1), { binary: false });
    await until(() => client.closed, 'closed socket');
  });
});

describe('commit', () => {
  const acknowledge = async (client: ReturnType<typeof rawClient>) => {
    const { snapshot } = await client.next('snapshot');
    client.send({ type: 'ack', epoch: snapshot.epoch, seq: snapshot.seq });
    return snapshot;
  };

  it('resolves at once without replicas', async () => {
    const host = await startHost();
    host.add('x');
    let done = false;
    void host.link.commit().then(() => { done = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(true);
  });

  it('resolves all concurrent calls with their changes confirmed', async () => {
    const host = await startHost();
    const replicas = [await join(host.url, 'a'), await join(host.url, 'b')];
    await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      host.add(`item ${i}`);
      await host.link.commit(5000);
      for (const replica of replicas) expect(replica.items()).toContain(`item ${i}`);
    }));
  });

  it('disconnects a replica that never confirms, which can return', async () => {
    const host = await startHost();
    const good = await join(host.url, 'good');
    const slow = rawClient(host.url);
    await slow.join('slow');
    await acknowledge(slow);
    // Confirmations are read in order, so an answered request proves that the first one was read.
    slow.send({ type: 'request', id: 'x', method: 'none' });
    await slow.next('response');

    host.add('x');
    await host.link.commit(50);
    expect(good.items()).toEqual(['x']);
    await until(() => slow.closed, 'closed socket');
    await until(() => host.link.windows().length === 2, 'list without the slow window');

    expect((await join(host.url, 'slow')).items()).toEqual(['x']);
    await host.link.commit();
    expect(host.link.windows()).toHaveLength(3);
  });

  it('waits for a replica that is busy with its snapshot without disconnecting it', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await client.join('a');
    await client.next('snapshot');
    host.add('x');
    await host.link.commit(30);
    expect(host.link.windows()).toHaveLength(2);
    const snapshot = await acknowledge(client);
    const { change } = await client.next('change');
    expect(change).toMatchObject({ epoch: snapshot.epoch, seq: snapshot.seq + 1, data: ['x'] });
  });

  it('disconnects a replica that never confirms its snapshot', async () => {
    const host = await startHost({ timing: { snapshotMs: 50 } });
    const client = rawClient(host.url);
    await client.join('a');
    await until(() => client.closed, 'closed socket');
  });

  it('is not held up by windows that leave or join meanwhile', async () => {
    const host = await startHost();
    const leaving = rawClient(host.url);
    await leaving.join('leaving');
    await acknowledge(leaving);
    host.add('x');
    const committed = host.link.commit(60_000);
    await leaving.next('change');
    const joining = rawClient(host.url);
    await joining.join('joining');
    leaving.ws.terminate();
    await committed;
  });

  it('resolves when the link closes', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await client.join('a');
    await client.next('snapshot');
    host.add('x');
    const committed = host.link.commit(60_000);
    host.link.close();
    await committed;
  });
});

describe('a gap', () => {
  it('is closed with a new snapshot', async () => {
    const host = await startHost();
    const replica = await join(host.url, 'a');
    host.add('one');
    await host.link.commit();
    // As if the last change had been lost.
    replica.hub.restore({ epoch: 1, seq: replica.hub.seq - 1, slices: { log: [] } });
    host.add('two');
    await host.link.commit(5000);
    expect(replica.items()).toEqual(['one', 'two']);
    expect(replica.hub.seq).toBe(host.hub.seq);
    host.add('three');
    await host.link.commit(5000);
    expect(replica.items()).toEqual(['one', 'two', 'three']);
  });
});

describe('messages and requests', () => {
  it('go both ways', async () => {
    const host = await startHost();
    const a = await join(host.url, 'a');
    const b = await join(host.url, 'b');
    const atHost: unknown[] = [];
    const atA: unknown[] = [];
    const atB: unknown[] = [];
    host.link.onMessage((id, message) => atHost.push([id, message]));
    a.link.onMessage((message) => { if (message.type !== 'windowInfo') atA.push(message); });
    b.link.onMessage((message) => { if (message.type !== 'windowInfo') atB.push(message); });

    const update: LinkMessage = { type: 'webview', message: { type: 'state' } };
    const event: LinkMessage = { type: 'event', name: 'only-a' };
    host.link.broadcast(update);
    expect(host.link.sendTo('a', event)).toBe(true);
    expect(host.link.sendTo('nobody', event)).toBe(false);
    const action: LinkMessage = { type: 'action', message: { type: 'click' } };
    expect(b.link.send(action)).toBe(true);
    await until(() => atA.length === 2 && atB.length === 1 && atHost.length === 1, 'messages');
    expect(atA).toEqual([update, event]);
    expect(atB).toEqual([update]);
    expect(atHost).toEqual([['b', action]]);

    host.link.handle('sum', (params, windowId) => `${windowId}:${(params as number[]).length}`);
    a.link.handle('spawn', async (params) => ({ spawned: params }));
    a.link.handle('fail', () => { throw new Error('no terminal'); });
    expect(await a.link.request('sum', [1, 2])).toBe('a:2');
    expect(await host.link.request('a', 'spawn', 'x')).toEqual({ spawned: 'x' });
    await expect(host.link.request('a', 'fail')).rejects.toThrow('no terminal');
    await expect(host.link.request('b', 'spawn')).rejects.toThrow('Unknown request: spawn');
    await expect(host.link.request('nobody', 'spawn')).rejects.toThrow('not connected');
  });

  it('reach a window also while it gets a new snapshot', async () => {
    const host = await startHost();
    const client = rawClient(host.url);
    await client.join('a');
    await client.next('snapshot');
    host.hub.onFlush(() => host.link.broadcast({ type: 'event', name: 'with-the-changes' }));
    host.add('x');
    client.send({ type: 'ack', epoch: 0, seq: 0, needSnapshot: true });
    await client.next('event');
  });

  it('apply all changes of one moment together, or none when the host ends in between', async () => {
    const state = createState();
    let text = '';
    state.hub.register({ id: 'text', snapshot: () => text, restore: (data) => { text = data as string; } });
    let socket!: WebSocket;
    const url = await serve((ws) => {
      socket = ws;
      const nonce = createNonce();
      ws.on('message', (raw) => {
        const message = JSON.parse(String(raw)) as LinkMessage;
        const send = (answer: LinkMessage) => ws.send(JSON.stringify(answer));
        if (message.type === 'hello') send({ type: 'challenge', nonce, proof: createProof(KEY, 'host', nonce, message.nonce) });
        if (message.type === 'proof') send({ type: 'welcome', window: info('host') });
        if (message.type === 'windowInfo') send({ type: 'snapshot', snapshot: { epoch: 1, seq: 0, slices: { log: [], text: '' } } });
      });
    });
    const link = new ReplicaLink(state.hub);
    cleanups.push(() => link.close());
    expect(await link.connect(url, KEY, info('a'))).toBe('joined');
    const closed = new Promise<void>((resolve) => link.onClosed(resolve));
    const change = (seq: number, sliceId: string, data: unknown, more: boolean) =>
      socket.send(JSON.stringify({ type: 'change', change: { epoch: 1, seq, sliceId, kind: 'replace', data }, more }));
    change(1, 'log', ['x'], true);
    change(2, 'text', 'x', false);
    change(3, 'log', ['x', 'y'], true);
    socket.close();
    await closed;
    expect([state.items(), text, state.hub.seq]).toEqual([['x'], 'x', 2]);
  });

  it('share commits that run at the same time', async () => {
    const host = await startHost();
    const replica = await join(host.url, 'a');
    const commit = vi.spyOn(host.link, 'commit');
    await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      host.add(String(i));
      await host.link.commitShared();
      expect(replica.items()).toContain(String(i));
    }));
    expect(commit).toHaveBeenCalledTimes(2);
    host.add('later');
    await host.link.commitShared();
    expect(replica.items()).toContain('later');
  });

  it('requests fail when the window leaves or does not answer', async () => {
    const host = await startHost();
    const a = await join(host.url, 'a');
    a.link.handle('wait', () => new Promise(() => { /* never */ }));
    await expect(host.link.request('a', 'wait', undefined, 20)).rejects.toThrow('did not answer');
    const open = expect(host.link.request('a', 'wait')).rejects.toThrow('ended');
    a.link.close();
    await open;
    await expect(a.link.request('x')).rejects.toThrow();
  });
});

describe('pings', () => {
  it('report a host that stops answering, and its return', async () => {
    let atHost: WebSocket | undefined;
    const state = createState();
    const link = new HostLink({ hub: state.hub, key: KEY, window: info('host') });
    link.open();
    cleanups.push(() => link.close());
    const url = await serve((ws, req) => { atHost = ws; link.accept(ws, req.socket); }, { autoPong: false });
    const replica = createReplica({ pingMs: 20 });
    const seen: boolean[] = [];
    let closed = false;
    replica.link.onUnresponsive((value) => seen.push(value));
    replica.link.onClosed(() => { closed = true; });
    await replica.link.connect(url, KEY, info('a'));
    await until(() => seen.length === 1, 'unresponsive host');
    atHost!.pong();
    await until(() => seen.length >= 2, 'answering host');
    expect(seen.slice(0, 2)).toEqual([true, false]);
    expect(closed).toBe(false);
  });

  it('disconnect a replica that stops answering', async () => {
    const host = await startHost({ timing: { pingMs: 20 } });
    const client = rawClient(host.url, { autoPong: false });
    await client.join('a');
    await until(() => client.closed, 'closed socket');
  });
});

it('leaves no timers or sockets behind', async () => {
  const count = () => process.getActiveResourcesInfo().filter((name) => /Timeout|TCPSocket/.test(name)).length;
  const before = count();
  const host = await startHost();
  const replicas = [await join(host.url, 'a'), await join(host.url, 'b')];
  rawClient(host.url);
  void replicas[0].link.request('none').catch(() => { /* ends with the link */ });
  host.link.close();
  let closed = 0;
  for (const replica of replicas) replica.link.onClosed(() => closed++);
  await until(() => closed === 2, 'closed links');
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await until(() => count() <= before, 'released timers and sockets');
});
