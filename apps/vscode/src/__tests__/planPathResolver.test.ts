import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolvePlanPath, readPlanFile, writePlanFile } from '../planPathResolver';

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

describe('a plan file that changes after it was resolved', () => {
  let project: string;
  let plan: string;

  /** False where links to files need a privilege. Links to folders work everywhere. */
  const canLinkFiles = (() => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-link-'));
    try {
      fs.symlinkSync(path.join(probe, 'a'), path.join(probe, 'b'), 'file');
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  })();

  beforeEach(async () => {
    project = fs.mkdtempSync(path.join(root, 'project-'));
    fs.mkdirSync(path.join(project, 'docs'));
    fs.writeFileSync(path.join(project, 'docs', 'plan.md'), '# plan\n');
    const resolved = await resolvePlanPath('docs/plan.md', [project]);
    if (!resolved.ok) throw new Error(resolved.error);
    plan = resolved.absPath;
  });

  async function expectRefused(reason: RegExp): Promise<void> {
    await expect(readPlanFile(plan)).rejects.toThrow(reason);
    await expect(writePlanFile(plan, '# new\n')).rejects.toThrow(reason);
  }

  it('is not followed to another folder', async () => {
    const target = path.join(project, 'elsewhere');
    fs.renameSync(path.join(project, 'docs'), target);
    fs.symlinkSync(target, path.join(project, 'docs'), 'junction');
    await expectRefused(/replaced by a link/);
    expect(fs.readdirSync(target)).toEqual(['plan.md']);
    expect(fs.readFileSync(path.join(target, 'plan.md'), 'utf8')).toBe('# plan\n');
  });

  it.skipIf(!canLinkFiles)('is not followed to another file', async () => {
    const target = path.join(project, 'other.md');
    fs.renameSync(plan, target);
    fs.symlinkSync(target, plan, 'file');
    await expectRefused(/replaced by a link/);
    expect(fs.readFileSync(target, 'utf8')).toBe('# plan\n');
    expect(fs.lstatSync(plan).isSymbolicLink()).toBe(true);
  });

  it('is refused when it is gone, a folder or too large', async () => {
    fs.rmSync(plan);
    await expectRefused(/not found/);
    fs.mkdirSync(plan);
    await expectRefused(/Not a regular file/);
    fs.rmdirSync(plan);
    fs.writeFileSync(plan, Buffer.alloc(1_048_577, 97));
    await expectRefused(/too large/);
  });

  it('keeps working through a linked folder', async () => {
    const link = path.join(root, `link-${path.basename(project)}`);
    fs.symlinkSync(project, link, 'junction');
    const resolved = await resolvePlanPath('docs/plan.md', [link]);
    expect(resolved).toEqual({ ok: true, absPath: plan });
    await writePlanFile(plan, '# new\n');
    expect(await readPlanFile(plan)).toBe('# new\n');
  });

  it('is replaced in one step, with its permissions', async () => {
    fs.chmodSync(plan, 0o664);
    const { mode } = fs.statSync(plan);
    // A second name keeps the old content only if the file is replaced, not overwritten.
    const second = path.join(project, 'second.md');
    fs.linkSync(plan, second);
    await writePlanFile(plan, '# new\n');
    expect(fs.readFileSync(plan, 'utf8')).toBe('# new\n');
    expect(fs.readFileSync(second, 'utf8')).toBe('# plan\n');
    expect(fs.statSync(plan).mode).toBe(mode);
    expect(fs.readdirSync(path.dirname(plan))).toEqual(['plan.md']);
  });

  it('is not changed when it is read-only', async () => {
    if (process.getuid?.() === 0) return; // may write everything
    fs.chmodSync(plan, 0o444);
    await expect(writePlanFile(plan, '# new\n')).rejects.toThrow();
    expect(fs.readFileSync(plan, 'utf8')).toBe('# plan\n');
    fs.chmodSync(plan, 0o644);
  });
});
