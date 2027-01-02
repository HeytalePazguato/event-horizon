import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo, Socket } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { SessionCoordinator, type CoordinatorOptions, type HostPort, type HostStart } from '../../session/coordinator';
import { HostLink, LINK_SERVER_OPTIONS } from '../../session/hostLink';
import type { WindowInfo } from '../../session/protocol';
import { ReplicaLink } from '../../session/replicaLink';
import { StateHub } from '../../session/stateHub';
import { SessionStateStore } from '../../session/stateStore';

// Above the deadlines of until(), whose errors say what was missing.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const KEY = Buffer.alloc(32, 1);
const cleanups: Array<() => unknown> = [];
let dir: string;
let port: number;
/** Every window that currently runs host services. */
let hosts: Set<string>;
let mostHosts: number;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-coordinator-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  hosts = new Set();
  mostHosts = 0;
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(condition: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Binds the port; null when it is busy. The returned function frees it and cuts all connections. */
async function bindPort(server: http.Server): Promise<(() => Promise<void>) | null> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => { /* cut on purpose */ });
    socket.on('close', () => sockets.delete(socket));
  });
  const bound = await new Promise<boolean>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => (err.code === 'EADDRINUSE' ? resolve(false) : reject(err)));
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (!bound) return null;
  return () => new Promise((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  });
}

class TestWindow {
  readonly hub = new StateHub();
  items: string[] = [];
  readonly coordinator: SessionCoordinator;
  readonly info: WindowInfo;
  readonly roles: string[] = [];
  readonly starts: HostStart[] = [];
  crash: () => Promise<void> = async () => { /* not host */ };
  becameHostAt = 0;
  onStart: (start: HostStart) => Promise<void> | void = () => { /* nothing */ };

  constructor(readonly id: string, overrides: Partial<CoordinatorOptions> = {}) {
    this.info = { windowId: id, editorName: `Editor ${id}`, extensionVersion: '3.5.0', folders: [`/work/${id}`] };
    this.hub.register({
      id: 'items',
      snapshot: () => this.items,
      restore: (data) => { this.items = data as string[]; },
    });
    const store = new SessionStateStore(dir, () => this.coordinator.holdsPort);
    this.coordinator = new SessionCoordinator({
      windowId: id,
      hub: this.hub,
      store,
      bind: () => this.bind(),
      connect: () => {
        const link = new ReplicaLink(this.hub);
        return { link, result: link.connect(`ws://127.0.0.1:${port}/session`, KEY, this.info) };
      },
      startHost: async (start) => {
        this.starts.push(start);
        await this.onStart(start);
        hosts.add(id);
        mostHosts = Math.max(mostHosts, hosts.size);
        this.becameHostAt = performance.now();
      },
      stopHost: () => {
        store.flushSync(this.hub.snapshot());
        hosts.delete(id);
      },
      blockedRetryMs: 100,
      ...overrides,
    });
    this.coordinator.onRoleChange((role) => this.roles.push(role));
    cleanups.push(() => this.coordinator.stop());
  }

  get role() {
    return this.coordinator.role;
  }

  async bind(): Promise<HostPort | null> {
    const link = new HostLink({ hub: this.hub, key: KEY, window: this.info });
    const sockets = new WebSocketServer(LINK_SERVER_OPTIONS);
    const server = http.createServer((_req, res) => res.writeHead(503).end());
    server.on('upgrade', (req, socket, head) => {
      sockets.handleUpgrade(req, socket, head, (ws) => link.accept(ws, req.socket));
    });
    const free = await bindPort(server);
    if (!free) {
      link.close();
      return null;
    }
    // Like the end of the process: no save, no goodbye.
    this.crash = async () => {
      hosts.delete(this.id);
      link.close();
      await free();
    };
    return { link, release: free };
  }

  start(): this {
    this.coordinator.start();
    return this;
  }

  async add(item: string): Promise<void> {
    this.items.push(item);
    this.hub.markDirty('items');
    await this.coordinator.hostLink!.commit();
  }

  async reaches(role: string): Promise<this> {
    await until(() => this.role === role, `${this.id} becomes ${role} (is ${this.role})`);
    return this;
  }
}

async function session(...ids: string[]): Promise<TestWindow[]> {
  const host = await new TestWindow(ids[0]).start().reaches('host');
  const replicas = ids.slice(1).map((id) => new TestWindow(id).start());
  for (const replica of replicas) await replica.reaches('replica');
  await until(
    () => replicas.every((r) => r.coordinator.replicaLink?.windows.length === ids.length),
    'complete window lists',
  );
  return [host, ...replicas];
}

