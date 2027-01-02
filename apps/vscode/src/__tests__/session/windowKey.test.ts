import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ts from 'typescript';
import { createNonce, createProof, loadOrCreateWindowKey, verifyProof } from '../../session/windowKey';

const links = vi.hoisted(() => ({ supported: true }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    link: (from: string, to: string) =>
      links.supported ? actual.link(from, to) : Promise.reject(Object.assign(new Error('no links'), { code: 'ENOTSUP' })),
  };
});

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-key-'));
});

afterEach(() => {
  links.supported = true;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A process that loads the key when told to, so that all start together. */
function startWorker(script: string, dir: string): { child: ChildProcess; ready: Promise<void>; key: Promise<string> } {
  const child = spawn(process.execPath, [script, dir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => { out += d; });
  child.stderr?.on('data', (d) => { err += d; });
  const key = new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.once('message', () => resolve());
    key.catch(reject);
  });
  return { child, ready, key };
}

describe('loadOrCreateWindowKey', () => {
  it('gives 20 processes that start at once the same complete key', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../session/windowKey.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    fs.writeFileSync(path.join(root, 'windowKey.js'), outputText);
    const script = path.join(root, 'worker.js');
    fs.writeFileSync(script, `
      const { loadOrCreateWindowKey } = require('./windowKey.js');
      process.once('message', async () => {
        const key = await loadOrCreateWindowKey(process.argv[2]);
        process.stdout.write(key.toString('hex'), () => process.disconnect());
      });
      process.send('ready');
    `);

    const dir = path.join(root, 'home', '.event-horizon');
    const workers = Array.from({ length: 20 }, () => startWorker(script, dir));
    try {
      await Promise.all(workers.map((w) => w.ready));
      for (const w of workers) w.child.send('go');
      const keys = await Promise.all(workers.map((w) => w.key));

      const stored = fs.readFileSync(path.join(dir, 'window.key'));
      expect(stored).toHaveLength(32);
      expect(new Set(keys)).toEqual(new Set([stored.toString('hex')]));
      expect(fs.readdirSync(dir)).toEqual(['window.key']);
    } finally {
      for (const w of workers) w.child.kill();
    }
  }, 60_000);

  it('returns the existing key', async () => {
    const first = await loadOrCreateWindowKey(root);
    expect(await loadOrCreateWindowKey(root)).toEqual(first);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(root, 'window.key')).mode & 0o777).toBe(0o600);
    }
  });

  it('agrees on one key without hard links', async () => {
    links.supported = false;
    const keys = await Promise.all(Array.from({ length: 10 }, () => loadOrCreateWindowKey(root)));
    expect(keys[0]).toHaveLength(32);
    for (const key of keys) expect(key).toEqual(keys[0]);
    expect(fs.readdirSync(root)).toEqual(['window.key']);
  });

  it('waits for a key that is still being written', async () => {
    const file = path.join(root, 'window.key');
    const key = Buffer.alloc(32, 7);
    fs.writeFileSync(file, key.subarray(0, 5));
    const loading = loadOrCreateWindowKey(root);
    fs.appendFileSync(file, key.subarray(5));
    expect(await loading).toEqual(key);
  });
});

describe('proofs', () => {
  const key = Buffer.alloc(32, 1);
  const host = createNonce();
  const replica = createNonce();
  const proof = createProof(key, 'host', host, replica);

  it('accepts the matching proof', () => {
    expect(verifyProof(key, proof, 'host', host, replica)).toBe(true);
    expect(host).not.toBe(replica);
  });

  it('refuses another key, role or nonce, and a reflected proof', () => {
    expect(verifyProof(Buffer.alloc(32, 2), proof, 'host', host, replica)).toBe(false);
    expect(verifyProof(key, proof, 'replica', host, replica)).toBe(false);
    expect(verifyProof(key, proof, 'host', createNonce(), replica)).toBe(false);
    expect(verifyProof(key, proof, 'host', host, createNonce())).toBe(false);
    expect(verifyProof(key, proof, 'replica', replica, host)).toBe(false);
    expect(verifyProof(key, '', 'host', host, replica)).toBe(false);
    expect(verifyProof(key, proof.slice(2), 'host', host, replica)).toBe(false);
  });

  it('keeps the borders between the fields', () => {
    expect(createProof(key, 'host', 'ab', 'c')).not.toBe(createProof(key, 'host', 'a', 'bc'));
  });
});
