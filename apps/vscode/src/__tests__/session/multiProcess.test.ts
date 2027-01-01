/**
 * The shared session with every window as a real process, which can be closed,
 * killed or kept from answering. Agents and their hooks come in over HTTP.
 */
import { fork, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { outboxDir } from '../../hookOutbox';
import { writeHookScripts } from '../../hookScripts';
import { EventHorizonDB } from '../../persistence';
import { PlanBoardManager } from '../../planBoard';
import type { SessionSnapshot } from '../../session/stateHub';
import { completeGeneration, createGeneration, DATABASE_FILE, useGeneration } from '../../session/stateStore';
import type { CommandAnswer, HostRecord, WindowCommands, WindowConfig, WindowStatus } from './fixtures/windowProcess';

// Above the deadlines of until(), whose errors say what was missing.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const ENDS = ['close', 'kill'] as const;
type End = (typeof ENDS)[number];

const TAKEOVER_LIMIT_MS = 1000;
/** What the hook scripts allow for an answer. */
const ANSWER_MS = 1500;
const LARGE_BYTES = 200 * 1024 * 1024;
const TASKS = Array.from({ length: 400 }, (_, i) => `1.${i + 1}`);

let buildDir: string;
let root: string;
let commonDir: string;
let project: string;
let hostLog: string;
let port: number;
let accessToken: string;
let startupToken: string;
let planId: string;
/** Windows that afterRestart has opened. */
let restarts = 0;

const tempFolder = (prefix: string): string => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const removeFolder = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Microseconds on the clock that the windows use as well. */
const now = (): number => Number(process.hrtime.bigint() / 1000n);

type Nothing = false | null | undefined;

/** Resolves with the first value that is something. */
async function until<T>(condition: () => T | Nothing | Promise<T | Nothing>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await condition();
    if (value !== false && value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}\n${windows.map((w) => `── ${w.id}\n${w.output()}`).join('\n')}`);
    await pause(2);
  }
}

/**
 * Below the ports that systems hand out on their own: while no window holds it,
 * neither another test nor an outgoing connection may get it.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const candidate = 20_000 + Math.floor(Math.random() * 8000);
    const server = http.createServer();
    const free = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(candidate, '127.0.0.1', () => resolve(true));
    });
    if (!free) continue;
    await new Promise((resolve) => server.close(resolve));
    return candidate;
  }
}

beforeAll(async () => {
  buildDir = tempFolder('eh-window-build-');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'fixtures/windowProcess.ts')],
    outfile: path.join(buildDir, 'window.js'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    logLevel: 'error',
    alias: { vscode: path.resolve(__dirname, '../__mocks__/vscode.ts') },
    // The same as in scripts/build-extension.mjs.
    banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
    define: { 'import.meta.url': '__importMetaUrl' },
  });
  fs.copyFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'), path.join(buildDir, 'sql-wasm.wasm'));
  process.on('exit', killAll);
});

afterAll(() => {
  process.off('exit', killAll);
  removeFolder(buildDir);
});

beforeEach(async () => {
  root = tempFolder('eh-windows-');
  commonDir = path.join(root, 'common');
  project = path.join(root, 'project');
  hostLog = path.join(root, 'hosts.jsonl');
  fs.mkdirSync(project);
  fs.writeFileSync(hostLog, '');
  port = await freePort();
  owners.clear();
  tools.length = 0;
  nextTask = 0;
});

afterEach(async () => {
  try {
    expect(windows.map((w) => w.unexpectedEnd()).filter(Boolean)).toEqual([]);
    expectOneHostAtATime();
  } finally {
    const stopped = [...unfinished].map((work) => work.stop());
    killAll();
    await Promise.allSettled([...stopped, ...windows.splice(0).map((w) => w.ended)]);
    removeFolder(root);
  }
});

// ── Windows ─────────────────────────────────────────────────────────────────

interface Window {
  id: string;
  process: ChildProcess;
  ask<K extends keyof WindowCommands>(command: K, params?: WindowCommands[K]['params']): Promise<WindowCommands[K]['result']>;
  /** Ends the process at once, without any work of its own. */
  kill(): Promise<void>;
  close(): Promise<void>;
  ended: Promise<void>;
  killedAt: number | null;
  /** The last lines that the window has written. */
  output(): string;
  unexpectedEnd(): string | null;
}

interface WindowOptions {
  /** Windows of one editor share its storage folder. */
  editor?: string;
  savedState?: Record<string, unknown>;
}

const windows: Window[] = [];

const runningHooks = new Set<ChildProcess>();

function killAll(): void {
  for (const child of [...windows.map((window) => window.process), ...runningHooks]) child.kill('SIGKILL');
}

/** Every place where a program looks for the user's files. */
function isolatedEnvironment(): NodeJS.ProcessEnv {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
  return { ...process.env, NODE_OPTIONS: '', ...Object.fromEntries(names.map((name) => [name, home])) };
}

/** A process that has loaded everything and waits for the command to start. */
function openWindow(id: string, { editor = 'editor', savedState = {} }: WindowOptions = {}): Window {
  const config: WindowConfig = {
    windowId: id, root, commonDir, port, hostLog, savedState,
    storageDir: path.join(root, editor),
    folder: path.join(root, `folder-${id}`),
  };
  fs.mkdirSync(config.storageDir, { recursive: true });
  fs.mkdirSync(config.folder, { recursive: true });
  const configFile = path.join(root, `${id}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config));

  const child = fork(path.join(buildDir, 'window.js'), [configFile], { cwd: root, env: isolatedEnvironment(), execArgv: [], silent: true });
  let output = '';
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (text) => { output = (output + String(text)).slice(-4000); });
  const waiting = new Map<number, { resolve(result: unknown): void; reject(err: Error): void }>();
  child.on('message', ({ id: number, result, error }: CommandAnswer) => {
    const open = waiting.get(number);
    waiting.delete(number);
    if (error === undefined) open?.resolve(result);
    else open?.reject(new Error(`${id}: ${error}`));
  });
  let expected = false;
  let end: string | null = null;
  const ended = new Promise<void>((resolve) => {
    child.on('exit', (code, signal) => {
      end = `${id} ended with ${signal ?? code}\n${output}`;
      for (const { reject } of waiting.values()) reject(new Error(end));
      resolve();
    });
  });

  let commands = 0;
  const window: Window = {
    id,
    process: child,
    ask: (command, params) => new Promise((resolve, reject) => {
      if (end) return reject(new Error(end));
      const number = ++commands;
      waiting.set(number, { resolve: resolve as (result: unknown) => void, reject });
      child.send({ id: number, command, params }, (err) => { if (err) reject(err); });
    }),
    kill: () => {
      expected = true;
      window.killedAt = now();
      child.kill('SIGKILL');
      return ended;
    },
    close: async () => {
      expected = true;
      await window.ask('close');
      await ended;
    },
    ended,
    killedAt: null,
    output: () => output,
    unexpectedEnd: () => (expected ? null : end),
  };
  windows.push(window);
  return window;
}

