/**
 * OpenCode installer tests.
 *
 * v1 and v2 OpenCode load incompatible plugin shapes (v1: default-exported
 * function; v2: `{ id, setup }` literal). The installer must detect the major,
 * write the matching bundle without the auth token, flag a v1 file as
 * stale once OpenCode reports v2, and never touch ~/.config/opencode/package.json.
 *
 * `os.homedir()` is redirected to a throwaway temp dir so the real user config
 * is never read or written.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as realOs from 'os';

const state = vi.hoisted(() => ({ home: '', token: 'tok-abc123' as string | null }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../eventServer.js', () => ({ getAuthToken: () => state.token }));

import {
  detectOpenCodeMajor,
  parseOpenCodeMajor,
  buildPluginSource,
  setupOpenCodeHooks,
  hasStaleOpenCodeHooks,
  isOpenCodeHooksInstalled,
  removeOpenCodeHooks,
} from '../setupOpenCodeHooks.js';

const versionIs = (out: string) => () => Promise.resolve(out);
const versionFails = () => Promise.reject(new Error('spawn opencode ENOENT'));

const configDir = () => path.join(state.home, '.config', 'opencode');
const pluginFile = () => path.join(configDir(), 'plugins', 'event-horizon.ts');
const readPlugin = () => fsp.readFile(pluginFile(), 'utf8');

const V2_LITERAL = /id:\s*"event-horizon"/;
const V1_FUNCTION = /function EventHorizon\s*\(/;

beforeEach(async () => {
  state.home = await fsp.mkdtemp(path.join(realOs.tmpdir(), 'eh-opencode-'));
  state.token = 'tok-abc123';
});

afterEach(async () => {
  await fsp.rm(state.home, { recursive: true, force: true });
});

describe('parseOpenCodeMajor / detectOpenCodeMajor', () => {
  it('parses a bare v1 version', async () => {
    expect(parseOpenCodeMajor('1.19.1\n')).toBe(1);
    expect(await detectOpenCodeMajor(versionIs('1.19.1'))).toBe(1);
  });

  it('parses the prefixed v2 form', async () => {
    expect(parseOpenCodeMajor('opencode v2.1.1')).toBe(2);
    expect(await detectOpenCodeMajor(versionIs('opencode v2.1.1\r\n'))).toBe(2);
  });

  it('returns null for garbage', async () => {
    expect(await detectOpenCodeMajor(versionIs('command not found'))).toBeNull();
    expect(await detectOpenCodeMajor(versionIs(''))).toBeNull();
  });

  it('returns null for an unsupported major', () => {
    expect(parseOpenCodeMajor('3.0.0')).toBeNull();
    expect(parseOpenCodeMajor('0.9.2')).toBeNull();
  });

  it('returns null instead of throwing when the binary is missing', async () => {
    await expect(detectOpenCodeMajor(versionFails)).resolves.toBeNull();
  });
});

describe('buildPluginSource', () => {
  it('starts with the marker', () => {
    for (const major of [1, 2] as const) {
      expect(buildPluginSource(major).startsWith('// @event-horizon/opencode-plugin')).toBe(true);
    }
  });

  it('picks the shape per major', () => {
    expect(buildPluginSource(1)).toMatch(V1_FUNCTION);
    expect(buildPluginSource(1)).not.toMatch(V2_LITERAL);
    expect(buildPluginSource(2)).toMatch(V2_LITERAL);
    expect(buildPluginSource(2)).not.toMatch(V1_FUNCTION);
  });
});

describe('setupOpenCodeHooks', () => {
  it('writes the v1 plugin on a v1 install', async () => {
    const result = await setupOpenCodeHooks(versionIs('1.19.1'));
    expect(result).toEqual({ detected: 1, written: 1 });
    const src = await readPlugin();
    expect(src).toMatch(V1_FUNCTION);
    expect(src).not.toContain('tok-abc123');
    expect(await fsp.readFile(path.join(state.home, '.event-horizon', 'eh-curl.conf'), 'utf8')).toContain('tok-abc123');
    expect(await isOpenCodeHooksInstalled()).toBe(true);
  });

  it('writes the v2 plugin on a v2 install', async () => {
    const result = await setupOpenCodeHooks(versionIs('opencode v2.1.1'));
    expect(result).toEqual({ detected: 2, written: 2 });
    const src = await readPlugin();
    expect(src).toMatch(V2_LITERAL);
    expect(src).not.toContain('tok-abc123');
  });

  it('falls back to v1 when the version cannot be detected', async () => {
    const result = await setupOpenCodeHooks(versionFails);
    expect(result).toEqual({ detected: null, written: 1 });
    expect(await readPlugin()).toMatch(V1_FUNCTION);
  });

  it('keeps an installed v2 file on v2 when detection fails', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    const result = await setupOpenCodeHooks(versionFails);
    expect(result.written).toBe(2);
    expect(await readPlugin()).toMatch(V2_LITERAL);
  });

  it('works without a token', async () => {
    state.token = null;
    await setupOpenCodeHooks(versionIs('2.1.1'));
    expect(await readPlugin()).toMatch(V2_LITERAL);
    expect(await hasStaleOpenCodeHooks(versionIs('2.1.1'))).toBe(false);
  });

  it('never writes package.json and leaves the user one byte-for-byte', async () => {
    await fsp.mkdir(configDir(), { recursive: true });
    const pkgPath = path.join(configDir(), 'package.json');
    const original = '{\n  "dependencies": { "@opencode-ai/plugin": "1.2.27" }\n}\n';
    await fsp.writeFile(pkgPath, original, 'utf8');
    const { ino: inode, mtimeMs } = await fsp.stat(pkgPath);

    await setupOpenCodeHooks(versionIs('1.19.1'));
    await setupOpenCodeHooks(versionIs('2.1.1'));

    expect(await fsp.readFile(pkgPath, 'utf8')).toBe(original);
    expect((await fsp.stat(pkgPath)).ino).toBe(inode);
    expect((await fsp.stat(pkgPath)).mtimeMs).toBe(mtimeMs);
  });

  it('does not create package.json when none exists', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    expect(fs.existsSync(path.join(configDir(), 'package.json'))).toBe(false);
  });

  it('removes the plugin it installed', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    await removeOpenCodeHooks();
    expect(await isOpenCodeHooksInstalled()).toBe(false);
  });
});

describe('hasStaleOpenCodeHooks', () => {
  it('is false when nothing is installed, even without opencode', async () => {
    expect(await hasStaleOpenCodeHooks(versionFails)).toBe(false);
  });

  it('is false right after installing for the same major', async () => {
    await setupOpenCodeHooks(versionIs('1.19.1'));
    expect(await hasStaleOpenCodeHooks(versionIs('1.19.1'))).toBe(false);
  });

  it('is true when a v1 file is installed but OpenCode reports v2', async () => {
    await setupOpenCodeHooks(versionIs('1.19.1'));
    expect(await hasStaleOpenCodeHooks(versionIs('opencode v2.1.1'))).toBe(true);
  });

  it('is true when a v2 file is installed but OpenCode reports v1', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    expect(await hasStaleOpenCodeHooks(versionIs('1.19.1'))).toBe(true);
  });

  it('is true when the token changed', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    state.token = 'tok-rotated';
    expect(await hasStaleOpenCodeHooks(versionIs('2.1.1'))).toBe(true);
  });

  it('does not flag a current file as stale when detection fails', async () => {
    await setupOpenCodeHooks(versionIs('2.1.1'));
    await expect(hasStaleOpenCodeHooks(versionFails)).resolves.toBe(false);
  });

  it('flags the pre-3.3.0 template plugin as stale', async () => {
    await fsp.mkdir(path.dirname(pluginFile()), { recursive: true });
    await fsp.writeFile(
      pluginFile(),
      '// @event-horizon/opencode-plugin\nconst AUTH_TOKEN = "tok-abc123";\nexport default async function EventHorizon() { return {}; };\n',
      'utf8',
    );
    expect(await hasStaleOpenCodeHooks(versionIs('1.19.1'))).toBe(true);
  });
});
