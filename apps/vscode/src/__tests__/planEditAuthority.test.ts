import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PlanEditAuthority } from '../planEditAuthority.js';

describe('PlanEditAuthority', () => {
  it('lastWriter returns latest writer within window', () => {
    const a = new PlanEditAuthority();
    const now = Date.now();
    a.recordWrite('a', 'C:\\proj\\PLAN.md', now - 1000);
    a.recordWrite('b', 'c:/proj/plan.md', now - 500);
    expect(a.lastWriter('c:/proj/plan.md')).toBe('b');
  });

  it('lastWriter returns null after window', () => {
    const a = new PlanEditAuthority();
    a.recordWrite('a', 'plan.md', Date.now() - 10_000);
    expect(a.lastWriter('plan.md')).toBeNull();
    expect(a.lastWriter('other.md')).toBeNull();
  });

  it('recognises a plan file that an agent reports through a linked folder', () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-pea-')));
    try {
      fs.mkdirSync(path.join(dir, 'real'));
      // A junction needs no special rights on Windows; other systems ignore the type.
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
      const plan = path.join(dir, 'real', 'PLAN.md');
      fs.writeFileSync(plan, '# P');
      const a = new PlanEditAuthority();
      a.recordWrite('worker', path.join(dir, 'link', 'PLAN.md'));
      expect(a.lastWriter(plan)).toBe('worker');
      const rule = a.ownershipRuleFor(() => [{ sourceFile: plan, orchestratorAgentId: 'orch' }]);
      expect(rule(path.join(dir, 'link', 'PLAN.md'))).toBe('orch');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ownershipRuleFor maps plan files to orchestrator, ignoring inline/null', () => {
    const a = new PlanEditAuthority();
    const rule = a.ownershipRuleFor(() => [
      { sourceFile: 'inline', orchestratorAgentId: 'x' },
      { sourceFile: 'C:\\p\\a.md', orchestratorAgentId: null },
      { sourceFile: 'C:\\p\\b.md', orchestratorAgentId: 'orch' },
    ]);
    expect(rule('c:/p/b.md')).toBe('orch');
    expect(rule('c:/p/a.md')).toBeNull();
    expect(rule('inline')).toBeNull();
    expect(rule('c:/p/other.ts')).toBeNull();
  });
});