/** One host, all others joined to it with the same state. */
async function settled(windows: TestWindow[]): Promise<TestWindow> {
  await until(
    () => windows.filter((w) => w.role === 'host').length === 1
      && windows.filter((w) => w.role === 'replica').length === windows.length - 1,
    `one host: ${windows.map((w) => `${w.id} ${w.role}`).join(', ')}`,
  );
  const host = windows.find((w) => w.role === 'host')!;
  await host.coordinator.hostLink!.commit(5000);
  for (const window of windows) expect(window.hub.snapshot()).toEqual(host.hub.snapshot());
  expect(mostHosts).toBe(1);
  return host;
}

describe('SessionCoordinator', () => {
  it('starts alone with the saved state and a higher epoch', async () => {
    fs.writeFileSync(path.join(dir, 'session-state.json'), JSON.stringify({ epoch: 5, seq: 9, slices: { items: ['saved'] } }));
    const window = await new TestWindow('a').start().reaches('host');
    expect(window.items).toEqual(['saved']);
    expect(window.hub.epoch).toBe(6);
    expect(window.starts[0].takeover).toBe(false);
    expect(window.coordinator.holdsPort).toBe(true);
  });

  it('joins a running session', async () => {
    const host = await new TestWindow('a').start().reaches('host');
    await host.add('x');
    const replica = await new TestWindow('b').start().reaches('replica');
    expect(replica.items).toEqual(['x']);
    expect(replica.coordinator.hostEditorName).toBe('Editor a');
    expect(replica.coordinator.holdsPort).toBe(false);
    await host.add('y');
    expect(replica.items).toEqual(['x', 'y']);
  });

  for (const how of ['closes', 'crashes'] as const) {
    it(`leaves one host and two replicas when the host ${how}`, async () => {
      const [host, ...rest] = await session('a', 'b', 'c', 'd');
      await host.add('claim');
      const from = performance.now();
      if (how === 'closes') await host.coordinator.stop();
      else await host.crash();
      const next = await settled(rest);
      const took = next.becameHostAt - from;
      expect(took).toBeLessThan(1000);
      expect(next.items).toEqual(['claim']);
      expect(next.starts.map((s) => s.takeover)).toEqual([true]);
      expect(next.hub.epoch).toBe(2);
    });
  }

  it('ends with the last window after one host after another has closed', async () => {
    let windows = await session('a', 'b', 'c', 'd');
    for (let i = 0; windows.length > 1; i++) {
      const host = windows.find((w) => w.role === 'host')!;
      await host.add(`item ${i}`);
      await host.coordinator.stop();
      windows = windows.filter((w) => w !== host);
      await settled(windows);
    }
    expect(windows[0].items).toEqual(['item 0', 'item 1', 'item 2']);
    await windows[0].coordinator.stop();
    const again = await new TestWindow('e').start().reaches('host');
    expect(again.items).toEqual(['item 0', 'item 1', 'item 2']);
    expect(again.starts[0].takeover).toBe(false);
  });

  it('takes the more complete copy of another window', async () => {
    const holder = new TestWindow('z');
    holder.hub.restore({ epoch: 3, seq: 8, slices: { items: ['more', 'complete'] } });
    const older = new TestWindow('y');
    older.hub.restore({ epoch: 2, seq: 50, slices: { items: ['old'] } });
    const host = new TestWindow('a');
    host.hub.restore({ epoch: 3, seq: 7, slices: { items: ['more'] } });
    fs.writeFileSync(path.join(dir, 'session-state.json'), JSON.stringify({ epoch: 3, seq: 1, slices: { items: ['saved'] } }));
    host.start();
    await until(() => host.coordinator.holdsPort, 'bound port');
    holder.start();
    older.start();
    expect(await settled([host, holder, older])).toBe(host);
    expect(host.items).toEqual(['more', 'complete']);
    expect(host.hub.epoch).toBe(4);
    expect(host.starts[0].takeover).toBe(true);
  });

  it('takes the copy with the lowest window ID when several are equal', async () => {
    const host = new TestWindow('h').start();
    await until(() => host.coordinator.holdsPort, 'bound port');
    const others = ['c', 'b'].map((id) => {
      const window = new TestWindow(id);
      window.hub.restore({ epoch: 3, seq: 8, slices: { items: [id] } });
      return window.start();
    });
    await settled([host, ...others]);
    expect(host.items).toEqual(['b']);
  });

  it('uses the file when it is newer than every window, and passes every epoch seen', async () => {
    fs.writeFileSync(path.join(dir, 'session-state.json'), JSON.stringify({ epoch: 9, seq: 2, slices: { items: ['saved'] } }));
    const host = new TestWindow('a');
    host.hub.restore({ epoch: 4, seq: 7, slices: { items: ['old'] } });
    await host.start().reaches('host');
    expect(host.items).toEqual(['saved']);
    expect(host.hub.epoch).toBe(10);
  });

  it('does not wait longer for windows that closed together with the host', async () => {
    const [host, last, ...gone] = await session('a', 'b', 'c', 'd');
    await host.add('x');
    const from = performance.now();
    await Promise.all([host, ...gone].map((w) => w.coordinator.stop()));
    await last.reaches('host');
    expect(last.becameHostAt - from).toBeLessThan(1000);
    expect(last.items).toEqual(['x']);
  });

  it('elects one host among six simultaneous starts', async () => {
    const windows = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => new TestWindow(id).start());
    await settled(windows);
  });
});

