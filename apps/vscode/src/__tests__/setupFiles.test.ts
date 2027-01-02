/**
 * The agents' token must stay in files that only the user can read, and out of
 * every command line. Runs each setup in a temporary home folder.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';

const state = vi.hoisted(() => ({ home: '', token: 'tok-first' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback, update: () => Promise.resolve() }),
  },
}));
vi.mock('../eventServer.js', () => ({ getAuthToken: () => state.token }));

import { makePrivate, readJsonFile, writePrivateFile } from '../setupFiles.js';

const posix = process.platform !== 'win32';
const root = fs.mkdtempSync(path.join(realOs.tmpdir(), 'eh-files-'));
// Some installers fix their paths when the module loads, so all tests share one home folder.
state.home = path.join(root, 'home');
const file = (...parts: string[]) => path.join(state.home, ...parts);
const settings = () => file('.claude', 'settings.json');
const plugin = () => file('.config', 'opencode', 'plugins', 'event-horizon.ts');
const legacyConfig = () => file('.opencode', 'config.json');
const read = (target: string) => fs.readFileSync(target, 'utf8');
const mode = (target: string) => (fs.statSync(target).mode & 0o777).toString(8);

function put(target: string, content: unknown, fileMode = 0o644): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  fs.chmodSync(target, fileMode);
}

function allFiles(): string[] {
  return fs.readdirSync(state.home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}
const filesWith = (text: string): string[] => allFiles().filter((f) => read(f).includes(text));

const bearerCurl = (route: string) =>
  `curl -s -X POST http://127.0.0.1:28765/${route} -H "Content-Type: application/json" -H "Authorization: Bearer ${state.token}" --data-binary @-`;

/** What an earlier version left behind, readable for everybody. */
function putOldFiles(): void {
  put(settings(), {
    statusLine: { type: 'command', command: 'echo mine' },
    hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: bearerCurl('claude') }] }] },
  });
  put(file('.cursor', 'hooks.json'), { version: 1, hooks: { stop: [{ command: bearerCurl('cursor') }] } });
  put(file('.event-horizon', 'copilot-hooks.json'), { hooks: { Stop: [{ type: 'command', command: bearerCurl('copilot') }] } });
  for (const name of ['eh-curl.conf', 'eh-hook.sh', 'eh-hook.ps1', 'eh-statusline.ps1', 'eh-statusline.sh']) {
    put(file('.event-horizon', name), `old ${state.token}`);
  }
  put(plugin(), `// @event-horizon/opencode-plugin (opencode v1)\nconst AUTH_TOKEN = "${state.token}";\n`);
  put(legacyConfig(), { hooks: { stop: [{ command: bearerCurl('opencode') }, { command: 'echo theirs' }] } });
}

let claude: typeof import('../setupHooks.js');
let setUp: () => Promise<void>;
let umask: number;

beforeAll(async () => {
  umask = process.umask(0o022);
  claude = await import('../setupHooks.js');
  const cursor = await import('../setupCursorHooks.js');
  const copilot = await import('../setupCopilotHooks.js');
  const openCode = await import('../setupOpenCodeHooks.js');
  setUp = async () => {
    await claude.ensureLockScripts();
    await claude.setupClaudeCodeHooks();
    await cursor.setupCursorHooks();
    await copilot.setupCopilotHooks();
    await openCode.setupOpenCodeHooks(() => Promise.resolve('1.19.1'));
  };
});

beforeEach(() => {
  fs.rmSync(state.home, { recursive: true, force: true });
  fs.mkdirSync(state.home, { recursive: true });
  state.token = 'tok-first';
});