/** All of them start at the same moment. The host is the first in the result. */
async function startWindows(ids: string[], options?: (id: string) => WindowOptions): Promise<Window[]> {
  const opened = ids.map((id) => openWindow(id, options?.(id)));
  await Promise.all(opened.map((window) => window.ask('status')));
  await Promise.all(opened.map((window) => window.ask('start')));
  const host = await joined(opened);
  startupToken = (await host.ask('status')).token!;
  return [host, ...opened.filter((window) => window !== host)];
}

/** Waits until the given windows, and no others, form one session. Returns the host. */
async function joined(all: Window[]): Promise<Window> {
  const ids = all.map((window) => window.id).sort();
  let seen: WindowStatus[] = [];
  const status = async () => {
    seen = await Promise.all(all.map((window) => window.ask('status')));
    const hosts = all.filter((_, i) => seen[i].role === 'host');
    const complete = seen.every((s) => ['host', 'replica'].includes(s.role) && isDeepStrictEqual(s.windows, ids));
    return complete && hosts.length === 1 ? hosts[0] : null;
  };
  return until(status, `${ids.join(', ')} form one session`).catch((err: Error) => {
    throw new Error(`${err.message}\n${JSON.stringify(seen.map(({ role, problem, windows: known }) => ({ role, problem, known })))}`);
  });
}

