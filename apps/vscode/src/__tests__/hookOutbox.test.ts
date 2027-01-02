/**
 * Hook reports that could not be delivered: the real hooks of Claude Code,
 * Cursor and Copilot store them, drainOutbox delivers them in order, and the
 * server counts each one once. The OpenCode plugin is in openCodePlugin.test.ts.
 *
 * The home folder is a throwaway folder whose name has a space and non-ASCII
 * letters, and the hooks get a free port instead of 28765.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { AgentEvent } from '@event-horizon/core';
import { drainOutbox, outboxDir, OUTBOX_MAX_AGE_MS, OUTBOX_MAX_BYTES } from '../hookOutbox.js';
import { hookScriptsCurrent, reportCommand, runsHookScript, writeHookScripts } from '../hookScripts.js';
import { __hookTestables, hasStaleClaudeCodeHooks, type HookShell } from '../setupHooks.js';
import {
  _clearRateLimits, _clearSeenReports, _resetKnowledgeSent, isRateLimited, RATE_LIMIT_RPS, sharedKnowledge, deliverStoredReport, getAuthToken, setServing, startEventServer, stopEventServer,
} from '../eventServer.js';

const FILE = /^(\d{13})-([A-Za-z0-9-]{8,64})\.(claude|cursor|copilot|opencode)\.json$/;
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

let root: string;
let common: string;
let outbox: string;

const stored = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((n) => n !== 'bad').sort() : []);
const inBad = () => (fs.existsSync(path.join(outbox, 'bad')) ? fs.readdirSync(path.join(outbox, 'bad')) : []);

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'eh José Ω-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  if (os.homedir() !== root) throw new Error('The tests would use the real home folder');
  common = path.join(root, '.event-horizon');
  outbox = outboxDir(common);
});

/** Not rmSync, which fails silently on Windows when the path has non-ASCII letters. */
const clear = (dir: string) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

