/**
 * Tests for how agents and git are started: which program runs, and that a
 * prompt arrives unchanged and never as an option, a command or a variable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { launch, launchInTerminal, readCmdLauncher, resolveCommand, type ResolvedCommand } from '../programs.js';
import { ClaudeCodeSpawner, CursorSpawner, OpenCodeSpawner, SpawnRegistry, type SpawnBackend, type SpawnOpts } from '../spawnRegistry.js';
import { workerOfKey } from '../mcpOAuth.js';
import { WorktreeManager } from '../worktreeManager.js';

// These tests start real programs, which takes seconds on a busy computer.
vi.setConfig({ testTimeout: 60_000 });

// The real one would write into the user's Cursor settings.
vi.mock('../setupCursorHooks.js', () => ({
  isCursorHooksInstalled: async () => true,
  setupCursorHooks: async () => {},
  registerCursorMcpServer: async () => {},
  syncCursorAgents: async () => {},
}));

const windows = process.platform === 'win32';
const NASTY = [
  'Fix the 5" gap & echo INJECTED>injected.txt',
  '"begins and" --evil "ends with quotes"',
  'use %PATH% and %EH_AUTH_TOKEN% ^& !PATH! 100%',
  'editor variable ${env:EH_TEST_VALUE}, $HOME, $(echo no) and `echo no`',
  'line one\nline "two" | more\r\n\nlast line\\',
  "it's a \\\" mix \\\\",
  '--version',
  '--add-dir=/ then the rest',
  'update',
  '\u00fcml\u00e4ut \u2019curly\u2018 \u{1F680}',
];
/** One space in front of a prompt that would be an option or a command is allowed. */
const arrived = (prompt: string): string[] => [prompt, ...(/^(-|[\w-]+$)/.test(prompt) ? [` ${prompt}`] : [])];

let dir: string;
let bin: string;
let project: string;
let log: string[];
let terminals: vscode.TerminalOptions[];
const registries: SpawnRegistry[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh spawn '));
  bin = path.join(dir, 'bin folder');
  project = path.join(dir, 'project');
  fs.mkdirSync(bin);
  fs.mkdirSync(project);
  vi.stubEnv('PATH', [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter));
  // Cursor's CLI is also searched below these.
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('LOCALAPPDATA', dir);
  vi.stubEnv('EH_TEST_VALUE', 'EXPANDED');
  vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
  log = [];
  terminals = [];
  // The registry creates its channel once for all tests, so this must find the log of the current one.
  const append = (text: string): void => { log.push(text); };
  Object.assign(vscode.window, { createOutputChannel: () => ({ append, appendLine: append }) });
  vi.spyOn(vscode.window, 'createTerminal').mockImplementation(((options: vscode.TerminalOptions) => {
    terminals.push(options);
    return { name: options.name, show: () => {}, dispose: () => {}, sendText: () => {} };
  }) as never);
});
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Like the launchers of npm, and one that only cmd.exe can run. */
const LAUNCHERS = {
  npm: (script: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*\r\n`,
  other: (script: string) => `@echo off\r\nset "TOOL=%~dp0${script}"\r\n"${process.execPath}" "%TOOL%" %*\r\n`,
};

/** A CLI that writes what it gets into a file. `fail` prints it as well and ends with an error. */
function installCli(name: string, { launcher = 'npm', fail = false }: { launcher?: keyof typeof LAUNCHERS; fail?: boolean } = {}): void {
  fs.writeFileSync(path.join(bin, 'cli.js'), `
    const fs = require('fs');
    const args = process.argv.slice(2);
    const input = process.env.EH_TEST_NO_INPUT ? '' : fs.readFileSync(0, 'utf8');
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'got.json'))}, JSON.stringify({ args, input, cwdSearch: process.env.NoDefaultCurrentDirectoryInExePath,
      workerKey: process.env.EH_WORKER_KEY, openCode: process.env.OPENCODE_CONFIG_CONTENT }));
    if (${fail}) {
      const text = input || args[args.length - 1];
      process.stderr.write('error: ' + text);
      process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: text }) + '\\n' + text);
      process.exitCode = 1;
    }
  `);
  if (windows) fs.writeFileSync(path.join(bin, `${name}.cmd`), LAUNCHERS[launcher]('cli.js'));
  else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${path.join(bin, 'cli.js')}' "$@"\n`, { mode: 0o755 });
}