describe('a blocked port', () => {
  const occupy = async (server: http.Server) => {
    const free = (await bindPort(server))!;
    cleanups.push(free);
    return free;
  };

  it('reports another program and takes the port when that ends', async () => {
    const free = await occupy(http.createServer((_req, res) => res.end('something else')));
    const window = await new TestWindow('a').start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe('other-program');
    await free();
    await window.reaches('host');
    expect(window.coordinator.blockedReason).toBeNull();
    // Repeated attempts are no role changes.
    expect(window.roles.filter((role) => role === 'blocked')).toHaveLength(1);
  });

  it('reports an Event Horizon before 3.5', async () => {
    const old = http.createServer((_req, res) => res.end(JSON.stringify({ resource_name: 'Event Horizon' })));
    old.on('upgrade', (_req, socket) => socket.destroy());
    await occupy(old);
    const window = await new TestWindow('a').start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe('old-version');
  });

  it.each([[2, 'outdated'], [0, 'incompatible-version']])('reports a host that speaks version %i as %s, with its editor', async (protocolVersion, reason) => {
    const server = http.createServer();
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (ws) => ws.on('message', () => ws.send(JSON.stringify({
      type: 'reject', reason: 'incompatible-version', protocolVersion, editorName: 'Cursor',
    }))));
    await occupy(server);
    const window = await new TestWindow('a').start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe(reason);
    expect(window.coordinator.hostEditorName).toBe('Cursor');
  });

  it('reports a program that closes every connection', async () => {
    const server = http.createServer();
    new WebSocketServer({ server }).on('connection', (ws) => ws.close());
    await occupy(server);
    const window = await new TestWindow('a', { random: () => 0 }).start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe('other-program');
  });

  it('reports a host that does not answer, without fighting over the port', async () => {
    const server = http.createServer();
    server.on('upgrade', () => { /* frozen */ });
    const free = await occupy(server);
    const window: TestWindow = new TestWindow('a', {
      connect: () => {
        const link = new ReplicaLink(new StateHub(), { handshakeMs: 30 });
        return { link, result: link.connect(`ws://127.0.0.1:${port}/session`, KEY, window.info) };
      },
    });
    await window.start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe('unresponsive');
    await free();
    await window.reaches('host');
  });

  it('reports why the port cannot be bound, and tries again', async () => {
    let fail = true;
    const window: TestWindow = new TestWindow('a', {
      bind: () => (fail ? Promise.reject(new Error('listen EACCES')) : window.bind()),
    });
    await window.start().reaches('blocked');
    expect(window.coordinator.blockedReason).toBe('error');
    expect(window.coordinator.blockedDetail).toBe('listen EACCES');
    fail = false;
    await window.reaches('host');
  });
});

describe('a joined host that stops answering', () => {
  it('is reported and keeps its role', async () => {
    const host = await new TestWindow('a').start().reaches('host');
    let silent: ((value: boolean) => void) | undefined;
    const window: TestWindow = new TestWindow('b', {
      connect: () => {
        const link = new ReplicaLink(window.hub);
        const listen = link.onUnresponsive.bind(link);
        link.onUnresponsive = (listener) => { silent = listener; return listen(listener); };
        return { link, result: link.connect(`ws://127.0.0.1:${port}/session`, KEY, window.info) };
      },
    });
    await window.start().reaches('replica');
    silent!(true);
    expect(window.role).toBe('replica');
    expect(window.coordinator.hostUnresponsive).toBe(true);
    expect(window.roles).toEqual(['replica', 'replica']);
    await host.coordinator.stop();
    await window.reaches('host');
    expect(window.coordinator.hostUnresponsive).toBe(false);
  });
});