beforeEach(async () => {
  await clear(outbox);
  fs.mkdirSync(outbox, { recursive: true });
  _clearSeenReports();
  _clearRateLimits();
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  for (const [name, value] of Object.entries(realHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  __hookTestables.setHookShell(null);
  await clear(root);
});

// ── drainOutbox ─────────────────────────────────────────────────────────────

const NOW = Date.now();
function put(time: number, id: string, route = 'claude', content: string = JSON.stringify({ id })): string {
  const name = `${time}-${id}.${route}.json`;
  fs.writeFileSync(path.join(outbox, name), content);
  return name;
}

describe('drainOutbox', () => {
  it('delivers in time order with route, ID, payload and time, and deletes the files', async () => {
    put(NOW - 1000, 'report-c', 'opencode');
    put(NOW - 3000, 'report-b', 'cursor');
    put(NOW - 5000, 'report-z', 'claude', '\uFEFF{"text":"José Ω"}');
    const got: unknown[] = [];
    const count = await drainOutbox(outbox, async (...report) => { got.push(report); });
    expect(count).toBe(3);
    expect(got).toEqual([
      ['claude', 'report-z', { text: 'José Ω' }, NOW - 5000],
      ['cursor', 'report-b', { id: 'report-b' }, NOW - 3000],
      ['opencode', 'report-c', { id: 'report-c' }, NOW - 1000],
    ]);
    expect(stored()).toEqual([]);
  });

  it('does nothing without a folder', async () => {
    expect(await drainOutbox(path.join(root, 'missing'), async () => {})).toBe(0);
  });

  it('delivers once when called twice at the same time', async () => {
    for (let i = 0; i < 20; i++) put(NOW - 1000 + i, `report-${i}`);
    const got: string[] = [];
    const deliver = async (_route: string, id: string) => {
      await new Promise((resolve) => setImmediate(resolve));
      got.push(id);
    };
    const counts = await Promise.all([drainOutbox(outbox, deliver), drainOutbox(outbox, deliver)]);
    expect(counts).toEqual([20, 0]);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => `report-${i}`));
  });

  it('keeps a report whose delivery fails, and all later ones', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put(NOW - 3, 'report-1');
    const second = put(NOW - 2, 'report-2');
    const third = put(NOW - 1, 'report-3');
    const got: string[] = [];
    let broken = true;
    const deliver = async (_route: string, id: string) => {
      if (broken && id === 'report-2') throw new Error('not now');
      got.push(id);
    };
    expect(await drainOutbox(outbox, deliver)).toBe(1);
    expect(stored()).toEqual([second, third]);
    broken = false;
    expect(await drainOutbox(outbox, deliver)).toBe(2);
    expect(got).toEqual(['report-1', 'report-2', 'report-3']);
  });

  it('moves damaged files and unknown names to bad and leaves unfinished files alone', async () => {
    const damaged = [
      put(NOW, 'report-1', 'claude', '{"half":'),
      put(NOW, 'report-2', 'claude', ''),
      put(NOW, 'report-3', 'claude', 'null'),
      put(NOW, 'report-4', 'lock'),
      put(NOW, '..report'),
    ];
    fs.writeFileSync(path.join(outbox, 'unfinished.tmp'), '{');
    const deliver = vi.fn(async () => {});
    expect(await drainOutbox(outbox, deliver)).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    expect(inBad().sort()).toEqual(damaged.sort());
    expect(stored()).toEqual(['unfinished.tmp']);
  });

  it('deletes reports after 7 days, abandoned temporary files, and old files in bad', async () => {
    put(NOW - OUTBOX_MAX_AGE_MS - 60_000, 'report-old');
    put(NOW - OUTBOX_MAX_AGE_MS + 60_000, 'report-new');
    const abandoned = path.join(outbox, 'abandoned.tmp');
    const oldBad = path.join(outbox, 'bad', 'old.json');
    fs.mkdirSync(path.join(outbox, 'bad'));
    for (const file of [abandoned, oldBad]) {
      fs.writeFileSync(file, '{');
      const time = new Date(NOW - OUTBOX_MAX_AGE_MS - 60_000);
      fs.utimesSync(file, time, time);
    }
    const got: string[] = [];
    await drainOutbox(outbox, async (_route, id) => { got.push(id); });
    expect(got).toEqual(['report-new']);
    expect(stored()).toEqual([]);
    expect(inBad()).toEqual([]);
  });

  it('deletes the oldest reports above 50 MB', async () => {
    const big = JSON.stringify({ text: 'x'.repeat(OUTBOX_MAX_BYTES / 5) });
    for (let i = 1; i <= 6; i++) put(NOW - 10 + i, `report-${i}`, 'claude', big);
    const got: string[] = [];
    await drainOutbox(outbox, async (_route, id) => { got.push(id); });
    expect(got).toEqual(['report-3', 'report-4', 'report-5', 'report-6']);
  });

  it('follows no links', async () => {
    const secret = path.join(root, 'secret');
    fs.mkdirSync(secret, { recursive: true });
    const target = path.join(secret, `${NOW}-report-1.claude.json`);
    fs.writeFileSync(target, '{"secret":true}');
    const deliver = vi.fn(async () => {});
    const linkedFolder = path.join(root, 'linked-outbox');
    // A junction needs no special rights on Windows; a link to a file does.
    fs.symlinkSync(secret, linkedFolder, 'junction');
    expect(await drainOutbox(linkedFolder, deliver)).toBe(0);
    fs.symlinkSync(secret, path.join(outbox, `${NOW}-report-2.claude.json`), 'junction');
    try {
      fs.symlinkSync(target, path.join(outbox, `${NOW}-report-3.claude.json`), 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
    expect(await drainOutbox(outbox, deliver)).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, 'utf8')).toBe('{"secret":true}');
  });
});

// ── Real hooks ──────────────────────────────────────────────────────────────

const onWindows = process.platform === 'win32';
const canSh = spawnSync('sh', ['-c', 'command -v curl >/dev/null']).status === 0;
const canPs = onWindows && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const TOKEN = 'tok';
const LIMIT = 120_000;

interface Result { status: number | null; stdout: string; stderr: string; ms: number }

/** Not spawnSync: that would block the server in this process, and the hooks stop waiting for it. */
function runCommand(command: string, input: string, shell: HookShell): Promise<Result> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = shell === 'posix'
      ? spawn('sh', ['-c', command])
      : spawn(command, { shell: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr, ms: performance.now() - started }));
    child.stdin.end(input);
  });
}