interface Got { args: string[]; input: string; cwdSearch?: string; workerKey?: string; openCode?: string }
const got = (): Got => JSON.parse(fs.readFileSync(path.join(dir, 'got.json'), 'utf8')) as Got;

const mcpConfig = (): string => path.join(dir, '.event-horizon', 'claude-worker-mcp.json');

const BACKENDS = { 'claude-code': ['claude', ClaudeCodeSpawner], opencode: ['opencode', OpenCodeSpawner], cursor: ['cursor-agent', CursorSpawner] } as const;
type Type = keyof typeof BACKENDS;

function createRegistry(type: Type): SpawnRegistry {
  const registry = new SpawnRegistry();
  registries.push(registry);
  registry.register(new BACKENDS[type][1](registry, 1, () => 'secret-token') as SpawnBackend);
  return registry;
}

/** Runs a worker to its end. */
async function run(type: Type, opts: Partial<SpawnOpts>): Promise<Got> {
  const registry = createRegistry(type);
  const result = await registry.spawn(type, { prompt: 'go', cwd: project, ...opts });
  expect(result).toMatchObject({ status: 'spawned' });
  const child = registry.getSpawnedAgent(result.agentId)!.process!;
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  return got();
}

/** What the editor does with the options of a terminal: it replaces variables and starts the program. */
function runTerminal({ shellPath, shellArgs, env }: vscode.TerminalOptions): Got {
  const resolve = (text: string): string => text.replace(/\$\{env:(\w+)\}/g, (_, name: string) => process.env[name] ?? '');
  const isLine = typeof shellArgs === 'string';
  const args = isLine ? [resolve(shellArgs)] : (shellArgs ?? []).map(resolve);
  const clean = Object.fromEntries(Object.entries(env ?? {}).filter(([, value]) => value !== null)) as NodeJS.ProcessEnv;
  const result = cp.spawnSync(resolve(shellPath!), args, {
    cwd: project, env: { ...clean, EH_TEST_NO_INPUT: '1' }, stdio: ['ignore', 'ignore', 'pipe'], windowsVerbatimArguments: isLine,
    // The editor quotes the program itself.
    ...(isLine && { argv0: `"${shellPath}"` }),
  });
  expect(result.error).toBeUndefined();
  expect(result.status, String(result.stderr)).toBe(0);
  return got();
}

