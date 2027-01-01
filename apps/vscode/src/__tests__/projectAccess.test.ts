import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStateManager } from '@event-horizon/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentProfiler } from '../agentProfiler.js';
import { BudgetManager } from '../budgetManager.js';
import { LockManager } from '../lockManager.js';
import { FileActivityTracker, McpServer, MCP_TOOLS } from '../mcpServer.js';
import { MessageQueue } from '../messageQueue.js';
import { PlanBoardManager, type PlanBoard } from '../planBoard.js';
import { checkAccess, readOnlyError, TOOL_ACCESS } from '../projectAccess.js';
import { RoleManager } from '../roleManager.js';
import { WindowRegistry } from '../session/windowRegistry.js';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';
import { SpawnRegistry } from '../spawnRegistry.js';
import type { WorktreeManager } from '../worktreeManager.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const PLAN = '# Plan\n- [ ] 1.1 Open\n- [x] 1.2 Done\n- [ ] 1.3 Lent\n- [ ] 1.4 Broken\n';

let parent: string;
/** The projects of the two windows, next to each other in one folder. */
let own: string;
let other: string;
let windows: WindowRegistry;
let agents: AgentStateManager;
let plans: PlanBoardManager;
let knowledge: SharedKnowledgeStore;
let budgets: BudgetManager;
let locks: LockManager;
let workers: SpawnRegistry;
let roles: RoleManager;
let messages: MessageQueue;
let worktrees: { create: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn>; getForTask: ReturnType<typeof vi.fn> };
let purge: ReturnType<typeof vi.fn>;
let server: McpServer;

function makeProject(name: string): string {
  const root = path.join(parent, name);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'docs', `${name}.md`), PLAN);
  return root;
}

const openWindows = (...folders: string[][]): void => folders.forEach((f, i) =>
  windows.set({ windowId: `w${i}`, editorName: 'Editor', extensionVersion: '3.5.0', folders: f }));

function addAgent(id: string, cwd?: string): void {
  agents.apply({
    id: `spawn-${id}`, agentId: id, agentName: id, agentType: 'claude-code',
    type: 'agent.spawn', timestamp: Date.now(), payload: cwd ? { cwd } : {},
  });
}

const planFile = (root: string): string => path.join(root, 'docs', `${path.basename(root)}.md`);

function addPlan(root: string, orchestrator?: string): PlanBoard {
  const board = plans.loadPlan(PLAN, planFile(root), orchestrator, root);
  plans.updateTask('1.4', orchestrator ?? 'someone', 'failed', undefined, undefined, board.id);
  budgets.setLimit(board.id, 10);
  knowledge.write('fact', 'known', 'plan', 'agent', 'agent', board.id);
  return board;
}

const addWorker = (id: string, more: Json): void =>
  workers.trackAgent(id, { type: 'claude-code', terminalName: id, role: '', taskId: '', spawnedAt: Date.now(), ...more } as never);

async function t(name: string, args: Json): Promise<Json> {
  const res = await server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
  if (res.error) return { error: res.error.message };
  return JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as Json;
}