const SHELLS = (['posix', 'powershell'] as const).filter((shell) => (shell === 'posix' ? canSh : canPs));

const claudeCommand = (event: string, shell: HookShell): string => {
  __hookTestables.setHookShell(shell);
  return __hookTestables.expectedCommandFor(event);
};

interface Hook { name: string; route: string; shell: HookShell; command(): string; payload: object; type: string }
const TEXT = 'José Ω "quoted" \\ line\nbreak 100%';
const hooks: Hook[] = SHELLS.flatMap((shell): Hook[] => {
  const platform = shell === 'posix' ? 'linux' : 'win32';
  return [
    { name: 'Claude Code', route: 'claude', shell, command: () => claudeCommand('Stop', shell), payload: { hook_event_name: 'Stop', session_id: 's1', text: TEXT }, type: 'task.complete' },
    { name: 'Claude Code lock check', route: 'claude', shell, command: () => claudeCommand('PreToolUse', shell), payload: { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Edit', text: TEXT, tool_input: { file_path: '/w/a.ts' } }, type: 'tool.call' },
    { name: 'Cursor', route: 'cursor', shell, command: () => reportCommand(common, 'cursor', true, platform), payload: { hook_event_name: 'stop', conversation_id: 's1', text: TEXT }, type: 'task.complete' },
    { name: 'Copilot', route: 'copilot', shell, command: () => reportCommand(common, 'copilot', true, platform), payload: { hook_event_name: 'Stop', session_id: 's1', text: TEXT }, type: 'agent.idle' },
    { name: 'Old OpenCode', route: 'opencode', shell, command: () => reportCommand(common, 'opencode', true, platform), payload: { event: 'session.idle', sessionId: 's1', text: TEXT }, type: 'agent.idle' },
  ];
});

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function withServer(listener: http.RequestListener, use: (port: number) => Promise<void>): Promise<void> {
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await use((server.address() as net.AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function timeToStart(): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = canSh ? spawn('sh', ['-c', ':']) : spawn('cmd', ['/c', 'exit']);
    child.on('error', reject);
    child.on('close', () => resolve(performance.now() - started));
  });
}

/**
 * The hook must be quiet and successful, and take less than 3 seconds plus the
 * time to start its programs, which can be long on a busy machine. One slow run
 * may be a pause of the whole machine; a hook that hangs is slow every time.
 */
async function expectQuietAndFast(run: () => Promise<Result>): Promise<void> {
  const deadline = performance.now() + LIMIT / 2;
  const times: number[] = [];
  for (let attempt = 0; attempt < 5 && performance.now() < deadline; attempt++) {
    await clear(outbox);
    const before = await timeToStart();
    const result = await run();
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
    if (result.ms < 3000 + 10 * Math.max(before, await timeToStart())) return;
    times.push(result.ms);
  }
  if (times.length > 1) expect(times).toEqual([]);
}

describe.each(hooks)('$name hook ($shell)', ({ route, shell, command, payload, type }) => {
  const input = JSON.stringify(payload);

  it('stores one complete file when the server is stopped', async () => {
    await writeHookScripts(common, await freePort(), TOKEN);
    const before = Date.now();
    await expectQuietAndFast(() => runCommand(command(), input, shell));
    const files = stored();
    expect(files).toHaveLength(1);
    const [, time, , storedRoute] = FILE.exec(files[0])!;
    expect(storedRoute).toBe(route);
    expect(Number(time)).toBeGreaterThanOrEqual(before - 1000);
    expect(Number(time)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(fs.readFileSync(path.join(outbox, files[0]), 'utf8')).toBe(input);
    if (!onWindows) {
      expect(fs.statSync(path.join(outbox, files[0])).mode & 0o077).toBe(0);
      expect(fs.statSync(outbox).mode & 0o077).toBe(0);
    }
  }, LIMIT);

  it('is processed once when it was delivered and also stored', async () => {
    const events: AgentEvent[] = [];
    const real = await startEventServer({ onEvent: (event) => events.push(event) }, 0);
    const passed: number[] = [];
    try {
      // Passes the report on, but the hook never gets the answer.
      await withServer((req) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          if (req.url !== `/${route}`) return;
          void fetch(`http://127.0.0.1:${real}${req.url}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${getAuthToken()}`, 'X-EH-Report-Id': String(req.headers['x-eh-report-id']) },
            body: Buffer.concat(chunks),
          }).then((res) => passed.push(res.status));
        });
      }, async (port) => {
        await writeHookScripts(common, port, TOKEN);
        await expectQuietAndFast(() => runCommand(command(), input, shell));
        await vi.waitFor(() => expect(passed.at(-1)).toBe(200), { timeout: 10_000 });
      });
      const count = events.length;
      expect(count).toBe(passed.length);
      expect(events.at(-1)).toMatchObject({ type, agentId: 's1' });
      expect(stored()).toHaveLength(1);
      expect(await drainOutbox(outbox, deliverStoredReport)).toBe(1);
      expect(events).toHaveLength(count);
      expect(stored()).toEqual([]);
    } finally {
      await stopEventServer();
    }
  }, LIMIT);

  it.each([[503, 1], [429, 1], [401, 0], [200, 0]])('after the answer %i it stores %i files', async (status, files) => {
    const ids: unknown[] = [];
    await withServer((req, res) => {
      if (req.url === `/${route}`) ids.push(req.headers['x-eh-report-id']);
      req.resume();
      res.writeHead(status).end('{"error":"text the agent must not see"}');
    }, async (port) => {
      await writeHookScripts(common, port, TOKEN);
      for (let attempt = 0; attempt < 5 && ids.length === 0; attempt++) {
        // On a busy machine the hook can give up before it is connected. Then the report must be stored.
        if (attempt > 0) expect(stored()).toHaveLength(1);
        await clear(outbox);
        expect(await runCommand(command(), input, shell)).toMatchObject({ status: 0, stdout: '', stderr: '' });
      }
    });
    expect(ids).toHaveLength(1);
    expect(stored()).toHaveLength(files);
    if (files) expect(FILE.exec(stored()[0])![2]).toBe(ids[0]);
  }, LIMIT);
});