/** Waits until all have the same state and events, and returns the state. */
async function sameState(all: Window[]): Promise<SessionSnapshot> {
  let different: string[] = [];
  const compare = async () => {
    const [first, ...others] = await Promise.all(all.map((window) => window.ask('state')));
    different = others.flatMap((state) => [
      ...(state.epoch === first.epoch && state.seq === first.seq ? [] : ['position']),
      ...Object.keys(first.slices).filter((id) => !isDeepStrictEqual(state.slices[id], first.slices[id])),
    ]);
    if (different.length > 0) return null;
    const events = await Promise.all(all.map(async (window) => (await window.ask('status')).lastEvent));
    if (new Set(events).size > 1) different = ['events'];
    return different.length === 0 ? first : null;
  };
  return until(compare, 'all windows have the same state').catch((err: Error) => {
    throw new Error(`${err.message}\nDifferent: ${[...new Set(different)].join(', ')}`);
  });
}

interface HostTime {
  windowId: string;
  from: number;
  to: number;
}

/** When each window held the port, in order. */
function hostTimes(): HostTime[] {
  const times: HostTime[] = [];
  for (const line of fs.readFileSync(hostLog, 'utf8').split('\n').slice(0, -1)) {
    const { windowId, event, at } = JSON.parse(line) as HostRecord;
    if (event === 'bound') times.push({ windowId, from: at, to: windows.find((w) => w.id === windowId)?.killedAt ?? Infinity });
    else times.filter((time) => time.windowId === windowId).at(-1)!.to = at;
  }
  return times.sort((a, b) => a.from - b.from);
}

function expectOneHostAtATime(): void {
  const times = hostTimes();
  times.slice(1).forEach((time, i) => {
    expect(time.from, `${time.windowId} became host while ${times[i].windowId} was host`).toBeGreaterThanOrEqual(times[i].to);
  });
}

// ── Agents ──────────────────────────────────────────────────────────────────

interface Answer {
  status: number;
  text: string;
}

/** Always a new connection, like the hooks. Null without an answer. */
function post(route: string, body: unknown, token: string, headers: Record<string, string> = {}): Promise<Answer | null> {
  return new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1', port, path: route, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (part: string) => { text += part; });
      response.on('end', () => done({ status: response.statusCode!, text }));
      response.on('error', () => done(null));
      response.on('close', () => done(null));
    });
    const done = (answer: Answer | null) => {
      clearTimeout(timer);
      resolve(answer);
      request.destroy();
    };
    const timer = setTimeout(() => done(null), ANSWER_MS);
    request.on('error', () => done(null));
    request.end(JSON.stringify(body));
  });
}

/** The agents keep this token when the host changes. */
async function logIn(): Promise<void> {
  const answer = await post('/oauth/token', { grant_type: 'client_credentials', client_id: 'x', client_secret: startupToken }, '');
  accessToken = (JSON.parse(answer!.text) as { access_token: string }).access_token;
}

/** Null when no window has taken the call, so that the agent must repeat it. */
async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const answer = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, accessToken);
  if (!answer || answer.status === 503 || answer.status === 429) return null;
  if (answer.status !== 200) throw new Error(`${name} was answered with ${answer.status}: ${answer.text}`);
  const { result } = JSON.parse(answer.text) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const callUntilAnswered = (name: string, args: Record<string, unknown>) => until(() => callTool(name, args), `an answer to ${name}`);

