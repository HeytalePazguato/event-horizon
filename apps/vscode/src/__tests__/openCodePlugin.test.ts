/**
 * Tests for the bundled OpenCode plugin sources (src/generated/pluginSources.ts).
 *
 * The generated file is gitignored and produced by scripts/build-plugins.mjs.
 * Turbo runs `build` before `test`, but if the file is absent (e.g. vitest run
 * straight after a clean checkout) the suite generates it itself.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { execFileSync, spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { drainOutbox } from '../hookOutbox.js';
import { writeHookScripts } from '../hookScripts.js';

const pkgRoot = path.resolve(__dirname, '..', '..');
const generatedFile = path.join(pkgRoot, 'src', 'generated', 'pluginSources.ts');

let V1 = '';
let V2 = '';
let tmpDir = '';

const TOKEN = 'tok-SECRET-123';

function writeMjs(name: string, content: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

beforeAll(async () => {
  if (!fs.existsSync(generatedFile)) {
    // Generated artifact missing: build it rather than fail on an import error.
    execFileSync(process.execPath, ['scripts/build-plugins.mjs'], { cwd: pkgRoot, stdio: 'pipe' });
  }
  const mod = await import('../generated/pluginSources.js');
  V1 = mod.OPENCODE_V1_SOURCE;
  V2 = mod.OPENCODE_V2_SOURCE;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-plugin-'));
  // The plugin stores reports in the home folder.
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  if (os.homedir() !== tmpDir) throw new Error('The tests would use the real home folder');
});

const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

afterAll(() => {
  for (const [name, value] of Object.entries(realHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('generated plugin sources', () => {
  it('exports non-empty strings', () => {
    for (const src of [V1, V2]) {
      expect(typeof src).toBe('string');
      expect(src.length).toBeGreaterThan(200);
    }
  });

  it.each([['v1'], ['v2']])('%s parses as valid ESM (node --check)', (which) => {
    const file = writeMjs(`${which}.mjs`, which === 'v1' ? V1 : V2);
    expect(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })).not.toThrow();
    // Starts a Node process, which can take several seconds on a loaded machine.
  }, 30_000);

  it('v2 default-exports a plain { id, setup } literal', () => {
    expect(V2).toMatch(/export\s*\{\s*[\w$]+\s+as\s+default\s*\}|export\s+default/);
    expect(V2).toMatch(/id:\s*"event-horizon"/);
    expect(V2).toMatch(/async setup\s*\(/);
  });

  it('v2 does not import @opencode/plugin or @opencode-ai/plugin', () => {
    expect(V2).not.toMatch(/@opencode(-ai)?\/plugin/);
    expect(V2).not.toMatch(/^\s*import\s/m);
  });

  it('v1 default-exports the EventHorizon function', () => {
    expect(V1).toMatch(/function EventHorizon\s*\(/);
  });

  it('neither source spawns subprocesses', () => {
    for (const src of [V1, V2]) {
      expect(src).not.toContain('spawnSync');
      expect(src).not.toContain('child_process');
    }
  });

  it('the token is never placed in an argv-shaped construct', () => {
    for (const src of [V1, V2]) {
      expect(src).not.toMatch(/\b(spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(/);
      expect(src).not.toContain('"-e"');
      expect(src).not.toContain("'-e'");
    }
  });
});

describe('built v2 plugin at runtime', () => {
  it('registers hooks, forwards events, and cleans up with session.deleted', async () => {
    await writeHookScripts(path.join(tmpDir, '.event-horizon'), 28765, TOKEN);
    const calls: Array<{ url: string; init: { body?: string; keepalive?: boolean; headers?: Record<string, string> } }> = [];
    const fetchStub = vi.fn((url: string, init: { body?: string }) => {
      calls.push({ url: String(url), init });
      return Promise.resolve({ status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchStub);

    try {
      const file = writeMjs('v2-runtime.mjs', V2);
      const mod = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
        default: { id: string; setup: (ctx: unknown) => Promise<() => void> };
      };
      expect(mod.default.id).toBe('event-horizon');

      const hooks: string[] = [];
      let capturedSignal: AbortSignal | undefined;
      const ctx = {
        location: { directory: '/work/my-proj', project: { id: 'proj1' } },
        tool: { hook: async (name: string) => { hooks.push(`tool:${name}`); return { dispose: () => {} }; } },
        permission: { hook: async (name: string) => { hooks.push(`permission:${name}`); return { dispose: () => {} }; } },
        event: {
          subscribe: ({ signal }: { signal: AbortSignal }) => {
            capturedSignal = signal;
            return (async function* () {
              yield { type: 'session.idle', sessionID: 's1' };
              await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
            })();
          },
        },
      };

      const cleanup = await mod.default.setup(ctx);
      expect(typeof cleanup).toBe('function');
      expect(hooks).toEqual(['tool:execute.before', 'tool:execute.after', 'permission:evaluate']);

      const names = () => calls.map((c) => (JSON.parse(c.init.body ?? '{}') as { event: string }).event);
      // The subscription loop forwards its one event.
      await vi.waitFor(() => expect(names()).toContain('session.idle'));
      expect(names()).toContain('session.created');
      expect(calls[0].url).toBe('http://127.0.0.1:28765/opencode');
      expect(calls[0].init.headers?.Authorization).toBe(`Bearer ${TOKEN}`);

      cleanup();
      expect(capturedSignal?.aborted).toBe(true);
      const last = calls[calls.length - 1];
      expect((JSON.parse(last.init.body ?? '{}') as { event: string }).event).toBe('session.deleted');
      expect(last.init.keepalive).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('undelivered reports', () => {
  interface Call { id: string; event: string }
  let tokens: Set<string | undefined>;
  let calls: Call[];
  let answer: (res: http.ServerResponse) => void;
  let server: http.Server;
  let port: number;
  let home: string;
  let outbox: string;

  beforeEach(async () => {
    calls = [];
    tokens = new Set();
    answer = (res) => { res.end('{}'); };
    home = fs.mkdtempSync(path.join(tmpDir, 'home José '));
    outbox = path.join(home, '.event-horizon', 'outbox');
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const { event } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { event: string };
        tokens.add(req.headers.authorization);
        calls.push({ id: String(req.headers['x-eh-report-id']), event });
        answer(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  const stopServer = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  afterEach(stopServer);

  /** Runs the v1 plugin in its own process: one event of each kind, then the normal end of the process. */
  function runPlugin(before = '', afterStart = ''): Promise<void> {
    const plugin = writeMjs('v1-outbox.mjs', V1.replace('EH_PORT = 28765', `EH_PORT = ${port}`));
    expect(fs.readFileSync(plugin, 'utf8')).not.toContain('28765');
    const main = writeMjs('v1-main.mjs', `
      // The heartbeat of the plugin must not keep this process alive.
      const every = globalThis.setInterval;
      globalThis.setInterval = (...args) => every(...args).unref();
      ${before}
      const { default: plugin } = await import(${JSON.stringify(pathToFileURL(plugin).href)});
      const hooks = await plugin({ directory: '/work/José' });
      ${afterStart}
      await hooks.event({ event: { type: 'message.part.updated', properties: { part: { type: 'text' } } } });
      await hooks.event({ event: { type: 'permission.asked' } });
      await hooks.event({ event: { type: 'session.idle' } });
    `);
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [main], { env: { ...process.env, HOME: home, USERPROFILE: home } });
      let output = '';
      child.stdout.on('data', (d) => { output += d; });
      child.stderr.on('data', (d) => { output += d; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 && output === '' ? resolve() : reject(new Error(`${code}: ${output}`))));
    });
  }

  async function drained(): Promise<Call[]> {
    const got: Call[] = [];
    await drainOutbox(outbox, async (route, id, payload) => {
      expect(route).toBe('opencode');
      got.push({ id, event: (payload as { event: string }).event });
    });
    expect(fs.existsSync(path.join(outbox, 'bad'))).toBe(false);
    return got;
  }
  const KEPT = ['session.created', 'session.idle', 'session.deleted'];

  it('are stored when the server is stopped', async () => {
    await stopServer();
    await runPlugin();
    expect((await drained()).map((c) => c.event)).toEqual(KEPT);
  }, 30_000);

  it('have different times, which give their order, within one millisecond', async () => {
    await stopServer();
    await runPlugin('const now = Date.now(); Date.now = () => now;');
    const times = fs.readdirSync(outbox).map((name) => name.split('-')[0]);
    expect(new Set(times).size).toBe(KEPT.length);
    expect((await drained()).map((c) => c.event)).toEqual(KEPT);
  }, 30_000);

  it.each([503, 429])('are stored with the ID of the request when the server answers %i', async (status) => {
    answer = (res) => { res.writeHead(status).end(); };
    await runPlugin();
    const got = await drained();
    expect(got.map((c) => c.event)).toEqual(KEPT);
    for (const call of got) expect(calls).toContainEqual(call);
  }, 30_000);

  it.each([200, 401])('are not stored when the server answers %i', async (status) => {
    answer = (res) => { res.writeHead(status).end('{}'); };
    await runPlugin();
    expect(calls.map((c) => c.event).sort()).toEqual([...KEPT, 'message.part.updated', 'permission.asked'].sort());
    expect(await drained()).toEqual([]);
  }, 30_000);

  it('carry the token from the private folder, also the first and the last one', async () => {
    const token = 'tok "quoted" \\ end';
    await writeHookScripts(path.join(home, '.event-horizon'), port, token);
    await runPlugin();
    expect(calls).toHaveLength(5);
    expect([...tokens]).toEqual([`Bearer ${token}`]);
  }, 30_000);

  it('carry a renewed token without a restart', async () => {
    const common = path.join(home, '.event-horizon');
    await writeHookScripts(common, port, 'tok-before');
    // The server renews the token before it answers the first report.
    answer = (res) => { void writeHookScripts(common, port, 'tok-after').then(() => res.end('{}')); };
    await runPlugin(`
      const real = globalThis.fetch;
      let started;
      const first = new Promise((resolve) => { started = resolve; });
      globalThis.fetch = (...args) => {
        const answer = real(...args);
        started(answer);
        return answer;
      };
    `, 'await first;');
    expect([...tokens]).toEqual(['Bearer tok-before', 'Bearer tok-after']);
  }, 30_000);
});