describe.each(SHELLS)('hooks in %s', (shell) => {
  const prompt = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1' });

  it('store an undelivered prompt as a report to claude, without any output', async () => {
    await writeHookScripts(common, await freePort(), TOKEN);
    const command = claudeCommand('UserPromptSubmit', shell);
    await expectQuietAndFast(() => runCommand(command, prompt, shell));
    expect(stored().map((name) => FILE.exec(name)![3])).toEqual(['claude']);

    for (const [status, files] of [[503, 1], [429, 1], [401, 0]]) {
      await clear(outbox);
      await withServer((req, res) => { req.resume(); res.writeHead(status).end('error'); }, async (port) => {
        await writeHookScripts(common, port, TOKEN);
        expect(await runCommand(command, prompt, shell)).toMatchObject({ status: 0, stdout: '', stderr: '' });
      });
      expect([status, stored().length]).toEqual([status, files]);
    }
  }, LIMIT);

  it('count a prompt once whose answer came too late, and keep the next notice', async () => {
    const events: AgentEvent[] = [];
    const real = await startEventServer({ onEvent: (event) => events.push(event) }, 0);
    const post = (body: string, id: string) => fetch(`http://127.0.0.1:${real}/claude/inbox`, {
      method: 'POST', headers: { Authorization: `Bearer ${getAuthToken()}`, 'X-EH-Report-Id': id }, body,
    });
    try {
      let passed = 0;
      await withServer((req) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => { void post(body, String(req.headers['x-eh-report-id'])).then(() => { passed++; }); });
      }, async (port) => {
        await writeHookScripts(common, port, TOKEN);
        expect(await runCommand(claudeCommand('UserPromptSubmit', shell), prompt, shell)).toMatchObject({ status: 0, stdout: '' });
        await vi.waitFor(() => expect(passed).toBe(1), { timeout: 10_000 });
      });
      expect(events).toHaveLength(1);
      sharedKnowledge.write('hook-outbox-test', 'news', 'workspace', 'reviewer', 'Reviewer', undefined, undefined, undefined, undefined, 'all');
      expect(stored()).toHaveLength(1);
      expect(await drainOutbox(outbox, deliverStoredReport)).toBe(1);
      expect(events).toHaveLength(1);
      // A stored prompt must not use up what the next one should show.
      expect(await (await post(prompt, 'next-prompt')).text()).toContain('hook-outbox-test: news');
    } finally {
      sharedKnowledge.delete('hook-outbox-test', 'workspace', 'user', undefined, 'all');
      _resetKnowledgeSent();
      await stopEventServer();
    }
  }, LIMIT);

  it('have no token in the arguments of a program and survive without its file', async () => {
    await withServer((req, res) => { req.resume(); res.writeHead(req.headers.authorization ? 200 : 401).end(); }, async (port) => {
      await writeHookScripts(common, port, TOKEN);
      if (shell === 'posix') {
        for (const name of ['eh-hook.sh', 'eh-lock-check.sh']) {
          expect(fs.readFileSync(path.join(common, name), 'utf8')).not.toMatch(/Bearer|Authorization/);
        }
        fs.rmSync(path.join(common, 'eh-curl.conf'));
      }
      for (const event of ['Stop', 'PreToolUse', 'UserPromptSubmit']) {
        expect(await runCommand(claudeCommand(event, shell), prompt, shell)).toMatchObject({ status: 0, stdout: '', stderr: '' });
      }
    });
    expect(await hookScriptsCurrent(common, 1, TOKEN)).toBe(false);
  }, LIMIT);

  it('store no permission request', async () => {
    await writeHookScripts(common, await freePort(), TOKEN);
    const platform = shell === 'posix' ? 'linux' : 'win32';
    for (const command of [
      claudeCommand('PermissionRequest', shell),
      reportCommand(common, 'copilot', false, platform),
    ]) {
      await expectQuietAndFast(() => runCommand(command, prompt, shell));
      expect(stored()).toEqual([]);
    }
  }, LIMIT);

  it('print the notice of the server, but never an error', async () => {
    let status = 200;
    await withServer((req, res) => { req.resume(); res.writeHead(status).end('Notice for José Ω'); }, async (port) => {
      await writeHookScripts(common, port, TOKEN);
      expect((await runCommand(claudeCommand('UserPromptSubmit', shell), prompt, shell)).stdout).toBe('Notice for José Ω');
      status = 401;
      expect((await runCommand(claudeCommand('UserPromptSubmit', shell), prompt, shell)).stdout).toBe('');
    });
  }, LIMIT);

  it('keep a large payload complete and in order with the next report', async () => {
    await writeHookScripts(common, await freePort(), TOKEN);
    const command = claudeCommand('Stop', shell);
    const large = JSON.stringify({ hook_event_name: 'Stop', session_id: 'large', text: 'Ω'.repeat(1_500_000) });
    await runCommand(command, large, shell);
    await runCommand(command, prompt, shell);
    const got: unknown[] = [];
    await drainOutbox(outbox, async (_route, _id, payload) => { got.push(payload); });
    // Not toEqual, which would print megabytes.
    expect(got.map((payload) => JSON.stringify(payload) === large)).toEqual([true, false]);
  }, LIMIT);

  it('apply the limits while no window is open', async () => {
    await writeHookScripts(common, await freePort(), TOKEN);
    const script = path.join(common, shell === 'posix' ? 'eh-hook.sh' : 'eh-hook.ps1');
    // Every report instead of every 50th.
    fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace(/% 50/g, '% 1'));
    for (let i = 1; i <= 6; i++) put(NOW - 10_000 + i, `report-${i}`, 'claude', 'x'.repeat(OUTBOX_MAX_BYTES / 5));
    await runCommand(claudeCommand('Stop', shell), prompt, shell);
    await vi.waitFor(() => expect(stored()).toHaveLength(5), { timeout: 20_000 });
    expect(stored().slice(0, 4).map((name) => FILE.exec(name)![2])).toEqual(['report-3', 'report-4', 'report-5', 'report-6']);
  }, LIMIT);
});