async function loadPlan(): Promise<void> {
  const content = `# Plan\n${TASKS.map((id) => `- [ ] ${id} Task`).join('\n')}\n`;
  planId = (await callUntilAnswered('eh_load_plan', { agent_id: 'orchestrator', content })).plan_id as string;
}

/** Task → its owner according to the first answer that an agent got. */
const owners = new Map<string, string>();
let nextTask = 0;
const newTask = (): string => TASKS[nextTask++];

/** False when the call was not answered. A refusal counts too: it names the owner. */
async function claim(taskId: string, agentId: string): Promise<boolean> {
  const answer = await callTool('eh_claim_task', { plan_id: planId, task_id: taskId, agent_id: agentId, agent_name: agentId });
  if (!answer) return false;
  const owner = answer.claimed ? agentId : (answer.task as { assignee?: string } | undefined)?.assignee;
  if (!owner) throw new Error(`Task ${taskId} has no owner: ${JSON.stringify(answer)}`);
  if (!owners.has(taskId)) owners.set(taskId, owner);
  expect(owner, `the owner of ${taskId}`).toBe(owners.get(taskId));
  return true;
}

const claimUntilAnswered = (taskId: string, agentId: string) => until(() => claim(taskId, agentId), `an answer for task ${taskId}`);

/** Every claim that an agent knows of exists in the state. */
function expectClaims({ slices }: SessionSnapshot): void {
  const [{ tasks }] = (slices.plans as { boards: Array<{ tasks: Array<{ id: string; assignee: string | null }> }> }).boards;
  const assigned = new Map(tasks.map((task) => [task.id, task.assignee]));
  expect([...owners].filter(([id, owner]) => assigned.get(id) !== owner)).toEqual([]);
}

interface Work {
  stop(): Promise<void>;
}

/** Work that a failed test has left running. */
const unfinished = new Set<Work>();

/** Runs `work` again and again for each worker, until stopped or until the test ends. */
function keepBusy(workers: number, work: (worker: number) => Promise<void>): Work {
  let busy = true;
  const all = Promise.all(Array.from({ length: workers }, async (_, worker) => {
    while (busy) await work(worker);
  }));
  all.catch(() => { /* reported by stop */ });
  const running: Work = {
    stop: async () => {
      busy = false;
      unfinished.delete(running);
      await all;
    },
  };
  unfinished.add(running);
  return running;
}

// ── Takeover ────────────────────────────────────────────────────────────────

/** Milliseconds from the order to end `host` until another window has confirmed a claim. */
async function measureTakeover(host: Window, end: End): Promise<number> {
  const taskId = newTask();
  const from = now();
  const ended = end === 'kill' ? host.kill() : host.close();
  const answeredAt = await until(async () => {
    const sentAt = now();
    if (!(await claim(taskId, 'agent-1'))) return null;
    const answered = now();
    // The old host may still have answered.
    const last = hostTimes().at(-1)!;
    return last.windowId !== host.id && last.from <= sentAt ? answered : null;
  }, `a takeover after ${host.id} has ended`);
  await ended;
  return (answeredAt - from) / 1000;
}

/**
 * Reloads the only window several times: it closes, and another process starts
 * the session at once. Programs take the time of a start of their own; this is
 * the time in which no agent is served because of the session.
 */
async function measureReloads(host: Window, count: number): Promise<{ last: Window; closing: number[]; total: number[] }> {
  const closing: number[] = [];
  const total: number[] = [];
  for (let round = 1; round <= count; round++) {
    const next = openWindow(`reload-${round}`);
    await next.ask('status');
    await until(async () => (await host.ask('status')).databaseOpen, 'the database is open');
    await simulatedHook(0);
    const from = now();
    await host.close();
    closing.push((now() - from) / 1000);
    await next.ask('start');
    await claimUntilAnswered(newTask(), 'agent-1');
    total.push((now() - from) / 1000);
    host = next;
  }
  return { last: host, closing, total };
}