describe('a prompt', () => {
  const launchers: Array<keyof typeof LAUNCHERS> = windows ? ['npm', 'other'] : ['npm'];

  for (const launcher of launchers) {
    it.each(['claude-code', 'opencode', 'cursor'] as const)(`reaches %s through standard input (${launcher} launcher)`, async (type) => {
      installCli(BACKENDS[type][0], { launcher });
      for (const prompt of NASTY) {
        const { args, input } = await run(type, { prompt });
        expect(input).toBe(prompt);
        expect(args.join('\n')).not.toContain(prompt);
      }
      expect(fs.readdirSync(project)).toEqual([]);
    }, 60_000);
  }

  it('reaches interactive Claude Code as the last argument, behind the options', async () => {
    installCli('claude');
    const registry = createRegistry('claude-code');
    for (const prompt of NASTY) {
      expect(await registry.spawn('claude-code', { prompt, cwd: project, interactive: true, model: 'opus' })).toMatchObject({ status: 'spawned' });
      // The editor would quote a list wrongly on Windows.
      expect(typeof terminals.at(-1)!.shellArgs).toBe(windows ? 'string' : 'object');
      const { args } = runTerminal(terminals.at(-1)!);
      expect(args.slice(0, -1)).toEqual(['--mcp-config', mcpConfig(), '--allowedTools', expect.stringContaining('Edit,Write'), '--model', 'opus', '--']);
      expect(arrived(prompt)).toContain(args.at(-1));
      // A single word could be a command of the CLI.
      expect(args.at(-1)).not.toMatch(/^\w+$/);
    }
    expect(fs.readdirSync(project)).toEqual([]);
  }, 60_000);

  it.runIf(windows)('is refused where only cmd.exe could pass it on and would change it', async () => {
    installCli('claude', { launcher: 'other' });
    const registry = createRegistry('claude-code');
    for (const prompt of ['5" & echo INJECTED>injected.txt', 'use %PATH%', 'two\nlines']) {
      const result = await registry.spawn('claude-code', { prompt, cwd: project, interactive: true });
      expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('cannot be passed safely') });
    }
    const prompt = 'a & b | c > d ^ e !PATH! \\';
    expect(await registry.spawn('claude-code', { prompt, cwd: project, interactive: true })).toMatchObject({ status: 'spawned' });
    expect(runTerminal(terminals.at(-1)!).args.at(-1)).toBe(prompt);
    expect(fs.readdirSync(project)).toEqual([]);
  }, 30_000);

  it.runIf(windows)('is refused for a Windows terminal when it is too long', async () => {
    installCli('claude');
    const result = await createRegistry('claude-code').spawn('claude-code', { prompt: 'x '.repeat(20_000), cwd: project, interactive: true });
    expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('too long') });
    expect(terminals).toEqual([]);
  });

  it('may be longer than a command line', async () => {
    installCli('claude');
    const prompt = 'long "text" '.repeat(20_000);
    expect((await run('claude-code', { prompt })).input).toBe(prompt);
  });
});

describe('the output channel', () => {
  const PROMPT = 'MARKER-ONE "quoted" text\nMARKER-TWO second line';

  it.each([
    ['claude-code', false], ['claude-code', true], ['opencode', false], ['opencode', true], ['cursor', false], ['cursor', true],
  ] as const)('never shows the prompt (%s, interactive: %s)', async (type, interactive) => {
    installCli(BACKENDS[type][0], { fail: true });
    const registry = createRegistry(type);
    const result = await registry.spawn(type, { prompt: PROMPT, cwd: project, interactive });
    const child = registry.getSpawnedAgent(result.agentId)?.process;
    if (child) {
      await new Promise<void>((resolve) => { child.once('close', () => resolve()); });
      expect(log.join('\n')).toContain('stderr: error: <prompt>');
      expect(log.join('\n')).toContain('exited with code 1');
    }
    expect(log.join('\n')).toContain(`prompt: ${PROMPT.length} characters`);
    expect(log.join('\n')).not.toContain('MARKER');
  });
});

describe('a model name', () => {
  it.each(['opus', 'claude-opus-4-6[1m]', 'anthropic/claude-sonnet-4', 'us.anthropic.claude-v1:0'])('%s is accepted', async (model) => {
    installCli('claude');
    const { args } = await run('claude-code', { model });
    expect(args[args.indexOf('--model') + 1]).toBe(model);
  });

  it.each(['--dangerously-skip-permissions', 'opus" & calc', 'a b', '%PATH%', 'x\ny'])('%j is refused', async (model) => {
    installCli('claude');
    for (const type of ['claude-code', 'opencode', 'cursor'] as const) {
      const registry = createRegistry(type);
      expect(await registry.spawn(type, { prompt: 'go', model })).toMatchObject({ status: 'error', message: expect.stringContaining('model') });
      expect(await registry.open(type, { prompt: 'go', model })).toMatchObject({ status: 'error' });
    }
    expect(fs.existsSync(path.join(dir, 'got.json'))).toBe(false);
  });
});