describe('stored reports in the server', () => {
  it('get the time of the report, keep their order and survive while not serving', async () => {
    const events: AgentEvent[] = [];
    await expect(deliverStoredReport('claude', 'report-0', {}, NOW)).rejects.toThrow(/not running/);
    setServing(false);
    await startEventServer({ onEvent: (event) => events.push(event) }, 0);
    try {
      put(NOW - 5000, 'report-1', 'claude', JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'a' }));
      put(NOW - 4000, 'report-2', 'cursor', JSON.stringify({ hook_event_name: 'sessionStart', conversation_id: 'b' }));
      put(NOW - 3000, 'report-3', 'copilot', JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'c' }));
      put(NOW - 2000, 'report-4', 'opencode', JSON.stringify({ event: 'session.created', sessionId: 'd' }));
      put(NOW - 1000, 'report-5', 'claude', JSON.stringify({ hook_event_name: 'NotAnEvent' }));
      expect(await drainOutbox(outbox, deliverStoredReport)).toBe(5);
    } finally {
      await stopEventServer();
    }
    expect(events.map((e) => [e.agentId, e.timestamp])).toEqual([
      ['a', NOW - 5000], ['b', NOW - 4000], ['c', NOW - 3000], ['d', NOW - 2000],
    ]);
  });
});

