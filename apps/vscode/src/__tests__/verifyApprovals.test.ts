/** Asking before a verify command runs: with real commands that leave a file, and two windows in one process. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStateManager } from '@event-horizon/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentProfiler } from '../agentProfiler.js';
import { LockManager } from '../lockManager.js';
import { FileActivityTracker, McpServer } from '../mcpServer.js';
import { MessageQueue } from '../messageQueue.js';
import { PlanBoardManager, type PlanBoard } from '../planBoard.js';
import { RoleManager } from '../roleManager.js';
import { StateHolder } from '../session/slices.js';
import { WindowRegistry } from '../session/windowRegistry.js';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';
import {
  NO_VERIFY_APPROVALS, takeBackApproval, VerifyApprovals, type VerifyAnswer, type VerifyQuestion, type VerifyState,
} from '../verifyApprovals.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A question that a window shows, with what its buttons do. */
interface Shown extends VerifyQuestion {
  windowId: string;
  answer(answer: VerifyAnswer | null): void;
}

let dir: string;
let project: string;
let windows: WindowRegistry;
let plans: PlanBoardManager;
let plan: PlanBoard;
let mustAsk: boolean;
let waitMs: number;
/** The window that holds the port; null between two hosts. */
let host: string | null;
let shown: Shown[];
let server: McpServer;
const parts = new Map<string, Window>();

interface Window {
  state: StateHolder<VerifyState>;
  approvals: VerifyApprovals;
  handlers: Map<string, (params: unknown, windowId: string) => unknown>;
  inWindow: Map<string, (params: unknown) => unknown>;
  open: boolean;
}

function addWindow(windowId: string, folders: string[]): Window {
  const handlers: Window['handlers'] = new Map();
  const inWindow: Window['inWindow'] = new Map();
  const state = new StateHolder<VerifyState>(NO_VERIFY_APPROVALS);
  const approvals = new VerifyApprovals({
    windowId, state, windows,
    isHost: () => host === windowId,
    mustAsk: () => mustAsk,
    ask: (question) => new Promise((resolve) => { shown.push({ ...question, windowId, answer: resolve }); }),
    get waitMs() { return waitMs; },
    retryMs: 5,
    requests: {
      handle: (method, run) => { handlers.set(method, run); },
      handleInWindow: (method, run) => { inWindow.set(method, run); },
      requestWindow: async (target, method, params) => {
        const window = parts.get(target);
        if (!window?.open) throw new Error('The window is not connected');
        return window.inWindow.get(method)!(JSON.parse(JSON.stringify(params)));
      },
      request: async (method, params) => {
        if (!host) throw new Error('not connected');
        return parts.get(host)!.handlers.get(method)!(JSON.parse(JSON.stringify(params)), windowId);
      },
    },
  });
  const window = { state, approvals, handlers, inWindow, open: true };
  parts.set(windowId, window);
  windows.set({ windowId, editorName: 'Editor', extensionVersion: '3.5.0', folders });
  return window;
}

const marker = (name = 'ran'): string => path.join(project, name);
const ran = (name?: string): boolean => fs.existsSync(marker(name));
const touch = (name = 'ran'): string => `node -e "require('fs').writeFileSync('${name}', '')"`;

async function verify(taskId = '1.1'): Promise<Json> {
  const res = await server.handleRequest({
    jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'eh_verify_task', arguments: { agent_id: 'agent', task_id: taskId, plan_id: plan.id, cwd: project } },
  });
  return JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as Json;
}

/** The question number `n`, once it is shown. */
async function question(n = 1): Promise<Shown> {
  await vi.waitFor(() => expect(shown.length).toBeGreaterThanOrEqual(n), { timeout: 5000 });
  return shown[n - 1];
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-verify-')));
  project = path.join(dir, 'shop');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  windows = new WindowRegistry();
  parts.clear();
  shown = [];
  mustAsk = true;
  waitMs = 30_000;
  host = 'host';
  addWindow('host', [path.join(dir, 'other')]);
  addWindow('shop', [project]);
  plans = new PlanBoardManager();
  plan = plans.loadPlan('# Plan\n- [x] 1.1 One\n- [x] 1.2 Two\n', 'inline', undefined, project);
  plan.tasks[0].verifyCommand = touch();
  plan.tasks[1].verifyCommand = touch();
  server = new McpServer({
    lockManager: new LockManager(), agentStateManager: new AgentStateManager(), fileActivityTracker: new FileActivityTracker(),
    planBoardManager: plans, messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(),
    sharedKnowledge: new SharedKnowledgeStore(), folders: () => windows.allFolders(), sameWorkspace: (a, b) => windows.sameWorkspace(a, b),
    permitVerify: (q) => parts.get(host!)!.approvals.permit(q),
  });
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a verify command', () => {
  it('does not run when the user refuses, and the task keeps its state', async () => {
    const call = verify();
    (await question()).answer('refuse');
    const result = await call;
    expect(result.verified).toBe(false);
    expect(result.error).toContain('refused');
    expect(ran()).toBe(false);
    expect(plans.getPlan(plan.id)!.tasks[0].verificationStatus ?? null).not.toBe('failed');
  });

  it('runs one time after "run once"', async () => {
    const call = verify();
    (await question()).answer('once');
    expect(await call).toMatchObject({ verified: true, verificationStatus: 'passed' });
    expect(ran()).toBe(true);

    fs.rmSync(marker());
    const again = verify();
    (await question(2)).answer('refuse');
    await again;
    expect(ran()).toBe(false);
  });

  it('runs without a question after "always", also for another task, but not with another text', async () => {
    const call = verify();
    (await question()).answer('always');
    await call;
    expect((await verify('1.2')).verified).toBe(true);
    expect(shown).toHaveLength(1);

    plan.tasks[0].verifyCommand = touch('changed');
    const changed = verify();
    expect((await question(2)).command).toBe(touch('changed'));
    shown[1].answer('refuse');
    await changed;
    expect(ran('changed')).toBe(false);
  });

  it('allowed in one project asks in another one', async () => {
    parts.get('host')!.state.set({ always: [{ project: path.join(dir, 'other'), command: touch() }], next: [] });
    const call = verify();
    (await question()).answer('refuse');
    await call;
    expect(ran()).toBe(false);
  });

  it('asks again when the permission is taken back', async () => {
    const call = verify();
    (await question()).answer('always');
    await call;
    takeBackApproval(parts.get('host')!.state, { project, command: touch() });
    const again = verify();
    (await question(2)).answer('refuse');
    expect((await again).error).toContain('refused');
  });

  it('runs without a question when the user has turned the questions off', async () => {
    mustAsk = false;
    expect((await verify()).verified).toBe(true);
    expect(shown).toEqual([]);
  });

  it('that changes while the question is open does not run', async () => {
    const call = verify();
    const open = await question();
    plan.tasks[0].verifyCommand = touch('changed');
    open.answer('once');
    expect((await call).error).toContain('changed');
    expect([ran(), ran('changed')]).toEqual([false, false]);
  });

  it('is refused without a question when nobody could read it', async () => {
    plan.tasks[0].verifyCommand = `echo ${'x'.repeat(20_000)}`;
    expect((await verify()).error).toContain('script file');
    expect(shown).toEqual([]);
  });
});

