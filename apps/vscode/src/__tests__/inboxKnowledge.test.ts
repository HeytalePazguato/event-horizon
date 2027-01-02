/**
 * Knowledge push through the prompt-submit inbox notice (task 5.5).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentStateManager } from '@event-horizon/core';
import {
  buildInboxNotice,
  sharedKnowledge,
  messageQueue,
  _resetKnowledgeSent,
  KNOWLEDGE_NOTICE_MAX_CHARS,
  planBoardManager,
  lockManager,
  fileActivityTracker,
  roleManager,
  agentProfiler,
  _setMcpServer,
} from '../eventServer.js';
import { projectOf } from '../knowledgeStore.js';
import { McpServer } from '../mcpServer.js';

const AGENT = 'agent-a';

/** An entry for the agents of `project`, or for every agent. */
function writeEntry(key: string, value: string, authorId = 'agent-b', options: { project?: string; validUntil?: number; source?: 'auto' } = {}): void {
  sharedKnowledge.write(key, value, 'workspace', 'peer', authorId, undefined, options.validUntil, undefined, options.source, options.project ?? 'all');
}

function clearKnowledge(): void {
  const { workspace } = sharedKnowledge.getAllEntries();
  for (const e of workspace) sharedKnowledge.delete(e.key, 'workspace', 'user', undefined, projectOf(e));
}

beforeEach(() => {
  clearKnowledge();
  _resetKnowledgeSent();
});