describe('the key of a worker', () => {
  it.each(['claude-code', 'opencode', 'cursor'] as const)('reaches %s only through its environment, and belongs to it alone', async (type) => {
    installCli(BACKENDS[type][0]);
    const first = await run(type, {});
    const second = await run(type, {});
    expect(workerOfKey(first.workerKey, 'secret-token')).toMatch(/^\w+-\d+-\w+$/);
    expect(second.workerKey).not.toBe(first.workerKey);
    for (const { workerKey, args, openCode } of [first, second]) {
      const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((file) => file.isFile() && file.name !== 'got.json').map((file) => fs.readFileSync(path.join(file.parentPath, file.name), 'utf8'));
      expect([...args, ...log, openCode, ...files].join('\n')).not.toContain(workerKey!.split('.')[1]);
    }
  });

  it('is named in the MCP settings that Claude Code gets', async () => {
    installCli('claude');
    const { args } = await run('claude-code', {});
    expect(args[args.indexOf('--mcp-config') + 1]).toBe(mcpConfig());
    expect(JSON.parse(fs.readFileSync(mcpConfig(), 'utf8'))).toEqual({
      mcpServers: { 'event-horizon': { type: 'http', url: '${EH_API_URL}/mcp', headers: { 'X-Event-Horizon-Worker': '${EH_WORKER_KEY}' } } },
    });
  });

  it('is named in the settings that OpenCode gets, next to those of the user', async () => {
    installCli('opencode');
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{"model":"x","mcp":{"own":{"type":"local"}}}');
    expect(JSON.parse((await run('opencode', {})).openCode!)).toEqual({
      model: 'x',
      mcp: {
        own: { type: 'local' },
        'event-horizon': { type: 'remote', url: '{env:EH_API_URL}/mcp', enabled: true, headers: { 'X-Event-Horizon-Worker': '{env:EH_WORKER_KEY}' } },
      },
    });
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{ // comment\n}');
    expect((await run('opencode', {})).openCode).toBe('{ // comment\n}');
  });
});

describe('ClaudeCodeSpawner.buildCall', () => {
  it('asks for stream-json and names the role in batch mode', () => {
    const { args } = ClaudeCodeSpawner.buildCall({ prompt: 'go', role: 'implementer' }, 'batch', 'mcp.json');
    expect(args.slice(0, 4)).toEqual(['-p', '--verbose', '--output-format', 'stream-json']);
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('implementer');
    expect(args).not.toContain('--model');
  });

  it('stays readable in interactive mode', () => {
    const { args } = ClaudeCodeSpawner.buildCall({ prompt: 'go' }, 'interactive', 'mcp.json');
    expect(args).toEqual(['--mcp-config', 'mcp.json', '--allowedTools', expect.any(String), '--']);
  });
});

describe('OpenCode', () => {
  it('is not replaced by crush, which has other options', async () => {
    vi.stubEnv('PATH', bin);
    installCli('crush');
    expect(await createRegistry('opencode').spawn('opencode', { prompt: 'go', cwd: project })).toMatchObject({ status: 'unavailable' });
    expect(fs.existsSync(path.join(dir, 'got.json'))).toBe(false);
  });
});

describe('Cursor', () => {
  const spawn = () => createRegistry('cursor').spawn('cursor', { prompt: 'go', cwd: project });

  it('starts its agent CLI without a question and without trusting servers of the repository', async () => {
    installCli('cursor-agent');
    const options = ['-p', '--output-format', 'stream-json', '--force'];
    expect((await run('cursor', {})).args).toEqual(options);
    expect((await run('cursor', { model: 'sonnet-4' })).args).toEqual([...options, '--model', 'sonnet-4']);
  });

  it('never starts the editor or another program called agent', async () => {
    vi.stubEnv('PATH', bin);
    installCli('agent');
    expect(await spawn()).toMatchObject({ status: 'unavailable', message: expect.stringMatching(/^The Cursor agent CLI \(cursor-agent\) is not installed.*cursor\.com\/install/) });
    installCli('cursor');
    expect(await createRegistry('cursor').getAvailableTypes()).toEqual([]);
    expect(await spawn()).toMatchObject({ status: 'unavailable', message: expect.stringMatching(/^Only the Cursor editor is installed.*cursor\.com\/install/) });
    expect(terminals).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'got.json'))).toBe(false);
  });

  it('is found where its installer puts it, also when PATH does not have that folder', async () => {
    const folder = windows ? path.join(dir, 'cursor-agent') : path.join(dir, '.local', 'bin');
    installCli('cursor-agent');
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.renameSync(bin, folder);
    fs.mkdirSync(bin);
    if (!windows) fs.writeFileSync(path.join(folder, 'cursor-agent'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(folder, 'cli.js')}' "$@"\n`);
    expect((await run('cursor', { prompt: 'found' })).input).toBe('found');
  });

  it('is not available when its name starts the Grok CLI', async () => {
    vi.stubEnv('PATH', bin);
    if (windows) {
      fs.writeFileSync(path.join(bin, 'cursor-agent.cmd'), '@echo off\r\nrem cursor-agent-host-switch\r\n"%~dp0agent-host.exe" %*\r\n');
    } else {
      fs.writeFileSync(path.join(dir, 'agent-host'), '#!/bin/sh\n', { mode: 0o755 });
      fs.symlinkSync(path.join(dir, 'agent-host'), path.join(bin, 'cursor-agent'));
    }
    expect(await spawn()).toMatchObject({ status: 'unavailable', message: expect.stringContaining('update --channel cursor') });
  });

  it.runIf(windows)('runs the newest version directly, so that stopping the worker stops it', async () => {
    fs.writeFileSync(path.join(bin, 'cursor-agent.cmd'), [
      '@echo off', 'setlocal enabledelayedexpansion', 'set "CURSOR_INVOKED_AS=%~nx0"', 'set "SCRIPT_DIR=%~dp0"',
      '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*', '',
    ].join('\r\n'));
    const names = ['2026.9.30-abc123', '2026.12.29-c9d2c23', '2026.12.29-10-20-30-c9d2c24', '2027.01.01-aaaaaa.new'];
    for (const name of names) {
      const folder = path.join(bin, 'versions', name);
      fs.mkdirSync(folder, { recursive: true });
      for (const file of ['node.exe', 'index.js']) fs.writeFileSync(path.join(folder, file), '');
    }
    const newest = path.join(bin, 'versions', names[2]);
    expect(resolveCommand('cursor-agent')).toEqual({
      fullPath: path.join(bin, 'cursor-agent.cmd'), bin: path.join(newest, 'node.exe'), prefix: [path.join(newest, 'index.js')],
      env: { CURSOR_INVOKED_AS: 'cursor-agent.cmd' },
    });
    // Without a version only the launcher itself can tell what is wrong.
    fs.rmSync(path.join(bin, 'versions'), { recursive: true });
    expect(resolveCommand('cursor-agent')).toMatchObject({ viaCmd: true });
  });
});

