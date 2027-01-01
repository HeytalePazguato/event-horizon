/**
 * Spawn Registry tests — process tracking, SIGTERM→SIGKILL fallback, auto-removal.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SpawnRegistry, killChildProcess, type SpawnExitReason, type SpawnOpts, type SpawnedAgentInfo } from '../spawnRegistry.js';
import { WindowRegistry } from '../session/windowRegistry.js';
import { SessionWorkers } from '../session/workers.js';
import { WorktreeManager } from '../worktreeManager.js';

/** Minimal fake ChildProcess that can exit promptly or refuse to exit. */
class FakeChildProcess extends EventEmitter {
  pid = 12345;
  private _exitCode: number | null = null;
  private _killed = false;
  lastSignal: string | null = null;
  stdout = null;
  stderr = null;
  exitAfterMs: number | null;

  constructor(opts: { pid?: number; exitAfterMs?: number | null } = {}) {
    super();
    if (opts.pid) this.pid = opts.pid;
    this.exitAfterMs = opts.exitAfterMs ?? null;
  }

  get exitCode(): number | null { return this._exitCode; }
  get killed(): boolean { return this._killed; }

  exit(code: number): void {
    if (this._exitCode !== null) return;
    this._exitCode = code;
    this._killed = true;
    this.emit('exit', code);
  }

  kill(signal?: string): boolean {
    this.lastSignal = signal ?? 'SIGTERM';
    if (signal === 'SIGKILL') {
      this.exit(137);
    } else if (this.exitAfterMs != null) {
      setTimeout(() => this.exit(143), this.exitAfterMs);
    }
    // If exitAfterMs is null and signal !== SIGKILL, the process "ignores" SIGTERM.
    return true;
  }
}

function asChildProcess(fake: FakeChildProcess): import('child_process').ChildProcess {
  return fake as unknown as import('child_process').ChildProcess;
}

describe('killChildProcess', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends SIGTERM first and resolves true when the process exits promptly', async () => {
    const fake = new FakeChildProcess({ exitAfterMs: 100 });
    const promise = killChildProcess(asChildProcess(fake), 3000);
    expect(fake.lastSignal).toBe('SIGTERM');
    await vi.advanceTimersByTimeAsync(150);
    const result = await promise;
    expect(result).toBe(true);
  });

  it('escalates to SIGKILL when the process does not exit within 3s', async () => {
    const fake = new FakeChildProcess({ exitAfterMs: null });
    const promise = killChildProcess(asChildProcess(fake), 3000);
    expect(fake.lastSignal).toBe('SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(fake.lastSignal).toBe('SIGKILL');
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;
    expect(result).toBe(true);
  });

  it('returns true immediately if the process is already dead', async () => {
    const fake = new FakeChildProcess({ exitAfterMs: null });
    fake.exit(0);
    const result = await killChildProcess(asChildProcess(fake), 3000);
    expect(result).toBe(true);
  });
});