describe('a large backlog', () => {
  it('does not pass through the rate limit', async () => {
    const events: AgentEvent[] = [];
    await startEventServer({ onEvent: (event) => events.push(event) }, 0);
    try {
      const count = 2 * RATE_LIMIT_RPS + 50;
      for (let i = 0; i < count; i++) {
        put(NOW - 10_000 + i, `report-${i}`, 'claude', JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }));
      }
      for (let i = 0; i <= RATE_LIMIT_RPS; i++) isRateLimited('127.0.0.1');
      expect(await drainOutbox(outbox, deliverStoredReport)).toBe(count);
      expect(events).toHaveLength(count);
    } finally {
      await stopEventServer();
    }
  }, LIMIT);
});

describe('script files', () => {
  it.skipIf(!canSh)('are replaced although a hook is running', async () => {
    await writeHookScripts(common, 40_000, TOKEN);
    const script = path.join(common, 'eh-hook.sh');
    fs.writeFileSync(script, 'echo started\nsleep 2\n:\n');
    const child = spawn('sh', [script]);
    const ended = new Promise((resolve) => child.on('close', resolve));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    await writeHookScripts(common, 40_000, TOKEN);
    expect(await hookScriptsCurrent(common, 40_000, TOKEN)).toBe(true);
    await ended;
  }, LIMIT);

  it('are recognised, and a new token or an older command makes the hooks stale', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      expect(runsHookScript(reportCommand(common, 'cursor', true, platform))).toBe(true);
    }
    expect(runsHookScript('sh "/home/me/my-hook.sh"')).toBe(false);

    await writeHookScripts(common, 40_000, TOKEN);
    expect(await hookScriptsCurrent(common, 40_000, TOKEN)).toBe(true);
    expect(await hookScriptsCurrent(common, 40_000, 'other')).toBe(false);
    for (const name of ['eh-hook.sh', 'eh-curl.conf']) {
      if (!onWindows) expect(fs.statSync(path.join(common, name)).mode & 0o077).toBe(0);
    }
    fs.writeFileSync(path.join(common, 'eh-curl.conf'), '');
    expect(await hookScriptsCurrent(common, 40_000, TOKEN)).toBe(false);
    await writeHookScripts(common, 40_000, TOKEN);

    // The lock check of 3.4 has today's command; the other hooks must still be replaced.
    __hookTestables.setHookShell('posix');
    const settings = path.join(root, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const entry = (command: string) => [{ matcher: '', hooks: [{ type: 'command', command }] }];
    fs.writeFileSync(settings, JSON.stringify({ hooks: {
      PreToolUse: entry(__hookTestables.expectedCommandFor('PreToolUse')),
      Stop: entry('curl -s -d @- http://127.0.0.1:28765/claude > /dev/null 2>&1 || true'),
    } }));
    expect(await hasStaleClaudeCodeHooks()).toBe(true);
  });
});