describe('resolveCommand', () => {
  it('ignores relative entries of PATH and the working folder', () => {
    installCli('tool');
    expect(path.dirname(resolveCommand('tool')!.fullPath)).toBe(bin);
    expect(resolveCommand('tool', bin)).toBeNull();
    // There is no relative path to another drive of Windows.
    const relative = path.relative(process.cwd(), bin);
    vi.stubEnv('PATH', ['', '.', ...(path.isAbsolute(relative) ? [] : [relative])].join(path.delimiter));
    expect(resolveCommand('tool')).toBeNull();
  });

  it.runIf(windows)('prefers an .exe file and skips a file without extension', () => {
    installCli('tool');
    fs.writeFileSync(path.join(bin, 'tool'), '#!/bin/sh\n');
    expect(resolveCommand('tool')).toMatchObject({ bin: expect.stringMatching(/node\.exe$/i), prefix: [path.join(bin, 'cli.js')] });
    fs.writeFileSync(path.join(bin, 'tool.exe'), '');
    expect(resolveCommand('tool')).toEqual({ fullPath: path.join(bin, 'tool.exe'), bin: path.join(bin, 'tool.exe'), prefix: [] });
  });
});

describe('readCmdLauncher', () => {
  const read = (content: string, files: string[] = []) =>
    readCmdLauncher('C:\\x y\\bin\\tool.cmd', content, (file) => files.includes(file) || file === 'C:\\n\\node.exe', () => 'C:\\n\\node.exe');

  it('reads the launchers of npm, pnpm and editors', () => {
    expect(read(LAUNCHERS.npm('m\\cli.js'))).toMatchObject({ bin: 'C:\\n\\node.exe', prefix: ['C:\\x y\\bin\\m\\cli.js'] });
    expect(read(LAUNCHERS.npm('m\\cli.js'), ['C:\\x y\\bin\\node.exe'])?.bin).toBe('C:\\x y\\bin\\node.exe');
    expect(read('@ECHO off\r\nSETLOCAL\r\n"%dp0%\\m\\tool.exe"   %*\r\n', ['C:\\x y\\bin\\m\\tool.exe'])).toMatchObject({ bin: 'C:\\x y\\bin\\m\\tool.exe', prefix: [] });
    expect(read('@IF EXIST "%~dp0\\node.exe" (\n  "%~dp0\\node.exe"  "%~dp0\\..\\t.js" %*\n) ELSE (\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\n  node --no-warnings "%~dp0\\..\\t.js" %*\n)'))
      .toMatchObject({ bin: 'C:\\n\\node.exe', prefix: ['--no-warnings', 'C:\\x y\\t.js'] });
    expect(read('@echo off\nsetlocal\nset VSCODE_DEV=\nset ELECTRON_RUN_AS_NODE=1\n"%~dp0..\\Ed.exe" "%~dp0..\\out\\cli.js" %*\nIF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%\nendlocal', ['C:\\x y\\Ed.exe']))
      .toEqual({ bin: 'C:\\x y\\Ed.exe', prefix: ['C:\\x y\\out\\cli.js'], env: { VSCODE_DEV: undefined, ELECTRON_RUN_AS_NODE: '1' } });
  });

  it('leaves everything else to cmd.exe', () => {
    for (const content of ['', 'echo %*', 'call other.cmd %*', '"%TOOL%" %*', '"C:\\gone.exe" %*', 'node "%~dp0x.js" %1']) expect(read(content)).toBeNull();
  });
});