describe('without an answer', () => {
  it.each([['once', true], ['refuse', false]] as const)('the call ends with an error, and a later "%s" counts for the next call only', async (answer, runs) => {
    waitMs = 50;
    const result = await verify();
    expect(result).toMatchObject({ verified: false });
    expect(result.error).toContain('not yet allowed');
    expect(result.error).toContain('eh_verify_task');
    expect(ran()).toBe(false);

    (await question()).answer(answer);
    const { state } = parts.get('host')!;
    await vi.waitFor(() => expect(state.get().next).toHaveLength(1));
    expect((await verify()).verified).toBe(runs);
    expect(ran()).toBe(runs);
    expect(state.get().next).toEqual([]);

    expect((await verify()).error).toContain('not yet allowed');
    expect(shown).toHaveLength(2);
  });

  it('another call does not show the question a second time', async () => {
    waitMs = 50;
    await verify();
    waitMs = 30_000;
    const again = verify();
    (await question()).answer('once');
    expect((await again).verified).toBe(true);
    expect(shown).toHaveLength(1);
  });

  it('a closed question ends the call at once', async () => {
    const call = verify();
    (await question()).answer(null);
    expect((await call).error).toContain('closed');
    expect(ran()).toBe(false);
  });

  it('a late answer does not count for ever', async () => {
    parts.get('host')!.state.set({ always: [], next: [{ project, command: touch(), answer: 'once', at: Date.now() - 25 * 60 * 60 * 1000 }] });
    const call = verify();
    (await question()).answer('refuse');
    await call;
    expect(ran()).toBe(false);
  });
});

describe('calls at the same time', () => {
  it('share one question, and "run once" lets only one of them run', async () => {
    plan.tasks[1].verifyCommand = plan.tasks[0].verifyCommand = `node -e "require('fs').appendFileSync('ran', 'x')"`;
    const calls = [verify('1.1'), verify('1.2')];
    (await question()).answer('once');
    (await question(2)).answer('refuse');
    const results = await Promise.all(calls);
    expect(results.filter((r) => r.verified)).toHaveLength(1);
    expect(fs.readFileSync(marker(), 'utf8')).toBe('x');
    expect(shown).toHaveLength(2);
  });

  it('are all refused with one answer', async () => {
    const calls = [verify('1.1'), verify('1.2')];
    (await question()).answer('refuse');
    for (const result of await Promise.all(calls)) expect(result.error).toContain('refused');
    expect(shown).toHaveLength(1);
  });
});

describe('the question appears', () => {
  it('in the window that has the project open', async () => {
    const call = verify();
    const open = await question();
    expect(open).toMatchObject({ windowId: 'shop', project, taskId: '1.1' });
    open.answer('refuse');
    await call;
  });

  it.each([
    ['no window has the project open', () => windows.remove('shop')],
    ['its window does not answer', () => { parts.get('shop')!.open = false; }],
  ])('in the host window if %s', async (_name, change) => {
    change();
    const call = verify();
    const open = await question();
    expect(open.windowId).toBe('host');
    open.answer('refuse');
    await call;
  });
});

describe('after a change of the host', () => {
  function takeOver(windowId: string): void {
    parts.get(windowId)!.state.restore(JSON.parse(JSON.stringify(parts.get('host')!.state.serialize())));
    parts.get('host')!.open = false;
    host = windowId;
  }

  it('a permission still counts', async () => {
    const call = verify();
    (await question()).answer('always');
    await call;
    takeOver('shop');
    expect((await verify()).verified).toBe(true);
    expect(shown).toHaveLength(1);
  });

  it('an answer that found no host reaches the next one', async () => {
    waitMs = 50;
    await verify();
    host = null;
    (await question()).answer('once');
    takeOver('shop');
    await vi.waitFor(() => expect(parts.get('shop')!.state.get().next).toHaveLength(1));
    expect((await verify()).verified).toBe(true);
    expect(shown).toHaveLength(1);
  });
});
