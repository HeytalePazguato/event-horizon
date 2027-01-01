/**
 * Hook files written for another port must move to EH_PORT, and a window that
 * does not own the port must not write any.
 *
 * `os.homedir()` is redirected to a throwaway temp dir so the real user config
 * is never read or written.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

// The Copilot installer registers its file in the user settings.
vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback, update: () => Promise.resolve() }),
  },
}));

vi.mock('../eventServer.js', () => ({ getAuthToken: () => 'tok-abc123' }));

import { EH_PORT, setPortBusy } from '../port.js';

let claude: typeof import('../setupHooks.js');
let cursor: typeof import('../setupCursorHooks.js');
let copilot: typeof import('../setupCopilotHooks.js');
let openCode: typeof import('../setupOpenCodeHooks.js');

const OLD_PORTS = [EH_PORT + 1, EH_PORT + 2, EH_PORT + 5];
const file = (...parts: string[]) => path.join(state.home, ...parts);
const claudeSettings = () => file('.claude', 'settings.json');
const cursorHooks = () => file('.cursor', 'hooks.json');
const copilotHooks = () => file('.event-horizon', 'copilot-hooks.json');
const hookScript = () => file('.event-horizon', 'eh-hook.sh');
const openCodePlugin = () => file('.config', 'opencode', 'plugins', 'event-horizon.ts');
const openCodeConfig = () => file('.opencode', 'config.json');

function write(target: string, content: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
}
const read = (target: string) => fs.readFileSync(target, 'utf8');
const curl = (port: number, route: string) => `curl -s -X POST http://127.0.0.1:${port}/${route} -d @-`;
const v1 = () => Promise.resolve('1.19.1');

function writeOldFiles(port: number): void {
  write(claudeSettings(), { hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: curl(port, 'claude') }] }] } });
  write(cursorHooks(), { version: 1, hooks: { stop: [{ command: curl(port, 'cursor') }] } });
  write(copilotHooks(), { hooks: { Stop: [{ type: 'command', command: curl(port, 'copilot') }] } });
  write(openCodePlugin(), `// @event-horizon/opencode-plugin (opencode v1)\nconst PORT = ${port};\n`);
  write(openCodeConfig(), { hooks: { stop: [{ command: curl(port, 'opencode') }] } });
}

beforeAll(async () => {
  state.home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'eh-port-'));
  // Imported late: some installers fix their paths when the module loads.
  claude = await import('../setupHooks.js');
  cursor = await import('../setupCursorHooks.js');
  copilot = await import('../setupCopilotHooks.js');
  openCode = await import('../setupOpenCodeHooks.js');
});

beforeEach(() => setPortBusy(false));

afterAll(() => {
  setPortBusy(false);
  fs.rmSync(state.home, { recursive: true, force: true });
});

describe.each(OLD_PORTS)('hook files written for port %i', (port) => {
  beforeEach(() => writeOldFiles(port));

  it('are recognised as installed and moved to EH_PORT', async () => {
    expect(await claude.isClaudeCodeHooksInstalled()).toBe(true);
    expect(await cursor.isCursorHooksInstalled()).toBe(true);
    expect(await copilot.isCopilotHooksInstalled()).toBe(true);
    expect(await openCode.isOpenCodeHooksInstalled()).toBe(true);

    await claude.setupClaudeCodeHooks();
    await cursor.setupCursorHooks();
    await copilot.setupCopilotHooks();
    await openCode.setupOpenCodeHooks(v1);

    for (const target of [claudeSettings(), cursorHooks(), copilotHooks(), openCodePlugin(), openCodeConfig()]) {
      expect(read(target)).not.toContain(String(port));
    }
    // The hooks of Claude Code, Cursor and Copilot run scripts, which contain the port.
    for (const target of [hookScript(), openCodePlugin(), openCodeConfig()]) {
      expect(read(target)).toContain(String(EH_PORT));
    }
    for (const target of [claudeSettings(), cursorHooks(), copilotHooks()]) {
      expect(read(target)).toContain('.event-horizon/eh-hook.');
    }
    expect(await claude.hasStaleClaudeCodeHooks()).toBe(false);
    expect(await cursor.hasStaleCursorHooks()).toBe(false);
    expect(await copilot.hasStaleCopilotHooks()).toBe(false);
  });

  it('can be removed', async () => {
    await claude.removeClaudeCodeHooks();
    await cursor.removeCursorHooks();
    await copilot.removeCopilotHooks();
    expect(await claude.isClaudeCodeHooksInstalled()).toBe(false);
    expect(await cursor.isCursorHooksInstalled()).toBe(false);
    expect(await copilot.isCopilotHooksInstalled()).toBe(false);
  });
});

describe('hooks that run the scripts', () => {
  it('are installed once and can be removed', async () => {
    writeOldFiles(OLD_PORTS[0]);
    for (let i = 0; i < 2; i++) {
      await claude.setupClaudeCodeHooks();
      await cursor.setupCursorHooks();
      await copilot.setupCopilotHooks();
    }
    expect(JSON.parse(read(claudeSettings())).hooks.Stop).toHaveLength(1);
    expect(JSON.parse(read(cursorHooks())).hooks.stop).toHaveLength(1);

    await claude.removeClaudeCodeHooks();
    await cursor.removeCursorHooks();
    await copilot.removeCopilotHooks();
    expect(await claude.isClaudeCodeHooksInstalled()).toBe(false);
    expect(await cursor.isCursorHooksInstalled()).toBe(false);
    expect(await copilot.isCopilotHooksInstalled()).toBe(false);
  });
});

describe('a window that does not own the port', () => {
  it('writes no hook file', async () => {
    writeOldFiles(OLD_PORTS[0]);
    const targets = [claudeSettings(), cursorHooks(), copilotHooks(), openCodePlugin(), openCodeConfig()];
    const before = targets.map(read);
    setPortBusy(true);

    await expect(claude.setupClaudeCodeHooks()).rejects.toThrow(/another window or program/);
    await expect(cursor.setupCursorHooks()).rejects.toThrow(/another window or program/);
    await expect(copilot.setupCopilotHooks()).rejects.toThrow(/another window or program/);
    await expect(openCode.setupOpenCodeHooks(v1)).rejects.toThrow(/another window or program/);
    expect(targets.map(read)).toEqual(before);
  });
});
