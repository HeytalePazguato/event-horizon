/** The MCP entry in Cursor's own settings file, which its editor and the workers share. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerCursorMcpServer } from '../setupCursorHooks.js';

let home: string;
let file: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-cursor-'));
  file = path.join(home, '.cursor', 'mcp.json');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  expect(os.homedir()).toBe(home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const entry = {
  url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/),
  headers: { 'X-Event-Horizon-Worker': '${env:EH_WORKER_KEY}' },
};

it('names the variable with the key of a worker, and keeps the other servers', async () => {
  await registerCursorMcpServer();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mcpServers: { 'event-horizon': entry } });

  fs.writeFileSync(file, '{"mcpServers":{"own":{"command":"x"},"event-horizon":{"url":"http://127.0.0.1:1/mcp"}}}');
  await registerCursorMcpServer();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mcpServers: { own: { command: 'x' }, 'event-horizon': entry } });

  const text = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
  fs.writeFileSync(file, text);
  await registerCursorMcpServer();
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
});

it('does not replace a file that it cannot read', async () => {
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{ "mcpServers": { // mine');
  await expect(registerCursorMcpServer()).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('{ "mcpServers": { // mine');
});