describe('SpawnRegistry', () => {
  let registry: SpawnRegistry;

  beforeEach(() => {
    registry = new SpawnRegistry();
  });

  function trackFakeAgent(agentId: string, opts: { exitAfterMs?: number | null } = {}): FakeChildProcess {
    const fake = new FakeChildProcess({ exitAfterMs: opts.exitAfterMs ?? null });
    const info: SpawnedAgentInfo = {
      type: 'claude-code',
      terminalName: 'mock-terminal',
      terminal: { dispose: () => {} } as unknown as import('vscode').Terminal,
      role: 'implementer',
      taskId: 'task-1',
      spawnedAt: Date.now(),
      process: asChildProcess(fake),
      pid: fake.pid,
    };
    registry.trackAgent(agentId, info);
    return fake;
  }

  it('tracks a spawned agent with its pid and process reference', () => {
    trackFakeAgent('agent-1');
    const info = registry.getSpawnedAgent('agent-1');
    expect(info).toBeDefined();
    expect(info?.pid).toBe(12345);
    expect(info?.process).toBeDefined();
  });

  it('stop() sends SIGTERM first', async () => {
    vi.useFakeTimers();
    const fake = trackFakeAgent('agent-1', { exitAfterMs: 50 });
    const stopPromise = registry.stop('agent-1');
    expect(fake.lastSignal).toBe('SIGTERM');
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;
    vi.useRealTimers();
  });

  it('does not send SIGKILL when the process exits within 3s', async () => {
    vi.useFakeTimers();
    const fake = trackFakeAgent('agent-1', { exitAfterMs: 500 });
    const stopPromise = registry.stop('agent-1');
    await vi.advanceTimersByTimeAsync(600);
    await stopPromise;
    expect(fake.lastSignal).toBe('SIGTERM');
    vi.useRealTimers();
  });

  it('sends SIGKILL when the process refuses to exit within 3s', async () => {
    vi.useFakeTimers();
    const fake = trackFakeAgent('agent-1', { exitAfterMs: null });
    const stopPromise = registry.stop('agent-1');
    expect(fake.lastSignal).toBe('SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(fake.lastSignal).toBe('SIGKILL');
    await vi.advanceTimersByTimeAsync(600);
    await stopPromise;
    vi.useRealTimers();
  });

  it('removes the agent from the registry after stop()', async () => {
    vi.useFakeTimers();
    trackFakeAgent('agent-1', { exitAfterMs: 50 });
    const stopPromise = registry.stop('agent-1');
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;
    expect(registry.getSpawnedAgent('agent-1')).toBeUndefined();
    vi.useRealTimers();
  });

  it('untrackAgent removes the agent and notifies listeners', () => {
    trackFakeAgent('agent-1');
    let notified = 0;
    registry.onChange(() => { notified++; });
    registry.untrackAgent('agent-1');
    expect(registry.getSpawnedAgent('agent-1')).toBeUndefined();
    expect(notified).toBe(1);
  });

  it('getAgentRoleMap returns the role for each spawned agent', () => {
    trackFakeAgent('agent-1');
    trackFakeAgent('agent-2');
    const map = registry.getAgentRoleMap();
    expect(map['agent-1']).toBe('implementer');
    expect(map['agent-2']).toBe('implementer');
  });

  it('trackAgent triggers onChange listeners', () => {
    let count = 0;
    registry.onChange(() => { count++; });
    trackFakeAgent('agent-1');
    expect(count).toBe(1);
  });
});

describe('linkSession', () => {
  const record = (over: Partial<SpawnedAgentInfo>): SpawnedAgentInfo =>
    ({ type: 'claude-code', terminalName: 'T', role: 'worker', taskId: '', spawnedAt: Date.now(), ...over });

  it('takes the worker of the claimed task, also an old one', () => {
    const registry = new SpawnRegistry();
    registry.trackAgent('w1', record({ taskId: '1.1', planId: 'p', spawnedAt: 1 }));
    registry.trackAgent('w2', record({ taskId: '1.2', planId: 'p' }));
    registry.trackAgent('other', record({ taskId: '1.1', planId: 'q' }));
    expect(registry.linkSession('s1', { planId: 'p', taskId: '1.1' })).toBe('w1');
    expect(registry.linkSession('s1', { planId: 'p', taskId: '1.2' })).toBe('w2');
    expect(registry.linkSession('w1')).toBe('w1');
  });

  it('ignores workers of another type or folder', () => {
    const registry = new SpawnRegistry();
    registry.trackAgent('w1', record({ cwd: '/a' }));
    expect(registry.linkSession('s1', { type: 'opencode', cwd: '/a' })).toBeNull();
    expect(registry.linkSession('s1', { type: 'claude-code', cwd: '/b' })).toBeNull();
    expect(registry.linkSession('s1', { type: 'claude-code', cwd: '/a/src' })).toBe('w1');
  });

  it('guesses only with a known type and folder, and gives a guess no rights', () => {
    const registry = new SpawnRegistry();
    registry.trackAgent('w1', record({ cwd: '/a', taskId: '1.1', planId: 'p' }));
    for (const hints of [{}, { type: 'claude-code' }, { cwd: '/a' }, { type: 'unknown', cwd: '/a' }, { planId: 'p', taskId: '1.2' }]) {
      expect(registry.linkSession('stranger', hints)).toBeNull();
    }
    const known = { type: 'claude-code', cwd: '/a' };
    expect(registry.linkSession('stranger', { ...known, planId: 'p', taskId: '1.2' })).toBe('w1');
    expect(registry.findRecord('stranger')).toBeDefined();
    expect(registry.findRecord('stranger', true)).toBeUndefined();

    expect(registry.linkSession('worker', { ...known, planId: 'p', taskId: '1.1' })).toBe('w1');
    expect(registry.findRecord('worker', true)?.taskId).toBe('1.1');
    expect(registry.findRecord('stranger')).toBeUndefined();
    expect(registry.linkSession('stranger', { planId: 'p', taskId: '1.1' })).toBeNull();
    expect(registry.findRecord('w1', true)).toBeDefined();
  });

  it('confirms its own guess when the session names the task, also in another window', () => {
    const registry = new SpawnRegistry();
    registry.trackAgent('w1', record({ cwd: '/a', taskId: '1.1', planId: 'p' }));
    registry.linkSession('worker', { type: 'claude-code', cwd: '/a' });
    registry.linkSession('worker', { planId: 'p', taskId: '1.1' });
    const other = new SpawnRegistry();
    other.restore(JSON.parse(JSON.stringify(registry.serialize())));
    expect(other.findRecord('worker', true)).toBeDefined();
    other.restore({ ...registry.serialize(), confirmedSessions: undefined });
    expect(other.findRecord('worker')).toBeDefined();
    expect(other.findRecord('worker', true)).toBeUndefined();
  });

  it('does not take a task number for a name when two plans have it', () => {
    const registry = new SpawnRegistry();
    registry.trackAgent('w1', record({ taskId: '1.1', planId: 'p' }));
    expect(registry.linkSession('s1', { taskId: '1.1' })).toBe('w1');
    registry.trackAgent('w2', record({ taskId: '1.2', planId: 'p' }));
    registry.trackAgent('w3', record({ taskId: '1.2', planId: 'q' }));
    expect(registry.linkSession('s2', { taskId: '1.2' })).toBeNull();
  });
});

describe('workers of several windows', () => {
  type Id = 'a' | 'b' | 'c';
  let root: string;
  let FOLDER: Record<Id, string>;
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  beforeEach(() => {
    vi.useFakeTimers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-workers-'));
    FOLDER = { a: path.join(root, 'a'), b: path.join(root, 'b'), c: path.join(root, 'c') };
    for (const folder of Object.values(FOLDER)) fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  interface TestWindow {
    workers: SpawnRegistry;
    windows: WindowRegistry;
    session: SessionWorkers;
    fromWindows: Map<string, (params: unknown, from: string) => unknown>;
    inWindow: Map<string, (params: unknown) => unknown>;
    started: SpawnOpts[];
    ended: Array<[string, SpawnExitReason, string[]]>;
  }

  /** Windows whose requests arrive at once. `lead` makes one the host, with the state of the last one. */
  function createSession(...ids: Id[]) {
    let host: Id | null = null;
    const open = new Set<Id>(ids);
    const gate = { wait: Promise.resolve() };
    const create = (id: Id): TestWindow => {
      const workers = new SpawnRegistry();
      const windows = new WindowRegistry();
      const fromWindows = new Map<string, (params: unknown, from: string) => unknown>();
      const inWindow = new Map<string, (params: unknown) => unknown>();
      const started: SpawnOpts[] = [];
      const ended: Array<[string, SpawnExitReason, string[]]> = [];
      workers.register({
        type: 'claude-code',
        isAvailable: async () => true,
        stop: async () => {},
        spawn: async (opts) => {
          await gate.wait;
          started.push(opts);
          const agentId = `worker-${id}-${started.length}`;
          const terminal = vscode.window.createTerminal({ name: agentId });
          workers.trackAgent(agentId, {
            type: 'claude-code', terminalName: agentId, terminal, role: 'worker', taskId: opts.taskId ?? '',
            spawnedAt: Date.now(), request: opts.request, cwd: opts.cwd, planId: opts.planId,
          });
          return { agentId, type: 'claude-code', status: 'spawned', message: 'ok' };
        },
      });
      workers.onAgentExit((agentId, _info, reason, sessions) => ended.push([agentId, reason, sessions]));
      const session = new SessionWorkers({
        windowId: id, workers, windows,
        requests: {
          handle: (method, run) => { fromWindows.set(method, run); },
          handleInWindow: (method, run) => { inWindow.set(method, run); },
          requestWindow: async (to, method, params) => {
            if (!open.has(to as Id)) throw new Error('The window is not connected');
            return json(await all[to as Id]!.inWindow.get(method)!(json(params)));
          },
        },
      });
      return { workers, windows, session, fromWindows, inWindow, started, ended };
    };
    const all: Partial<Record<Id, TestWindow>> = {};
    for (const id of ids) all[id] = create(id);

    const showWindows = (): void => {
      const { windows } = all[host!]!;
      for (const id of Object.keys(all) as Id[]) {
        if (open.has(id)) windows.set({ windowId: id, editorName: 'E', extensionVersion: '1', folders: [FOLDER[id]] });
        else windows.remove(id);
      }
    };
    const join = (id: Id): void => {
      open.add(id);
      showWindows();
      all[id]!.workers.restore(json(all[host!]!.workers.serialize()));
      all[id]!.session.follow({ request: async (method, params) => all[host!]!.fromWindows.get(method)!(json(params), id) });
    };
    const lead = (id: Id): Promise<void> => {
      if (host) all[id]!.workers.restore(json(all[host]!.workers.serialize()));
      if (host && host !== id) all[host]!.session.endLead();
      host = id;
      showWindows();
      const ready = all[id]!.session.lead();
      for (const other of open) if (other !== id) join(other);
      return ready;
    };
    const leave = (id: Id): void => {
      open.delete(id);
      if (id !== host) showWindows();
    };
    return { all: all as Record<Id, TestWindow>, lead, join, leave, gate };
  }

  const list = ({ workers }: { workers: SpawnRegistry }): string[] => [...workers.getSpawnedAgents().keys()];
  const task = (cwd: string): SpawnOpts => ({ prompt: 'go', cwd, planId: 'p', taskId: '1.1' });

  it('opens a worker in the window of its project, and stops and shows it from there', async () => {
    const { all: { a, b }, lead } = createSession('a', 'b');
    await lead('a');
    expect(await a.workers.spawn('claude-code', task(path.join(FOLDER.b, 'src')))).toMatchObject({ status: 'spawned', agentId: 'worker-b-1' });
    expect(a.started).toEqual([]);
    expect(a.workers.getSpawnedAgent('worker-b-1')).toMatchObject({ windowId: 'b', cwd: path.join(FOLDER.b, 'src') });
    const terminal = b.workers.getTerminal('worker-b-1')!;
    const [show, dispose] = [vi.spyOn(terminal, 'show'), vi.spyOn(terminal, 'dispose')];
    a.workers.linkSession('session-1', { type: 'claude-code', cwd: FOLDER.b });
    expect(await a.workers.showTerminal('session-1', true)).toBe('b');
    expect(show).toHaveBeenCalledWith(true);

    expect(await a.workers.stop('session-1')).toMatchObject({ stopped: true });
    expect(dispose).toHaveBeenCalled();
    expect(list(a)).toEqual([]);
    expect(a.ended).toEqual([['worker-b-1', 'process-exit', ['session-1']]]);
  });

  it('passes on only the known fields of a request', async () => {
    const { all: { b } } = createSession('b');
    const open = b.inWindow.get('workers.spawn')!;
    const extra = { envVars: { NODE_OPTIONS: '--require x' }, args: ['--evil'], role: 5, interactive: 'yes', request: { id: 1 } };
    await open({ type: 'claude-code', opts: { ...task(FOLDER.b), model: 'opus', ...extra } });
    expect(JSON.parse(JSON.stringify(b.started))).toEqual([{ ...task(FOLDER.b), model: 'opus', interactive: false }]);
    expect(() => open({ type: 'claude-code', opts: {} })).toThrow('no prompt');
  });

  it('opens a worker without a window for its folder in the host, and stops all workers', async () => {
    const { all: { a }, lead } = createSession('a', 'b');
    await lead('a');
    await a.workers.spawn('claude-code', { prompt: 'go', cwd: root });
    await a.workers.spawn('claude-code', { prompt: 'go', cwd: FOLDER.b });
    expect(list(a)).toEqual(['worker-a-1', 'worker-b-1']);
    expect(await a.workers.stopAll()).toMatchObject({ stopped: 2, total: 2, stubborn: [] });
    expect(list(a)).toEqual([]);
  });

  it('keeps workers when the host changes, and ends those that ended meanwhile', async () => {
    const { all: { a, b, c }, lead, leave } = createSession('a', 'b', 'c');
    await lead('a');
    await a.workers.spawn('claude-code', task(FOLDER.b));
    await a.workers.spawn('claude-code', task(FOLDER.b));
    await a.workers.spawn('claude-code', task(FOLDER.c));
    leave('a');
    b.session.follow({ request: () => Promise.reject(new Error('closed')) });
    b.workers.untrackAgent('worker-b-1');
    await lead('c');
    expect(list(c)).toEqual(['worker-b-2', 'worker-c-1']);
    expect(c.ended).toEqual([['worker-b-1', 'process-exit', []]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list(c)).toEqual(['worker-b-2', 'worker-c-1']);
    expect(await c.workers.stop('worker-b-2')).toMatchObject({ stopped: true });
  });

  it('does not start a worker twice when its host ended before the answer', async () => {
    const { all: { a, b, c }, lead, leave } = createSession('a', 'b', 'c');
    await lead('a');
    const before = a.workers.serialize();
    await a.workers.spawn('claude-code', task(FOLDER.b));
    // The next host knows nothing about it.
    a.workers.restore(before);
    leave('a');
    await lead('c');
    expect(list(c)).toEqual(['worker-b-1']);
    expect(await c.workers.spawn('claude-code', task(FOLDER.b))).toMatchObject({ status: 'spawned', agentId: 'worker-b-1' });
    expect(b.started).toHaveLength(1);
    // Only the repeated call gets it.
    expect(await c.workers.spawn('claude-code', task(FOLDER.b))).toMatchObject({ agentId: 'worker-b-2' });
  });

  it('waits for a worker that is still being opened when the host changes', async () => {
    const { all: { a, b, c }, lead, leave, gate } = createSession('a', 'b', 'c');
    await lead('a');
    let release!: () => void;
    gate.wait = new Promise((resolve) => { release = resolve; });
    void a.workers.spawn('claude-code', task(FOLDER.b));
    await vi.advanceTimersByTimeAsync(0);
    leave('a');
    await lead('c');
    const repeated = c.workers.spawn('claude-code', task(FOLDER.b));
    release();
    expect(await repeated).toMatchObject({ status: 'spawned', agentId: 'worker-b-1' });
    expect(b.started).toHaveLength(1);
    expect(list(c)).toEqual(['worker-b-1']);
  });

  it('starts equal workers on request, also after a host change when the answer had arrived', async () => {
    const { all: { a, b, c }, lead, leave } = createSession('a', 'b', 'c');
    await lead('a');
    const opts = { prompt: 'help', cwd: FOLDER.b };
    await Promise.all([a.workers.spawn('claude-code', opts), a.workers.spawn('claude-code', opts)]);
    expect(b.started).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    leave('a');
    await lead('c');
    await c.workers.spawn('claude-code', opts);
    expect(b.started).toHaveLength(3);
  });

  it('ends the workers of a window that stays away for 10 seconds', async () => {
    const { all: { a }, lead, leave, join } = createSession('a', 'b');
    await lead('a');
    await a.workers.spawn('claude-code', task(FOLDER.b));
    a.workers.linkSession('session-1', { type: 'claude-code', cwd: FOLDER.b });
    leave('b');
    await vi.advanceTimersByTimeAsync(9_000);
    join('b');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(list(a)).toEqual(['worker-b-1']);
    leave('b');
    expect((await a.workers.stop('worker-b-1')).message).toContain('does not answer');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(a.ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.ended).toEqual([['worker-b-1', 'window-closed', ['session-1']]]);
  });

  it('goes on counting the 10 seconds in the next host', async () => {
    const { all: { a, c }, lead, leave } = createSession('a', 'b', 'c');
    await lead('a');
    await a.workers.spawn('claude-code', task(FOLDER.a));
    await a.workers.spawn('claude-code', task(FOLDER.b));
    leave('b');
    await vi.advanceTimersByTimeAsync(6_000);
    leave('a');
    void lead('c');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(c.ended).toEqual([['worker-b-1', 'window-closed', []]]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(c.ended).toHaveLength(2);
    expect(a.ended).toEqual([]);
  });

  it('leaves a worker in the list when the editor closes its terminal with the window', async () => {
    const { all: { a, b }, lead } = createSession('a', 'b');
    await lead('a');
    await a.workers.spawn('claude-code', task(FOLDER.b));
    Object.assign(b.workers.getTerminal('worker-b-1')!, { exitStatus: { code: undefined, reason: vscode.TerminalExitReason.Shutdown } });
    b.workers.untrackAgent('worker-b-1');
    expect(list(a)).toEqual(['worker-b-1']);
  });

  it('gives the worktree of an ended worker to the next one for the task', async () => {
    const { all: { a, b }, lead, leave } = createSession('a', 'b');
    await lead('a');
    const worktrees = new WorktreeManager();
    const git = vi.spyOn(worktrees as unknown as { execGit(args: string[]): Promise<string> }, 'execGit').mockResolvedValue('');
    a.workers.worktreeManager = worktrees;
    a.workers.setDefaultIsolation('worktree');
    // Git would create the folder.
    git.mockImplementation(async (args) => {
      if (args[1] === 'add') fs.mkdirSync(path.join(FOLDER.b, args[2]), { recursive: true });
      return '';
    });
    await a.workers.spawn('claude-code', task(FOLDER.b));
    const [first] = worktrees.list();
    expect(first).toMatchObject({ agentId: 'worker-b-1', taskId: '1.1' });
    expect(b.started[0].cwd).toBe(first.path);
    leave('b');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worktrees.list()).toMatchObject([{ path: first.path, released: true }]);
    await a.workers.spawn('claude-code', task(FOLDER.b));
    expect(worktrees.list()).toMatchObject([{ path: first.path, agentId: 'worker-a-1', released: false }]);
    expect(git).toHaveBeenCalledTimes(1);
  });
});
