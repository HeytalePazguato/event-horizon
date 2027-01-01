import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolvePlanPath, readPlanFile } from '../planPathResolver';

let root: string;
let ws: string;
let outside: string;

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-resolver-')));
  ws = path.join(root, 'ws');
  outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(ws, 'docs', 'plan.md'), '# plan\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(ws, 'big.md'), Buffer.alloc(1_048_577, 97));
  fs.writeFileSync(path.join(root, 'outside.md'), '# out\n');
  fs.writeFileSync(path.join(outside, 'secret.md'), '# secret\n');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolvePlanPath', () => {
  it('accepts a relative path inside a folder', async () => {
    const r = await resolvePlanPath('docs/plan.md', [ws]);
    expect(r).toEqual({ ok: true, absPath: path.join(ws, 'docs', 'plan.md') });
    if (r.ok) expect(await readPlanFile(r.absPath)).toBe('# plan\n');
  });

  it('accepts an absolute path inside a folder', async () => {
    const abs = path.join(ws, 'docs', 'plan.md');
    expect(await resolvePlanPath(abs, [ws])).toEqual({ ok: true, absPath: abs });
  });

  it('first folder containing the file wins', async () => {
    const r = await resolvePlanPath('docs/plan.md', [outside, ws]);
    expect(r.ok).toBe(true);
  });

  it('rejects ../outside.md', async () => {
    const r = await resolvePlanPath('../outside.md', [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/outside/i);
  });

  it('rejects an absolute path outside', async () => {
    const r = await resolvePlanPath(path.join(outside, 'secret.md'), [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/outside/i);
  });

  it('rejects a symlink inside pointing outside', async () => {
    const link = path.join(ws, 'link.md');
    try {
      fs.symlinkSync(path.join(outside, 'secret.md'), link, 'file');
    } catch {
      return; // symlink creation not permitted (Windows without privilege)
    }
    const r = await resolvePlanPath('link.md', [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/outside/i);
  });

  it('rejects non-.md files', async () => {
    const r = await resolvePlanPath('notes.txt', [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/\.md/);
  });

  it('rejects files over 1 MB', async () => {
    const r = await resolvePlanPath('big.md', [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/too large/i);
  });

  it('rejects missing files', async () => {
    const r = await resolvePlanPath('nope.md', [ws]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not found/i);
  });

  it('rejects empty workspace folders', async () => {
    const r = await resolvePlanPath('docs/plan.md', []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/workspace/i);
  });

  it('accepts a plan under a directory whose name starts with two dots', async () => {
    fs.mkdirSync(path.join(ws, '..docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, '..docs', 'p.md'), '# p\n');
    const r = await resolvePlanPath(path.join('..docs', 'p.md'), [ws]);
    expect(r).toEqual({ ok: true, absPath: path.join(ws, '..docs', 'p.md') });
  });
});

describe('resolvePlanPath with an agent', () => {
  let home: string;
  let projectA: string;
  let projectB: string;
  let sub: string;
  let tree: string;

  const write = (folder: string, rel: string, text = '# plan\n'): string => {
    const file = path.join(folder, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const rel = path.join('docs', 'plans', 'X.md');
  const resolve = (input: string, cwd: string, projectRoot: string, folders = [projectA]) =>
    resolvePlanPath(input, folders, { cwd, projectRoot }, home);

  beforeAll(async () => {
    const base = await fs.promises.realpath(root);
    home = path.join(base, 'home');
    projectA = path.join(base, 'a');
    projectB = path.join(base, 'b');
    sub = path.join(projectB, 'packages', 'core');
    tree = path.join(base, 'b-worktree');
    fs.mkdirSync(home);
    fs.mkdirSync(sub, { recursive: true });
    write(projectA, rel, '# A\n');
    write(projectB, rel, '# B\n');
    const gitDir = path.join(projectB, '.git', 'worktrees', 'wt');
    fs.mkdirSync(gitDir, { recursive: true });
    write(tree, '.git', `gitdir: ${gitDir}\n`);
    write(tree, 'copy.md');
    write(home, 'private.md');
  });

  it('loads a plan of another project by relative path, preferring the agent over the window', async () => {
    expect(await resolve(rel, projectB, projectB)).toEqual({ ok: true, absPath: path.join(projectB, rel) });
  });

  it('loads a plan of another project by absolute path', async () => {
    const abs = path.join(projectB, rel);
    expect(await resolve(abs, projectB, projectB)).toEqual({ ok: true, absPath: abs });
  });

  it('works with no workspace folder open', async () => {
    expect((await resolve(rel, projectB, projectB, [])).ok).toBe(true);
  });

  it('falls back from a subfolder cwd to the project root, then the workspace', async () => {
    expect(await resolve(rel, sub, projectB)).toEqual({ ok: true, absPath: path.join(projectB, rel) });
    write(projectA, 'only-a.md');
    expect(await resolve('only-a.md', sub, projectB)).toEqual({ ok: true, absPath: path.join(projectA, 'only-a.md') });
  });

  it('tries cwd before the project root', async () => {
    const own = write(sub, 'near.md');
    write(projectB, 'near.md');
    expect(await resolve('near.md', sub, projectB)).toEqual({ ok: true, absPath: own });
  });

  it('allows the worktree that contains cwd', async () => {
    const copy = path.join(tree, 'copy.md');
    expect(await resolve('copy.md', tree, projectB)).toEqual({ ok: true, absPath: copy });
    expect(await resolve(copy, tree, projectB)).toEqual({ ok: true, absPath: copy });
    expect((await resolve(copy, projectB, projectB)).ok).toBe(false);
  });

  it('refuses a file outside all allowed folders', async () => {
    const r = await resolve(path.join(outside, 'secret.md'), projectB, projectB);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/outside/i);
  });

  it('does not allow a cwd that is not a worktree and not the project', async () => {
    expect((await resolve(path.join(outside, 'secret.md'), outside, projectB)).ok).toBe(false);
  });

  it('refuses a link in the project that leads outside', async () => {
    try {
      // A junction needs no privilege on Windows; other systems ignore the type.
      fs.symlinkSync(outside, path.join(projectB, 'out'), 'junction');
    } catch {
      return; // symlink creation not permitted
    }
    const r = await resolve(path.join('out', 'secret.md'), projectB, projectB);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/outside/i);
  });

  it('gives no access for a home folder, its ancestor or a filesystem root', async () => {
    const file = path.join(home, 'private.md');
    for (const folder of [home, path.dirname(home), path.parse(home).root]) {
      expect((await resolve(file, folder, folder)).ok).toBe(false);
      expect((await resolve('private.md', folder, folder)).ok).toBe(false);
    }
  });
});
