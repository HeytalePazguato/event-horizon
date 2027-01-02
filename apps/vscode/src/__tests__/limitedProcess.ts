/**
 * Runs code that could block without end in a process of its own, which is
 * stopped after a time limit. A failure then costs one test, not the run.
 */
import { spawnSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';

/** `script` imports modules by their path from this folder. Returns what it wrote to stdout. */
export function runLimited(script: string, args: string[], limitMs = 20_000): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-limited-'));
  try {
    const outfile = path.join(dir, 'script.cjs');
    esbuild.buildSync({
      stdin: { contents: script, resolveDir: __dirname, loader: 'ts' },
      outfile,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      logLevel: 'error',
    });
    fs.copyFileSync(createRequire(__filename).resolve('sql.js/dist/sql-wasm.wasm'), path.join(dir, 'sql-wasm.wasm'));
    const { stdout, stderr, status, signal } = spawnSync(process.execPath, [outfile, ...args], { encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL' });
    if (status !== 0) throw new Error(`The process ended with ${signal ?? status}\n${stderr}`);
    return stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}