describe('a host start that fails', () => {
  it('frees the port for another window and reports the reason', async () => {
    const failing = new TestWindow('a', { blockedRetryMs: 60_000 });
    failing.onStart = () => { throw new Error('disk full'); };
    await failing.start().reaches('blocked');
    expect(failing.coordinator.blockedReason).toBe('error');
    expect(failing.coordinator.blockedDetail).toBe('disk full');
    expect(failing.coordinator.holdsPort).toBe(false);
    await new TestWindow('b').start().reaches('host');
  });

  it('is tried again as a first start', async () => {
    const window = new TestWindow('a');
    window.onStart = () => { if (window.starts.length === 1) throw new Error('once'); };
    await window.start().reaches('host');
    expect(window.starts.map((s) => s.takeover)).toEqual([false, false]);
  });
});

describe('stop', () => {
  const portIsFree = async () => {
    const free = await bindPort(http.createServer());
    await free?.();
    return free !== null;
  };

  it('frees the port in every state', async () => {
    const window = new TestWindow('a');
    // Before the first start, right after it, while collecting, and as host.
    await window.coordinator.stop();
    window.start();
    await window.coordinator.stop();
    expect(await portIsFree()).toBe(true);
    window.start();
    await until(() => window.coordinator.holdsPort, 'bound port');
    await window.coordinator.stop();
    expect(window.starts).toHaveLength(0);
    expect(await portIsFree()).toBe(true);
    await window.start().reaches('host');
    await window.coordinator.stop();
    expect(await portIsFree()).toBe(true);
    expect(window.coordinator.holdsPort).toBe(false);
    expect(hosts.size).toBe(0);
  });

  it('releases a port that is bound only after the stop', async () => {
    let bind: (() => void) | undefined;
    const window: TestWindow = new TestWindow('a', {
      bind: async () => {
        await new Promise<void>((resolve) => { bind = resolve; });
        return window.bind();
      },
    });
    window.start();
    await until(() => bind !== undefined, 'bind call');
    const stopped = window.coordinator.stop();
    bind!();
    await stopped;
    expect(window.starts).toHaveLength(0);
    expect(await portIsFree()).toBe(true);
  });

  it('does not wait for a start or a stop of the services that hangs', async () => {
    const window = new TestWindow('a', { stopHost: () => new Promise(() => { /* never */ }) });
    window.onStart = () => new Promise(() => { /* never */ });
    window.start();
    await until(() => window.starts.length === 1, 'start of the services');
    await window.coordinator.stop();
    expect(window.starts[0].signal.aborted).toBe(true);
    expect(await portIsFree()).toBe(true);
  });

  it('ends a connection attempt, a replica and a blocked wait', async () => {
    const host = await new TestWindow('h').start().reaches('host');
    const connecting = new TestWindow('a');
    let connects = 0;
    const counting: TestWindow = new TestWindow('b', {
      connect: () => {
        connects++;
        const link = new ReplicaLink(counting.hub);
        return { link, result: link.connect(`ws://127.0.0.1:${port}/session`, KEY, counting.info) };
      },
    });
    counting.start();
    await until(() => connects === 1, 'connection attempt');
    await counting.coordinator.stop();
    await connecting.start().reaches('replica');
    await connecting.coordinator.stop();
    await until(() => host.coordinator.hostLink!.windows().length === 1, 'only the host is left');
    await host.coordinator.stop();

    const blocked = new TestWindow('c', { bind: () => Promise.reject(new Error('no')), blockedRetryMs: 3_600_000 });
    await blocked.start().reaches('blocked');
    await blocked.coordinator.stop();
  });

  it('can be followed by a new start at once, again and again', async () => {
    const other = await new TestWindow('b').start().reaches('host');
    const window = new TestWindow('a').start();
    for (let i = 0; i < 5; i++) {
      void window.coordinator.stop();
      window.start();
      window.start();
    }
    await window.reaches('replica');
    await other.coordinator.stop();
    await window.reaches('host');
    expect(mostHosts).toBe(1);
  });

  it('leaves no timers or sockets behind', async () => {
    const count = () => process.getActiveResourcesInfo().filter((n) => /Timeout|TCP/.test(n)).length;
    const before = count();
    const windows = await session('a', 'b', 'c');
    for (const window of windows) await window.coordinator.stop();
    await until(() => count() <= before, 'released timers and sockets');
  });
});