afterAll(() => {
  process.umask(umask);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the token', () => {
  it('is in no command and not in the OpenCode plugin, also after old versions', async () => {
    putOldFiles();
    await setUp();
    expect(JSON.parse(read(settings())).env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toContain(state.token);
    const { env: _env, ...rest } = JSON.parse(read(settings()));
    expect(JSON.stringify(rest)).not.toContain(state.token);
    const allowed = [settings(), ...fs.readdirSync(file('.event-horizon')).map((name) => file('.event-horizon', name))];
    for (const found of filesWith(state.token)) expect(allowed).toContain(found);
    expect(read(file('.event-horizon', 'copilot-hooks.json'))).not.toContain(state.token);
  });

  it('leaves old OpenCode commands at every start, even without the plugin', async () => {
    put(legacyConfig(), { hooks: { stop: [{ command: bearerCurl('opencode') }, { command: 'echo theirs' }] } });
    await claude.ensureLockScripts();
    const [ours, theirs] = JSON.parse(read(legacyConfig())).hooks.stop;
    expect(ours.command).toMatch(/\.event-horizon\/eh-hook\.(sh|ps1)/);
    expect(ours.command).toContain('opencode');
    expect(read(legacyConfig())).not.toContain(state.token);
    expect(theirs.command).toBe('echo theirs');
  });

  it('reaches every file again after it was renewed', async () => {
    putOldFiles();
    await setUp();
    state.token = 'tok-renewed';
    await setUp();
    // Scripts of the other system are no longer written; they are left from putOldFiles.
    const unused = (posix ? ['eh-hook.ps1', 'eh-statusline.ps1'] : ['eh-statusline.sh']).map((name) => file('.event-horizon', name));
    expect(filesWith('tok-first').filter((f) => !unused.includes(f))).toEqual([]);
    expect(filesWith('tok-renewed')).toEqual(expect.arrayContaining([settings(), file('.event-horizon', 'eh-curl.conf')]));
  });
});

describe.skipIf(!posix)('files with the token (Linux and macOS)', () => {
  const unused = ['eh-hook.ps1', 'eh-statusline.ps1'];

  function expectPrivate(): void {
    const found = filesWith(state.token).filter((f) => !unused.includes(path.basename(f)));
    expect(found.length).toBeGreaterThan(1);
    for (const target of found) expect(`${target} ${mode(target)}`).toBe(`${target} 600`);
    expect(mode(file('.event-horizon'))).toBe('700');
  }

  it('can be read only by the user when they are new', async () => {
    put(settings(), { statusLine: { type: 'command', command: 'echo mine' } });
    fs.rmSync(settings());
    await setUp();
    expectPrivate();
  });

  it('are corrected when they were readable for everybody', async () => {
    putOldFiles();
    fs.chmodSync(file('.event-horizon'), 0o755);
    await setUp();
    expectPrivate();
    const ours = ['telemetry-env-backup.json', 'statusline-original.json', 'statusline-original.cmd', 'eh-statusline.sh'].map((n) => file('.event-horizon', n));
    for (const target of [settings(), ...ours]) fs.chmodSync(target, 0o644);
    await setUp();
    expectPrivate();
    for (const target of ours) expect(mode(target)).toBe('600');
  });

  it('are corrected by the telemetry setup alone when nothing else changes', async () => {
    const { setupTelemetryEnv } = await import('../setupTelemetryEnv.js');
    expect(await setupTelemetryEnv(28765, state.token)).toBe('applied');
    expect(mode(file('.event-horizon'))).toBe('700');
    fs.chmodSync(settings(), 0o644);
    expect(await setupTelemetryEnv(28765, state.token)).toBe('unchanged');
    expect(mode(settings())).toBe('600');
  });

  it('are in a private folder when the status line setup creates it', async () => {
    const { setupStatusLine } = await import('../setupStatusLine.js');
    expect(await setupStatusLine({ port: 28765, token: state.token, mode: 'always' })).toBe('install');
    expect(mode(file('.event-horizon'))).toBe('700');
  });

  it('keep a stricter mode', async () => {
    put(settings(), { model: 'opus' }, 0o400);
    await setUp();
    expect(mode(settings())).toBe('400');
    expect(read(settings())).toContain(state.token);
    expect(JSON.parse(read(settings())).model).toBe('opus');
  });

  it('stay symbolic links to the dotfiles of the user', async () => {
    const dotfiles = path.join(root, 'dotfiles');
    const target = path.join(dotfiles, 'settings.json');
    put(target, { model: 'opus' });
    fs.mkdirSync(path.dirname(settings()), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(settings()), target), settings());
    await setUp();
    expect(fs.lstatSync(settings()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(read(target))).toMatchObject({ model: 'opus', env: { CLAUDE_CODE_ENABLE_TELEMETRY: '1' } });
    expect(mode(target)).toBe('600');
    expect(fs.readdirSync(dotfiles)).toEqual(['settings.json']);
  });

  it('are created behind a link whose target does not exist yet', async () => {
    const link = file('link.json');
    fs.symlinkSync('target.json', link);
    await writePrivateFile(link, '{}');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(file('target.json'))).toBe('{}');
  });

  it.skipIf(process.getuid?.() === 0)('are not replaced when they cannot be read', async () => {
    put(settings(), { model: 'opus' }, 0o000);
    await expect(claude.setupClaudeCodeHooks()).rejects.toThrow(/EACCES/);
    fs.chmodSync(settings(), 0o600);
    expect(JSON.parse(read(settings()))).toEqual({ model: 'opus' });
  });
});

describe('readJsonFile and makePrivate', () => {
  it('accept a missing file, and only that', async () => {
    expect(await readJsonFile(file('none.json'))).toBeNull();
    await makePrivate(file('none.json'));
    put(file('broken.json'), '{');
    expect(await readJsonFile(file('broken.json'))).toBeNull();
    await expect(readJsonFile(state.home)).rejects.toThrow(/EISDIR/);
  });
});
