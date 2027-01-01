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
import { McpServer } from '../mcpServer.js';

const AGENT = 'agent-a';

function clearKnowledge(): void {
  const { workspace } = sharedKnowledge.getAllEntries();
  for (const e of workspace) sharedKnowledge.delete(e.key, 'workspace', 'user');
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
    sharedKnowledge.write('auth-flow', 'Tokens are JWTs signed in mcpOAuth.ts', 'workspace', 'peer', 'agent-b');
    const notice = await buildInboxNotice(AGENT);
    expect(notice).toContain('Shared knowledge');
    expect(notice).toContain('- auth-flow: Tokens are JWTs signed in mcpOAuth.ts');
  });

  it('does not repeat an entry on the next turn', async () => {
    sharedKnowledge.write('auth-flow', 'v1', 'workspace', 'peer', 'agent-b');
    expect(await buildInboxNotice(AGENT)).toContain('auth-flow');
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('re-sends an entry after it is updated', async () => {
    const now = Date.now();
    sharedKnowledge.write('auth-flow', 'v1', 'workspace', 'peer', 'agent-b');
    await buildInboxNotice(AGENT, now);
    const entry = sharedKnowledge.getAllEntries().workspace.find((e) => e.key === 'auth-flow')!;
    // Force a distinct updatedAt even within the same millisecond.
    sharedKnowledge.write('auth-flow', 'v2', 'workspace', 'peer', 'agent-b');
    const updated = sharedKnowledge.getAllEntries().workspace.find((e) => e.key === 'auth-flow')!;
    if (updated.updatedAt === entry.updatedAt) updated.updatedAt += 1;
    expect(await buildInboxNotice(AGENT, now)).toContain('- auth-flow: v2');
  });

  it('tracks what was sent per agent', async () => {
    sharedKnowledge.write('auth-flow', 'v1', 'workspace', 'peer', 'agent-b');
    expect(await buildInboxNotice(AGENT)).toContain('auth-flow');
    expect(await buildInboxNotice('agent-c')).toContain('auth-flow');
  });

  it("skips entries the agent wrote itself", async () => {
    sharedKnowledge.write('mine', 'my own note', 'workspace', 'me', AGENT);
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('skips auto-seeded instruction files', async () => {
    sharedKnowledge.write('CLAUDE.md', 'instructions', 'workspace', 'scanner', 'auto', undefined, undefined, undefined, 'auto');
    expect(await buildInboxNotice(AGENT)).toBe('');
  });

  it('skips expired entries', async () => {
    const now = Date.now();
    sharedKnowledge.write('old', 'stale fact', 'workspace', 'peer', 'agent-b', undefined, now - 1000);
    expect(await buildInboxNotice(AGENT, now)).toBe('');
  });

  it('caps the injected text and points at eh_read_shared for the rest', async () => {
    for (let i = 0; i < 40; i++) {
      sharedKnowledge.write(`fact-${i}`, 'x'.repeat(120), 'workspace', 'peer', 'agent-b');
    }
    const notice = await buildInboxNotice(AGENT);
    const knowledgePart = notice.slice(notice.indexOf('[Event Horizon] Shared knowledge'));
    const body = knowledgePart.split('\n(')[0];
    expect(body.length).toBeLessThanOrEqual(KNOWLEDGE_NOTICE_MAX_CHARS);
    expect(notice).toMatch(/more not shown — call eh_read_shared/);
  });

  it('truncates a single oversized entry instead of dropping it', async () => {
    sharedKnowledge.write('huge', 'y'.repeat(5000), 'workspace', 'peer', 'agent-b');
    const notice = await buildInboxNotice(AGENT);
    expect(notice).toContain('- huge: ');
    expect(notice.length).toBeLessThanOrEqual(KNOWLEDGE_NOTICE_MAX_CHARS + 10);
  });

  it('keeps the peer-mail notice and appends knowledge after it', async () => {
    messageQueue.send('agent-b', 'Peer B', AGENT, 'hello');
    sharedKnowledge.write('auth-flow', 'v1', 'workspace', 'peer', 'agent-b');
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

  it('prefers the plan in which the agent holds a task', async () => {
    addAgent('helper', roots[0]);
    const b = planBoardManager.getAllPlans().find((p) => p.projectRoot === roots[1])!;
    planBoardManager.claimTask('1.1', 'helper', 'helper', b.id);
    expect(await buildInboxNotice('helper')).toContain('found in b');
  });

  it('sends only workspace knowledge to an agent without a project', async () => {
    sharedKnowledge.write('general', 'for everyone', 'workspace', 'peer', 'peer');
    addAgent('at-home', os.homedir());
    const notice = await buildInboxNotice('at-home');
    expect(notice).toContain('for everyone');
    expect(notice).not.toContain('found in');
  });
});