/** One slow round on a busy computer does not count. */
function expectFast(what: string, times: number[]): void {
  console.info(`${what}: ${times.map(Math.round).join(', ')} ms`);
  const median = [...times].sort((a, b) => a - b)[Math.floor((times.length - 1) / 2)];
  expect(median, `${what}: ${times.map(Math.round).join(', ')} ms`).toBeLessThan(TAKEOVER_LIMIT_MS);
}

// ── Hook reports ────────────────────────────────────────────────────────────

/** Name of the tool in each report; no two reports have the same. */
const tools: string[] = [];

function nextReport(worker: number): { tool: string; payload: string } {
  const tool = `Tool-${tools.length + 1}`;
  tools.push(tool);
  return { tool, payload: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, session_id: `agent-${worker}`, cwd: project }) };
}

function storeReport(id: string, time: number, payload: string): void {
  const dir = outboxDir(commonDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.tmp`), payload);
  fs.renameSync(path.join(dir, `${id}.tmp`), path.join(dir, `${time}-${id}.claude.json`));
}

/** What a hook does, without the time that it takes to start a shell. */
async function simulatedHook(worker: number): Promise<void> {
  const { tool, payload } = nextReport(worker);
  const id = `report-of-${tool}`;
  const time = Date.now();
  const answer = await post('/claude', JSON.parse(payload), startupToken, { 'X-EH-Report-Id': id });
  if (!answer || answer.status === 503 || answer.status === 429) storeReport(id, time, payload);
  else if (answer.status !== 200) throw new Error(`The report was answered with ${answer.status}: ${answer.text}`);
  // Below the limit of requests per second, so that most reports are answered.
  await pause(25);
}

const canRun = (command: string, ...args: string[]): boolean => spawnSync(command, args).status === 0;
/** Without sh, this is Windows, which always has PowerShell. */
const HOOK: [string, ...string[]] = canRun('sh', '-c', 'command -v curl > /dev/null')
  ? ['sh', 'eh-hook.sh', '/claude']
  : ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'eh-hook.ps1'];

function realHook(worker: number): Promise<void> {
  const { payload } = nextReport(worker);
  const [command, ...args] = HOOK;
  const inFolder = args.map((arg) => (/^eh-hook/.test(arg) ? path.join(commonDir, arg).split('\\').join('/') : arg));
  return new Promise((resolve, reject) => {
    const child = spawn(command, inFolder, { env: isolatedEnvironment(), stdio: ['pipe', 'ignore', 'ignore'] });
    runningHooks.add(child);
    child.on('error', reject);
    child.on('exit', (code) => {
      runningHooks.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`The hook ended with ${code}`));
    });
    child.stdin.end(payload);
  });
}

const countToolCalls = async (window: Window): Promise<number> =>
  Object.values((await window.ask('status')).toolCalls).reduce((sum, count) => sum + count, 0);

// ── Saved data ──────────────────────────────────────────────────────────────

const currentDir = (): string =>
  path.join(commonDir, (JSON.parse(fs.readFileSync(path.join(commonDir, 'current.json'), 'utf8')) as { generation: string }).generation);

const mergedEditors = (): number =>
  (JSON.parse(fs.readFileSync(path.join(currentDir(), 'merged-sources.json'), 'utf8')) as string[]).length;

/** Call it when all windows are closed: what the next window has in its database, and again the one after it. */
async function afterRestart<K extends 'storedTools' | 'storedEvents'>(command: K, params?: WindowCommands[K]['params']): Promise<string[]> {
  const results: string[][] = [];
  for (let round = 0; round < 2; round++) {
    const [window] = await startWindows([`after-${++restarts}`]);
    await until(async () => (await window.ask('status')).databaseOpen, 'the database is open');
    results.push((await window.ask(command, params)).sort());
    await window.close();
  }
  expect(results[1]).toEqual(results[0]);
  return results[0];
}

/** Each window has then been host with an open database. */
async function closeOneByOne(open: Window[]): Promise<void> {
  for (let rest = open; rest.length > 0;) {
    const host = await joined(rest);
    await until(async () => (await host.ask('status')).databaseOpen, 'the database is open');
    await host.close();
    rest = rest.filter((window) => window !== host);
  }
}

/** Call it when all windows are closed. */
async function expectStoredReports(since = 0): Promise<void> {
  expect(await afterRestart('storedTools', since)).toEqual([...tools].sort());
}

const SIX = ['a', 'b', 'c', 'd', 'e', 'f'];

// ── Tests ───────────────────────────────────────────────────────────────────

describe('six windows', () => {
  it('agree on one host when they start at the same moment', async () => {
    const all = await startWindows(SIX);
    expect(hostTimes()).toHaveLength(1);
    await sameState(all);
    const statuses = await Promise.all(all.map((window) => window.ask('status')));
    expect(statuses.map((status) => status.role)).toEqual(['host', ...Array<string>(5).fill('replica')]);
    expect(new Set(statuses.map((status) => status.token))).toEqual(new Set([startupToken]));
  });

  it('have the same state', async () => {
    const all = await startWindows(SIX);
    await logIn();
    await loadPlan();
    await Promise.all(['agent-0', 'agent-1', 'agent-2'].map(async (agentId, worker) => {
      await simulatedHook(worker);
      await claimUntilAnswered(newTask(), agentId);
      await callUntilAnswered('eh_send_message', { agent_id: agentId, to_agent_id: 'orchestrator', message: 'Hello' });
      await callUntilAnswered('eh_write_shared', { agent_id: agentId, key: `note of ${agentId}`, value: 'v', scope: 'workspace' });
    }));
    const state = await sameState(all);
    expectClaims(state);
    for (const window of all) expect(await countToolCalls(window)).toBe(3);
    expect(JSON.stringify(state.slices.knowledge)).toContain('note of agent-2');
    expect(JSON.stringify(state.slices.messages)).toContain('Hello');
  });

  it.each(ENDS)('serve agents again within a second after each host, down to the last window (%s)', async (end) => {
    let open = await startWindows(SIX);
    await logIn();
    await loadPlan();
    const times: number[] = [];
    while (open.length > 1) {
      const host = await joined(open);
      await claimUntilAnswered(newTask(), 'agent-2');
      times.push(await measureTakeover(host, end));
      open = open.filter((window) => window !== host);
    }
    expectClaims(await open[0].ask('state'));
    expect(owners.size).toBe(10);
    expect(hostTimes()).toHaveLength(6);
    expectFast(`takeover after a ${end}`, times);
  });
});

describe('a reload of the only window', () => {
  it('serves agents again within a second, with everything from before', async () => {
    const [host] = await startWindows(['a']);
    await logIn();
    await loadPlan();
    const { last, closing, total } = await measureReloads(host, 5);
    expectFast('close of the only window', closing);
    expectFast('reload of the only window', total);
    expectClaims(await last.ask('state'));
    expect(await countToolCalls(last)).toBe(tools.length);
    await last.close();
    await expectStoredReports();
  });
});

describe('a stream of claims', () => {
  it('loses no confirmed claim and gives no task to two agents when hosts are killed', async () => {
    let open = await startWindows(['a', 'b', 'c', 'd']);
    await logIn();
    await loadPlan();
    // All agents want the same task at the same moment, and each time another one asks first.
    const ids = ['agent-0', 'agent-1', 'agent-2', 'agent-3'];
    const agents = keepBusy(2, async () => {
      const taskId = newTask();
      ids.push(ids.shift()!);
      await Promise.all(ids.map((agentId) => claimUntilAnswered(taskId, agentId)));
      await pause(25);
    });
    for (let kills = 0; kills < 3; kills++) {
      const host = await joined(open);
      const before = owners.size;
      await until(() => owners.size >= before + 20, 'more claims');
      await host.kill();
      open = open.filter((window) => window !== host);
      const during = owners.size;
      await until(() => owners.size >= during + 20, 'claims in the next host');
    }
    await agents.stop();
    const state = await open[0].ask('state');
    expectClaims(state);
    expect(new Set(owners.values()).size).toBeGreaterThan(1);
  });
});

describe('hook reports without a break', () => {
  // Starting a shell takes up to half a second on Windows, and far longer on a busy computer.
  it.each([['simulated hooks', simulatedHook, 40], ['the real hook script', realHook, 8]] as const)('are stored exactly once over a kill and a close, from %s', async (_name, hook, count) => {
    let open = await startWindows(['a', 'b', 'c']);
    await writeHookScripts(commonDir, port, startupToken);
    const hooks = keepBusy(4, hook);
    for (const end of ['kill', 'close'] as const) {
      const host = await joined(open);
      const before = tools.length;
      await until(() => tools.length >= before + count, 'more reports', 90_000);
      await host[end]();
      open = open.filter((window) => window !== host);
      await joined(open);
      const during = tools.length;
      await until(() => tools.length >= during + count, 'reports to the next host', 90_000);
    }
    await hooks.stop();
    const reports = () => fs.readdirSync(outboxDir(commonDir)).filter((name) => name.endsWith('.json'));
    // Well before the folder is read again without any sign of a new report.
    await until(() => reports().length === 0, 'the stored reports are read', 3000);
    expect(await countToolCalls(open[0])).toBe(tools.length);
    await closeOneByOne(open);
    await expectStoredReports();
  });
});

describe('a window that hangs', () => {
  const HANGS = process.platform === 'win32' ? ['a busy loop'] : ['a busy loop', 'SIGSTOP'];

  async function hang(window: Window, how: string): Promise<() => void> {
    if (how === 'SIGSTOP') {
      window.process.kill('SIGSTOP');
      return () => { window.process.kill('SIGCONT'); };
    }
    const file = path.join(root, 'hang');
    fs.writeFileSync(file, '');
    await window.ask('hang', file);
    return () => fs.rmSync(file);
  }

  it.each(HANGS)('does not hold up the others and catches up with the next host (%s)', async (how) => {
    const [host, hanging, next] = await startWindows(['a', 'b', 'c']);
    await logIn();
    await loadPlan();
    const wakeUp = await hang(hanging, how);
    await until(async () => {
      await claimUntilAnswered(newTask(), 'agent-2');
      return !(await host.ask('status')).windows.includes(hanging.id);
    }, 'the host goes on without it');
    console.info(`takeover while a window hangs: ${Math.round(await measureTakeover(host, 'kill'))} ms`);
    await claimUntilAnswered(newTask(), 'agent-2');
    wakeUp();
    expect(await joined([next, hanging])).toBe(next);
    expectClaims(await sameState([next, hanging]));
  });
});

describe('after all windows have closed', () => {
  it('goes on with the same state, tokens and history', async () => {
    const first = await startWindows(['a', 'b', 'c']);
    await logIn();
    await loadPlan();
    const agents = keepBusy(2, async (worker) => {
      await claimUntilAnswered(newTask(), `agent-${worker}`);
      await simulatedHook(worker);
    });
    await until(() => tools.length >= 20, 'some work');
    await agents.stop();
    await Promise.all(first.map((window) => window.close()));

    const second = await startWindows(['d', 'e']);
    await claimUntilAnswered(newTask(), 'agent-1');
    await until(async () => (await countToolCalls(second[0])) === tools.length, 'the stored reports are read');
    expectClaims(await sameState(second));
    await closeOneByOne(second);
    await expectStoredReports();
  });
});

describe('two editors with old data', () => {
  const event = (id: string) => ({
    id, agentId: `agent-${id}`, agentName: 'One', agentType: 'claude-code' as const, type: 'agent.spawn' as const, timestamp: Date.now(), payload: {},
  });

  async function oldEditor(name: string): Promise<WindowOptions> {
    const plans = new PlanBoardManager();
    plans.loadPlan(`# Plan of ${name}\n- [ ] 1.1 Old task\n`, `${name}.md`, 'orchestrator', project);
    fs.mkdirSync(path.join(root, name));
    const db = await EventHorizonDB.create();
    for (const id of [`old-${name}`, 'old-both']) db.insertEvent(event(id));
    fs.writeFileSync(path.join(root, name, DATABASE_FILE), db.save());
    db.close();
    return { editor: name, savedState: { planBoards: plans.serialize(), eventServerToken: Buffer.from(name.padEnd(24, '.')).toString('hex') } };
  }

  const planNames = ({ slices }: SessionSnapshot): string[] =>
    (slices.plans as { boards: Array<{ name: string }> }).boards.map((board) => board.name).sort();

  it('get one session with the data of both, once', async () => {
    const editors: Record<string, WindowOptions> = { a: await oldEditor('one'), b: await oldEditor('two') };
    const oldFiles = ['one', 'two'].map((name) => path.join(root, name, DATABASE_FILE));
    const before = oldFiles.map((file) => fs.readFileSync(file));
    const first = await startWindows(['a', 'b'], (id) => editors[id]);
    await until(() => mergedEditors() === 2, 'the data of both editors');
    expect(planNames(await sameState(first))).toEqual(['Plan of one', 'Plan of two']);
    // Other users of the computer may have read the tokens of earlier versions.
    expect(Object.values(editors).map((editor) => editor.savedState!.eventServerToken)).not.toContain(startupToken);
    await closeOneByOne(first);
    const ids = () => afterRestart('storedEvents');
    expect(await ids()).toEqual(['old-both', 'old-one', 'old-two']);

    const generation = currentDir();
    const second = await startWindows(['c', 'd'], (id) => editors[id === 'c' ? 'a' : 'b']);
    expect(planNames(await sameState(second))).toEqual(['Plan of one', 'Plan of two']);
    await closeOneByOne(second);
    expect(currentDir()).toBe(generation);
    expect(await ids()).toEqual(['old-both', 'old-one', 'old-two']);
    expect(oldFiles.map((file, i) => fs.readFileSync(file).equals(before[i]))).toEqual([true, true]);
  });
});