beforeEach(() => {
  parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-access-')));
  own = makeProject('meta-reflexos');
  other = makeProject('meta-reflexos-rpi');
  windows = new WindowRegistry();
  agents = new AgentStateManager();
  plans = new PlanBoardManager();
  knowledge = new SharedKnowledgeStore();
  budgets = new BudgetManager();
  locks = new LockManager();
  locks.setEnabled(true);
  roles = new RoleManager();
  messages = new MessageQueue();
  workers = new SpawnRegistry();
  vi.spyOn(workers, 'spawn').mockResolvedValue({ agentId: 'new', type: 'claude-code', status: 'spawned', message: '' });
  vi.spyOn(workers, 'stop').mockResolvedValue({ stopped: true, message: '' });
  worktrees = {
    create: vi.fn(async () => ({ path: '', branch: '', reused: false })),
    remove: vi.fn(async () => {}),
    getForTask: vi.fn(() => undefined),
  };
  purge = vi.fn((among: string[]) => among);
  server = new McpServer({
    lockManager: locks, agentStateManager: agents, fileActivityTracker: new FileActivityTracker(),
    planBoardManager: plans, messageQueue: messages, roleManager: roles, agentProfiler: new AgentProfiler(),
    sharedKnowledge: knowledge, budgetManager: budgets, spawnRegistry: workers,
    worktreeManager: worktrees as unknown as WorktreeManager,
    purgeStaleAgents: purge as never,
    showBudgetRequest: async () => true,
    syncSkills: async () => ({ synced: true }),
    folders: () => windows.allFolders(),
    sameWorkspace: (a, b) => windows.sameWorkspace(a, b),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(parent, { recursive: true, force: true });
});

describe('checkAccess', () => {
  const none = { agentRoot: null, targetRoot: null, sameWorkspace: false, assigned: false };
  it.each([
    ['the same project', { ...none, agentRoot: path.resolve('/a'), targetRoot: path.resolve('/a') }, 'change'],
    ['the same workspace', { ...none, agentRoot: path.resolve('/a'), targetRoot: path.resolve('/b'), sameWorkspace: true }, 'change'],
    ['an assigned agent', { ...none, agentRoot: path.resolve('/a'), targetRoot: path.resolve('/b'), assigned: true }, 'change'],
    ['another workspace', { ...none, agentRoot: path.resolve('/a'), targetRoot: path.resolve('/b') }, 'read'],
    ['an unknown agent', { ...none, targetRoot: path.resolve('/b') }, 'read'],
    ['a target without a project', { ...none, agentRoot: path.resolve('/a') }, 'read'],
    ['nothing known', none, 'read'],
  ] as const)('%s', (_name, input, expected) => expect(checkAccess(input)).toBe(expected));
});

describe('every MCP tool', () => {
  /** Arguments with which a call concerns the project `other` and its plan. */
  const ARGS: Record<string, (planId: string) => Json> = {
    eh_check_lock: () => ({ file_path: planFile(other) }),
    eh_acquire_lock: () => ({ file_path: path.join(other, 'a.ts') }),
    eh_release_lock: () => ({ file_path: path.join(other, 'a.ts') }),
    eh_list_agents: () => ({}),
    eh_file_activity: () => ({}),
    eh_wait_for_unlock: () => ({ file_path: path.join(other, 'a.ts') }),
    eh_load_plan: () => ({ file_path: planFile(other) }),
    eh_get_plan: (plan_id) => ({ plan_id }),
    eh_get_task: (plan_id) => ({ plan_id, task_id: '1.1' }),
    eh_cancel_task: (plan_id) => ({ plan_id, task_id: '1.1', reason: 'x' }),
    eh_list_plans: () => ({}),
    eh_claim_task: (plan_id) => ({ plan_id, task_id: '1.1' }),
    eh_update_task: (plan_id) => ({ plan_id, task_id: '1.1', status: 'done' }),
    eh_archive_plan: (plan_id) => ({ plan_id }),
    eh_delete_plan: (plan_id) => ({ plan_id }),
    eh_send_message: () => ({ to_agent_id: 'orchestrator', message: 'hi' }),
    eh_claim_handle: () => ({ handle: 'me' }),
    eh_get_messages: () => ({}),
    eh_list_roles: () => ({}),
    eh_assign_role: () => ({ role_id: 'tester', agent_type: 'opencode' }),
    eh_get_agent_profile: () => ({ agent_type: 'claude-code' }),
    eh_recommend_agent: () => ({ role_id: 'tester' }),
    eh_verify_task: (plan_id) => ({ plan_id, task_id: '1.2' }),
    eh_retry_task: (plan_id) => ({ plan_id, task_id: '1.4' }),
    eh_recommend_task: (plan_id) => ({ plan_id, agent_type: 'claude-code' }),
    eh_write_shared: (plan_id) => ({ plan_id, key: 'note', value: 'v', scope: 'plan' }),
    eh_read_shared: (plan_id) => ({ plan_id }),
    eh_get_shared_summary: (plan_id) => ({ plan_id }),
    eh_delete_shared: (plan_id) => ({ plan_id, key: 'fact', scope: 'plan' }),
    eh_claim_orchestrator: (plan_id) => ({ plan_id }),
    eh_spawn_agent: (plan_id) => ({ plan_id, prompt: 'go' }),
    eh_stop_agent: () => ({ target_agent_id: 'worker-of-other' }),
    eh_stop_all_workers: () => ({}),
    eh_purge_stale_agents: () => ({}),
    eh_reassign_task: (plan_id) => ({ plan_id, task_id: '1.1', new_agent_id: 'x' }),
    eh_get_team_status: (plan_id) => ({ plan_id }),
    eh_auto_assign: (plan_id) => ({ plan_id }),
    eh_get_session: () => ({ task_id: '1.1' }),
    eh_sync_skills: () => ({ target_agent_type: 'claude-code' }),
    eh_heartbeat: () => ({}),
    eh_create_worktree: () => ({ target_agent_id: 'x', task_id: '1.1', cwd: other }),
    eh_remove_worktree: () => ({ target_agent_id: 'x', task_id: '1.1', cwd: other }),
    eh_get_budget: (plan_id) => ({ plan_id }),
    eh_request_budget_increase: (plan_id) => ({ plan_id, requested_amount_usd: 50 }),
    eh_get_traces: () => ({}),
    eh_get_cost_insights: () => ({}),
    eh_search_events: () => ({ query: 'x' }),
    eh_extract_concepts: () => ({ cwd: other, source_file: 'x.md', nodes: [] }),
    eh_build_graph: () => ({ cwd: other }),
    eh_scan_status: () => ({ scan_id: 'x' }),
    eh_query_graph: () => ({ cwd: other, op: 'search', query: 'x' }),
    eh_curate_context: () => ({ cwd: other, task_description: 'x' }),
    eh_get_cached_read: () => ({ path: planFile(other) }),
    eh_rescan_files: () => ({ cwd: other, paths: [] }),
  };
  /** These leave out what belongs to another workspace instead of refusing the call. */
  const CHOOSES = ['eh_stop_all_workers', 'eh_purge_stale_agents'];
  const names = MCP_TOOLS.map((tool) => tool.name);

  it('has an access rule and a case here', () => {
    expect(Object.keys(TOOL_ACCESS).sort()).toEqual([...names].sort());
    expect(Object.keys(ARGS).sort()).toEqual([...names].sort());
  });

  it('accepts cwd where an unknown agent needs it for a change', () => {
    const without = MCP_TOOLS.filter((tool) => TOOL_ACCESS[tool.name] === 'change' && !(tool.inputSchema.properties as Json).cwd);
    expect(without.map((tool) => tool.name)).toEqual([]);
  });

  function seed(scenario: string): PlanBoard {
    if (scenario === 'same workspace') openWindows([own, other]);
    else openWindows([own], [other]);
    addAgent('caller', scenario === 'same project' ? other : own);
    addAgent('orchestrator', other);
    const board = addPlan(other, 'orchestrator');
    addWorker('worker-of-other', { cwd: other, planId: board.id, spawnedBy: 'orchestrator' });
    if (scenario === 'assigned worker') plans.claimTask('1.3', 'caller', 'caller', board.id);
    return board;
  }
  const state = (id: string): string => JSON.stringify([plans.getPlan(id), knowledge.serializePlan(id), budgets.getLimit(id)]);

  for (const scenario of ['same project', 'same workspace', 'another workspace', 'assigned worker']) {
    it.each(names)(`%s: ${scenario}`, async (name) => {
      const board = seed(scenario);
      const before = state(board.id);
      const result = await t(name, { agent_id: 'caller', ...ARGS[name]!(board.id) });

      const isForeign = scenario === 'another workspace';
      const isRefused = isForeign && TOOL_ACCESS[name] === 'change' && !CHOOSES.includes(name);
      expect(result.access).toBe(isRefused ? 'read' : undefined);
      if (isRefused) {
        expect(result.error).toContain(other);
        expect(result.error).toContain('eh_send_message');
        expect(result.error).not.toContain('\u2014');
      }
      if (isForeign) {
        expect(state(board.id)).toBe(before);
        for (const act of [workers.spawn, workers.stop, worktrees.create, worktrees.remove]) expect(act).not.toHaveBeenCalled();
        for (const [among] of purge.mock.calls) expect(among).toEqual(['caller']);
      }
    });
  }
});

describe('agents of two windows', () => {
  let board: PlanBoard;
  beforeEach(() => {
    openWindows([own], [other]);
    addAgent('agent-own', own);
    addAgent('agent-other', other);
    board = addPlan(other, 'agent-other');
  });

  it('read and message each other, but change nothing there', async () => {
    const call = { agent_id: 'agent-own', plan_id: board.id };
    expect(await t('eh_get_plan', call)).toMatchObject({ loaded: true, plan_id: board.id });
    expect((await t('eh_read_shared', call)).entries).toMatchObject([{ key: 'fact' }]);
    expect((await t('eh_send_message', { ...call, to_agent_id: 'agent-other', message: 'hi' })).sent).toBe(true);
    expect((await t('eh_get_messages', { agent_id: 'agent-other' })).messages).toMatchObject([{ message: 'hi' }]);
    for (const [name, args] of [
      ['eh_claim_task', { task_id: '1.1' }], ['eh_update_task', { task_id: '1.1', status: 'done' }], ['eh_archive_plan', {}], ['eh_delete_plan', {}],
    ] as const) {
      const { error } = await t(name, { ...call, ...args });
      expect(error).toContain(`${other},`);
      expect(error).toContain('The orchestrator is agent-other');
      // It is known, so cwd would not help.
      expect(error).not.toContain('cwd');
    }
    expect(plans.getPlan(board.id)).toMatchObject({ status: 'active', tasks: [{ status: 'pending' }, {}, {}, {}] });
  });

  it('cannot claim another folder than their own with cwd', async () => {
    expect((await t('eh_claim_task', { agent_id: 'agent-own', plan_id: board.id, task_id: '1.1', cwd: other })).access).toBe('read');
  });

  it('share a plan again once both folders are open in one window', async () => {
    const claim = { agent_id: 'agent-own', plan_id: board.id, task_id: '1.1' };
    expect((await t('eh_claim_task', claim)).access).toBe('read');
    openWindows([own, other]);
    expect((await t('eh_claim_task', claim)).claimed).toBe(true);
  });

  it('count a git worktree as its main project', async () => {
    const worktree = path.join(parent, 'tree');
    const gitDir = path.join(other, '.git', 'worktrees', 'tree');
    fs.mkdirSync(worktree);
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    addAgent('in-worktree', worktree);
    expect((await t('eh_claim_task', { agent_id: 'in-worktree', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
  });

  it('do not load the plan of the other project, also by a relative path that only exists there', async () => {
    const file = path.join(other, 'docs', 'NEW.md');
    fs.writeFileSync(file, PLAN);
    for (const file_path of [file, 'docs/NEW.md']) {
      expect((await t('eh_load_plan', { agent_id: 'agent-own', file_path })).access).toBe('read');
    }
    expect(plans.getAllPlans()).toHaveLength(1);
    expect((await t('eh_load_plan', { agent_id: 'agent-other', file_path: file })).loaded).toBe(true);
  });

  it('get a task of the other project only when its orchestrator names them', async () => {
    const orchestrator = { agent_id: 'agent-other', plan_id: board.id };
    for (const strategy of ['round-robin', 'least-busy', 'capability-match', 'dependency-first']) {
      const { assigned } = await t('eh_auto_assign', { ...orchestrator, strategy });
      expect(assigned.every((a: Json) => a.assignedTo === 'agent-other')).toBe(true);
    }
    expect(board.tasks.some((task) => task.assignee === 'agent-own')).toBe(false);

    expect((await t('eh_reassign_task', { ...orchestrator, task_id: '1.1', new_agent_id: 'agent-own' })).reassigned).toBe(true);
    expect((await t('eh_update_task', { agent_id: 'agent-own', plan_id: board.id, task_id: '1.1', status: 'done' })).updated).toEqual(['1.1']);
  });

  it('are told when automatic assignment finds nobody', async () => {
    agents.apply({ id: 'end', agentId: 'agent-other', agentName: '', agentType: 'claude-code', type: 'agent.terminate', timestamp: Date.now(), payload: {} });
    addAgent('agent-own', own);
    expect(agents.getAllAgents().map((a) => a.id)).toEqual(['agent-own']);
    const { assigned, error } = await t('eh_auto_assign', { agent_id: 'agent-other', plan_id: board.id, cwd: other });
    expect(assigned).toEqual([]);
    expect(error).toContain('eh_reassign_task');
  });

  it('start workers only in their workspace', async () => {
    const mine = addPlan(own, 'agent-own');
    const spawn = (args: Json) => t('eh_spawn_agent', { agent_id: 'agent-own', prompt: 'go', plan_id: mine.id, ...args });
    expect((await spawn({ cwd: other })).access).toBe('read');
    expect((await spawn({ plan_id: board.id })).access).toBe('read');
    expect(workers.spawn).not.toHaveBeenCalled();
    expect((await spawn({})).status).toBe('spawned');
  });

  it('may stop a worker in another project that they started', async () => {
    const mine = addPlan(own, 'agent-own');
    addWorker('mine', { cwd: other, planId: mine.id, spawnedBy: 'agent-own' });
    addWorker('theirs', { cwd: other, planId: board.id, spawnedBy: 'agent-other' });
    expect((await t('eh_stop_agent', { agent_id: 'agent-own', target_agent_id: 'theirs' })).access).toBe('read');
    expect((await t('eh_stop_agent', { agent_id: 'agent-own', target_agent_id: 'mine' })).stopped).toBe(true);
    expect((await t('eh_stop_all_workers', { agent_id: 'agent-own' })).ids).toEqual(['mine']);
  });

  it('may change the plan for which they were started, from the first call on', async () => {
    const elsewhere = path.join(parent, 'elsewhere');
    fs.mkdirSync(elsewhere);
    addWorker('spawned', { cwd: elsewhere, planId: board.id, taskId: '1.1', spawnedBy: 'agent-other' });
    addAgent('session-of-worker', elsewhere);
    addAgent('neighbour', own);
    expect((await t('eh_claim_task', { agent_id: 'neighbour', plan_id: board.id, task_id: '1.1' })).access).toBe('read');
    expect((await t('eh_claim_task', { agent_id: 'session-of-worker', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
    expect((await t('eh_write_shared', { agent_id: 'session-of-worker', plan_id: board.id, key: 'k', value: 'v' })).written).toBe(true);
  });

  it('get no rights from a link to a worker that is only a guess, and leave the worker its own', async () => {
    const elsewhere = path.join(parent, 'elsewhere');
    fs.mkdirSync(elsewhere);
    addWorker('spawned', { cwd: elsewhere, planId: board.id, taskId: '1.1', spawnedBy: 'agent-other' });
    for (const [id, cwd] of [['stranger', elsewhere], ['unknown', undefined]] as const) {
      addAgent(id, cwd);
      expect((await t('eh_claim_task', { agent_id: id, plan_id: board.id, task_id: '1.2' })).access).toBe('read');
      expect((await t('eh_write_shared', { agent_id: id, plan_id: board.id, key: 'k', value: 'v' })).access).toBe('read');
    }
    addAgent('session-of-worker', elsewhere);
    expect((await t('eh_claim_task', { agent_id: 'session-of-worker', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
    expect(workers.findSpawnId('session-of-worker')).toBe('spawned');
  });

  it('do not remove a worktree of the other project with their own folder as cwd', async () => {
    worktrees.getForTask.mockReturnValue({ path: path.join(other, '.eh-worktrees', 'gone') });
    addPlan(own, 'agent-own');
    const remove = { target_agent_id: 'x', task_id: '1.1', cwd: own };
    expect((await t('eh_remove_worktree', { agent_id: 'agent-own', ...remove })).access).toBe('read');
    worktrees.getForTask.mockReturnValue({ path: path.join(own, '.eh-worktrees', 'gone') });
    expect((await t('eh_remove_worktree', { agent_id: 'agent-own', ...remove })).removed).toBe(true);
  });

  it('edit a plan file under the same lock rule through the tool and the hook', async () => {
    locks.setOwnershipRule(() => 'agent-other');
    const file_path = planFile(other);
    expect((await t('eh_acquire_lock', { agent_id: 'agent-own', file_path })).acquired).toBe(false);
    expect(locks.acquire(file_path, 'agent-own', 'agent-own').allowed).toBe(false);
  });
});

describe('an agent whose project is not known', () => {
  it('reads, and is asked for its folder before a change, while several projects are open', async () => {
    openWindows([own], [other]);
    const board = addPlan(other, 'agent-other');
    const claim = { agent_id: 'mcp-only', plan_id: board.id, task_id: '1.1' };
    expect((await t('eh_get_plan', claim)).loaded).toBe(true);
    for (const args of [claim, { ...claim, cwd: own }]) expect((await t('eh_claim_task', args)).access).toBe('read');
    expect((await t('eh_claim_task', claim)).error).toContain('Pass cwd');
    expect((await t('eh_claim_task', { ...claim, cwd: other })).claimed).toBe(true);
  });

  it('belongs to the only open project', async () => {
    openWindows([other]);
    const board = addPlan(other, 'agent-other');
    expect((await t('eh_claim_task', { agent_id: 'mcp-only', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
    addAgent('no-folder');
    expect((await t('eh_auto_assign', { agent_id: 'agent-other' })).assigned.map((a: Json) => a.assignedTo)).toContain('no-folder');
  });

  it('works without any open folder while there is only one project', async () => {
    const inline = plans.loadPlan(PLAN, 'inline', 'first');
    expect((await t('eh_claim_task', { agent_id: 'mcp-only', plan_id: inline.id, task_id: '1.1' })).claimed).toBe(true);
    const board = addPlan(other, 'agent-other');
    expect((await t('eh_claim_task', { agent_id: 'mcp-only', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
  });

  it('does not get the rights of an agent of another workspace by a guessed ID', async () => {
    openWindows([own], [other]);
    addAgent('session-other', other);
    const board = addPlan(other, 'session-other');
    addWorker('theirs', { cwd: other, planId: board.id, spawnedBy: 'session-other' });
    const mine = addPlan(own);
    // `claude-code` is the type of session-other.
    const call = { agent_id: 'claude-code', cwd: own };
    await t('eh_stop_all_workers', call);
    await t('eh_spawn_agent', { ...call, prompt: 'go' });
    expect(workers.stop).not.toHaveBeenCalled();
    expect((await t('eh_claim_orchestrator', { ...call, plan_id: mine.id })).agent_id).toBe('claude-code');
  });
});

describe('a plan without a project', () => {
  it('is changed by its orchestrator and its assignees while several projects are open', async () => {
    openWindows([own], [other]);
    addAgent('agent-own', own);
    const board = plans.loadPlan(PLAN, 'inline', 'mcp-only');
    const claim = (agent_id: string, task_id: string) => t('eh_claim_task', { agent_id, task_id, plan_id: board.id });
    expect((await claim('agent-own', '1.1')).error).toContain(`the plan ${board.id}, which belongs to no known project`);
    expect((await claim('mcp-only', '1.1')).claimed).toBe(true);
    await t('eh_reassign_task', { agent_id: 'mcp-only', plan_id: board.id, task_id: '1.3', new_agent_id: 'agent-own' });
    expect((await claim('agent-own', '1.3')).claimed).toBe(true);
  });

  it('gets the project of its orchestrator once that is known', async () => {
    openWindows([own], [other]);
    addAgent('agent-other', other);
    const board = plans.loadPlan(PLAN, 'inline', 'late');
    const claim = { agent_id: 'agent-other', task_id: '1.1', plan_id: board.id };
    expect((await t('eh_claim_task', claim)).access).toBe('read');
    addAgent('late', other);
    expect((await t('eh_claim_task', claim)).claimed).toBe(true);
  });

  it('is changed by every agent while one project is open', async () => {
    openWindows([own]);
    addAgent('agent-other', other);
    const board = plans.loadPlan(PLAN, 'inline', 'mcp-only');
    expect((await t('eh_claim_task', { agent_id: 'agent-other', task_id: '1.1', plan_id: board.id })).claimed).toBe(true);
  });

  it('can be taken over when it has no orchestrator', async () => {
    openWindows([own], [other]);
    addAgent('agent-own', own);
    const board = plans.loadPlan(PLAN, 'inline');
    expect((await t('eh_archive_plan', { agent_id: 'agent-own', plan_id: board.id })).access).toBe('read');
    expect((await t('eh_claim_orchestrator', { agent_id: 'agent-own', plan_id: board.id })).claimed).toBe(true);
    expect((await t('eh_archive_plan', { agent_id: 'agent-own', plan_id: board.id })).archived).toBe(true);
  });
});

it('treats an open subfolder and its repository as one workspace, but not two subfolders in two windows', async () => {
  const [a, b] = ['a', 'b'].map((name) => path.join(other, name));
  for (const folder of [a, b]) fs.mkdirSync(folder);
  openWindows([a], [b]);
  addAgent('in-repository', other);
  addAgent('in-b', b);
  const board = plans.loadPlan(PLAN, path.join(a, 'PLAN.md'), undefined, a);
  expect((await t('eh_claim_task', { agent_id: 'in-b', plan_id: board.id, task_id: '1.1' })).access).toBe('read');
  expect((await t('eh_claim_task', { agent_id: 'in-repository', plan_id: board.id, task_id: '1.1' })).claimed).toBe(true);
});

it('does not make an agent the orchestrator of the plan that it only reads', async () => {
  openWindows([own], [other]);
  addAgent('agent-own', own);
  const board = addPlan(other);
  expect((await t('eh_get_team_status', { agent_id: 'agent-own', plan_id: board.id })).error).toMatch(/orchestrator/);
  expect(board.orchestratorAgentId).toBeNull();
});

it('names no project that it does not know', () => {
  const error = readOnlyError({ agentRoot: null, isAgentKnown: false, targetRoot: null });
  expect(error).toContain('Pass cwd');
  expect(error).not.toMatch(/null|undefined/);
});