describe('buildInboxNotice — knowledge push', () => {
  it('stays empty when there is neither mail nor knowledge', async () => {
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('delivers an entry the agent has not seen yet', async () => {
    writeEntry('auth-flow', 'Tokens are JWTs signed in mcpOAuth.ts');
    const notice = await buildInboxNotice(AGENT);
    expect(notice).toContain('Shared knowledge');
    expect(notice).toContain('- auth-flow: Tokens are JWTs signed in mcpOAuth.ts');
  });

  it('does not repeat an entry on the next turn', async () => {
    writeEntry('auth-flow', 'v1');
    expect(await buildInboxNotice(AGENT)).toContain('auth-flow');
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('re-sends an entry after it is updated', async () => {
    const now = Date.now();
    writeEntry('auth-flow', 'v1');
    await buildInboxNotice(AGENT, now);
    const entry = sharedKnowledge.getAllEntries().workspace.find((e) => e.key === 'auth-flow')!;
    // Force a distinct updatedAt even within the same millisecond.
    writeEntry('auth-flow', 'v2');
    const updated = sharedKnowledge.getAllEntries().workspace.find((e) => e.key === 'auth-flow')!;
    if (updated.updatedAt === entry.updatedAt) updated.updatedAt += 1;
    expect(await buildInboxNotice(AGENT, now)).toContain('- auth-flow: v2');
  });

  it('tracks what was sent per agent', async () => {
    writeEntry('auth-flow', 'v1');
    expect(await buildInboxNotice(AGENT)).toContain('auth-flow');
    expect(await buildInboxNotice('agent-c')).toContain('auth-flow');
  });

  it("skips entries the agent wrote itself", async () => {
    writeEntry('mine', 'my own note', AGENT);
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('skips auto-seeded instruction files', async () => {
    writeEntry('CLAUDE.md', 'instructions', 'auto', { source: 'auto' });
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('skips expired entries', async () => {
    const now = Date.now();
    writeEntry('old', 'stale fact', 'agent-b', { validUntil: now - 1000 });
    expect(await buildInboxNotice(AGENT, now)).toBe('');
  });

  it('caps the injected text and points at eh_read_shared for the rest', async () => {
    for (let i = 0; i < 40; i++) {
      writeEntry(`fact-${i}`, 'x'.repeat(120));
    }
    const notice = await buildInboxNotice(AGENT);
    const knowledgePart = notice.slice(notice.indexOf('[Event Horizon] Shared knowledge'));
    const body = knowledgePart.split('\n(')[0];
    expect(body.length).toBeLessThanOrEqual(KNOWLEDGE_NOTICE_MAX_CHARS);
    expect(notice).toMatch(/more not shown — call eh_read_shared/);
  });

  it('truncates a single oversized entry instead of dropping it', async () => {
    writeEntry('huge', 'y'.repeat(5000));
    const notice = await buildInboxNotice(AGENT);
    expect(notice).toContain('- huge: ');
    expect(notice.length).toBeLessThanOrEqual(KNOWLEDGE_NOTICE_MAX_CHARS + 10);
  });

  it('keeps the peer-mail notice and appends knowledge after it', async () => {
    messageQueue.send('agent-b', 'Peer B', AGENT, 'hello');
    writeEntry('auth-flow', 'v1');
    const notice = await buildInboxNotice(AGENT);
    expect(notice.indexOf('unread message')).toBeGreaterThanOrEqual(0);
    expect(notice.indexOf('unread message')).toBeLessThan(notice.indexOf('Shared knowledge'));
  });
});

describe('buildInboxNotice — plan knowledge of several projects', () => {
  const PLAN = '# Plan\n- [ ] 1.1 Task\n';
  let roots: string[];
  let agents: AgentStateManager;

  const addAgent = (id: string, cwd: string): void => agents.apply({
    id: `spawn-${id}`, agentId: id, agentName: id, agentType: 'claude-code',
    type: 'agent.spawn', timestamp: Date.now(), payload: { cwd },
  });

  beforeEach(() => {
    agents = new AgentStateManager();
    _setMcpServer(new McpServer({
      lockManager, agentStateManager: agents, fileActivityTracker, planBoardManager,
      messageQueue, roleManager, agentProfiler, sharedKnowledge,
    }));
    roots = ['a', 'b'].map((name) => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `eh-inbox-${name}-`)));
      const board = planBoardManager.loadPlan(PLAN, path.join(root, 'PLAN.md'), undefined, root);
      sharedKnowledge.write('finding', `found in ${name}`, 'plan', 'peer', 'peer', board.id);
      return root;
    });
  });

  afterEach(() => {
    _setMcpServer(null);
    for (const plan of planBoardManager.getAllPlans()) {
      sharedKnowledge.clearPlan(plan.id);
      planBoardManager.deletePlan(plan.id);
    }
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it('sends each agent the findings of its own project', async () => {
    addAgent('in-a', roots[0]);
    addAgent('in-b', roots[1]);
    const a = await buildInboxNotice('in-a');
    expect(a).toContain('found in a');
    expect(a).not.toContain('found in b');
    expect(await buildInboxNotice('in-b')).toContain('found in b');
  });

  it('sends workspace entries only to the agents of their project', async () => {
    addAgent('in-a', roots[0]);
    addAgent('in-b', roots[1]);
    writeEntry('stack', 'stack of a', 'agent-c', { project: roots[0] });
    writeEntry('stack', 'stack of b', 'agent-c', { project: roots[1] });
    writeEntry('waiting', 'not assigned', 'agent-c', { project: 'unassigned' });
    for (const [agent, own, other] of [['in-a', 'stack of a', 'stack of b'], ['in-b', 'stack of b', 'stack of a']]) {
      const notice = await buildInboxNotice(agent);
      expect(notice).toContain(own);
      expect(notice).not.toContain(other);
      expect(notice).not.toContain('not assigned');
      expect(await buildInboxNotice(agent)).toBe('');
    }

    expect(sharedKnowledge.assignEntry('waiting', roots[0])).toBe('assigned');
    expect(await buildInboxNotice('in-a')).toContain('not assigned');
    expect(await buildInboxNotice('in-b')).toBe('');
  });

  it('sends no plan notes of another project to an agent without a folder', async () => {
    const [a, b] = roots.map((root) => planBoardManager.getAllPlans().find((p) => p.projectRoot === root)!);
    sharedKnowledge.clearPlan(a.id);
    planBoardManager.deletePlan(a.id);
    // The plan of B is now the only one, and so the default for claiming a task.
    expect(await buildInboxNotice('unknown')).toBe('');
    planBoardManager.claimTask('1.1', 'unknown', 'unknown', b.id);
    expect(await buildInboxNotice('unknown')).toContain('found in b');
  });

  it('prefers the plan in which the agent holds a task', async () => {
    addAgent('helper', roots[0]);
    const b = planBoardManager.getAllPlans().find((p) => p.projectRoot === roots[1])!;
    planBoardManager.claimTask('1.1', 'helper', 'helper', b.id);
    expect(await buildInboxNotice('helper')).toContain('found in b');
  });

  it('sends only workspace knowledge to an agent without a project', async () => {
    writeEntry('general', 'for everyone');
    addAgent('at-home', os.homedir());
    const notice = await buildInboxNotice('at-home');
    expect(notice).toContain('for everyone');
    expect(notice).not.toContain('found in');
  });
});