describe('with a large database', () => {
  async function createLargeDatabase(): Promise<void> {
    fs.mkdirSync(commonDir);
    const created = await createGeneration(commonDir);
    const db = await EventHorizonDB.create();
    // One long word, so that the search index stays small.
    const filler = 'x'.repeat(50_000);
    db.atomically(() => {
      for (let i = 0; i * filler.length < LARGE_BYTES; i++) {
        db.insertEvent({
          id: `large-${i}`, agentId: 'agent-0', agentName: 'One', agentType: 'claude-code', type: 'tool.call',
          timestamp: Date.now() - 60_000, payload: { filler },
        });
      }
    });
    fs.writeFileSync(path.join(created.dir, DATABASE_FILE), db.save());
    db.close();
    useGeneration(commonDir, await completeGeneration(created, []));
  }

  it('serves agents again within a second', async () => {
    const startedAt = Date.now();
    await createLargeDatabase();
    let open = await startWindows(['a', 'b', 'c', 'd', 'e']);
    await logIn();
    await loadPlan();
    await until(() => mergedEditors() === 1, 'the old data of the editor is merged');
    expect(fs.statSync(path.join(currentDir(), DATABASE_FILE)).size).toBeGreaterThan(LARGE_BYTES * 0.9);

    const times: Record<End, number[]> = { close: [], kill: [] };
    for (const end of ['close', 'kill', 'close', 'kill'] as const) {
      const host = await joined(open);
      // The next host has the longest work before it when this one had everything open.
      await until(async () => (await host.ask('status')).databaseOpen, 'the database is open');
      await simulatedHook(0);
      times[end].push(await measureTakeover(host, end));
      open = open.filter((window) => window !== host);
    }
    for (const end of ENDS) expectFast(`takeover with a large database after a ${end}`, times[end]);
    const { last, closing, total } = await measureReloads(open[0], 3);
    expectFast('close of the only window with a large database', closing);
    expectFast('reload of the only window with a large database', total);
    await last.close();
    await expectStoredReports(startedAt);
  });
});