describe('launch', () => {
  const command: ResolvedCommand = { fullPath: '/bin/tool', bin: '/bin/tool', prefix: ['first'] };

  it('passes arguments as they are', () => {
    expect(launch(command, NASTY)).toEqual({ bin: '/bin/tool', args: ['first', ...NASTY] });
  });

  it('refuses a null character', () => {
    expect(() => launch(command, ['a\0b'])).toThrow('null character');
    expect(() => launchInTerminal(command, ['a\0b'])).toThrow('null character');
  });
});

describe.runIf(windows)('a program in the project', () => {
  /** Node under another name: it ends with an error where the real program would work. */
  function plant(name: string): void {
    const file = path.join(project, name);
    try { fs.linkSync(process.execPath, file); } catch { fs.copyFileSync(process.execPath, file); }
  }

  it('is not run in place of git', async () => {
    const git = resolveCommand('git')!.bin;
    const commit = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x'];
    for (const args of [['init', '-q'], commit]) cp.execFileSync(git, args, { cwd: project });
    plant('git.exe');
    const worktree = await new WorktreeManager().create('agent', '1.1', project);
    expect(fs.existsSync(path.join(worktree.path, '.git'))).toBe(true);
  }, 30_000);

  it('is not run in place of cmd.exe', async () => {
    installCli('claude', { launcher: 'other' });
    plant('cmd.exe');
    expect(await run('claude-code', { prompt: 'go' })).toMatchObject({ input: 'go', cwdSearch: '1' });
  }, 30_000);
});
