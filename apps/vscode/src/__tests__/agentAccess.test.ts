/** The MCP entries of connected agents in their own settings files. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setAgentKeySource, writeMcpEntry } from '../agentAccess.js';
import { registerCopilotMcpServer } from '../setupCopilotHooks.js';
import { registerCursorMcpServer, unregisterCursorMcpServer } from '../setupCursorHooks.js';
import { registerMcpServer, unregisterMcpServer } from '../setupHooks.js';
import { registerOpenCodeMcpServer, unregisterOpenCodeMcpServer } from '../setupOpenCodeHooks.js';

vi.mock('vscode', async (original) => ({ ...await original<object>(), lm: undefined }));

let home: string;
const get = vi.fn();
const end = vi.fn(async () => {});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-access-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  expect(os.homedir()).toBe(home);
  get.mockReset().mockResolvedValue('eh_key_1');
  end.mockClear();
  setAgentKeySource({ get, end });
});
afterEach(() => {
  setAgentKeySource(null);
  vi.unstubAllEnvs();
  Object.assign(vscode.workspace, { workspaceFolders: [] });
  fs.rmSync(home, { recursive: true, force: true });
});

const Authorization = 'Bearer eh_key_1';
const AGENTS = [
  { agent: 'claude-code', file: '.claude.json', section: 'mcpServers', register: registerMcpServer, unregister: unregisterMcpServer, withKey: { headers: { Authorization } } },
  { agent: 'opencode', file: '.config/opencode/opencode.json', section: 'mcp', register: registerOpenCodeMcpServer, unregister: unregisterOpenCodeMcpServer, withKey: { oauth: false, headers: { Authorization } } },
  { agent: 'cursor', file: '.cursor/mcp.json', section: 'mcpServers', register: registerCursorMcpServer, unregister: unregisterCursorMcpServer, withKey: { headers: { Authorization, 'X-Event-Horizon-Worker': '${env:EH_WORKER_KEY}' } } },
];

describe.each(AGENTS)('$agent', ({ agent, file: name, section, register, unregister, withKey }) => {
  const read = () => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'));

  it('gets its key, signs in without one, and leaves the other settings alone', async () => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ own: 1, [section]: { mine: { command: 'x' } } }));

    await register('connect');
    expect(get).toHaveBeenCalledWith(agent, 'connect');
    expect(read()).toMatchObject({ own: 1, [section]: { mine: { command: 'x' }, 'event-horizon': withKey } });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);

    get.mockResolvedValue(null);
    await register('refresh');
    expect(JSON.stringify(read())).not.toMatch(/Authorization|oauth/);
    expect(read()[section]['event-horizon'].url).toBe('http://127.0.0.1:28765/mcp');

    await unregister();
    expect(end).toHaveBeenCalledWith(agent);
    expect(read()).toEqual({ own: 1, [section]: { mine: { command: 'x' } } });
  });

  it('does not change a file with an error', async () => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ "secret": "abc", // mine');
    const error = await register('connect').then(() => null, (err: Error) => err);
    expect(error?.message).toContain('not valid JSON');
    expect(error?.message).not.toContain('abc');
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "secret": "abc", // mine');
  });
});

describe('Copilot', () => {
  it('never gets its key into a file of the project', async () => {
    Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { fsPath: home } }] });
    await registerCopilotMcpServer('connect');
    expect(fs.readFileSync(path.join(home, '.vscode', 'mcp.json'), 'utf8')).not.toContain('eh_key');
  });

  it('needs no file where the editor asks for the server, and an old entry goes', async () => {
    Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { fsPath: home } }] });
    await registerCopilotMcpServer('connect');
    Object.assign(vscode, { lm: { registerMcpServerDefinitionProvider: () => {} } });
    try {
      await registerCopilotMcpServer('refresh');
    } finally {
      Object.assign(vscode, { lm: undefined });
    }
    expect(JSON.parse(fs.readFileSync(path.join(home, '.vscode', 'mcp.json'), 'utf8'))).toEqual({ servers: {} });
  });
});

it('writes only if something changes', async () => {
  const file = path.join(home, 'x.json');
  fs.writeFileSync(file, '\uFEFF{"a":{"event-horizon":{"b":1}}}');
  await writeMcpEntry(file, 'a', { b: 1 });
  expect(fs.readFileSync(file, 'utf8')).toBe('\uFEFF{"a":{"event-horizon":{"b":1}}}');
  await writeMcpEntry(path.join(home, 'none.json'), 'a', null);
  expect(fs.existsSync(path.join(home, 'none.json'))).toBe(false);
});
