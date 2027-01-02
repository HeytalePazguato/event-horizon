/**
 * The graphs of several projects in one host: tools, scans, events and tabs,
 * each with the graph of its own project.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentStateManager, MetricsEngine, type AgentEvent } from '@event-horizon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { AgentProfiler } from '../../agentProfiler';
import { BudgetManager } from '../../budgetManager';
import { CostTracker } from '../../costTracker';
import { FileReadCache } from '../../fileReadCache';
import { HeartbeatManager } from '../../heartbeatManager';
import { HostMemory } from '../../hostMemory';
import { createHostServices, type HostManagers } from '../../hostServices';
import { LockManager } from '../../lockManager';
import { FileActivityTracker, McpServer } from '../../mcpServer';
import { MessageQueue } from '../../messageQueue';
import { ModelTierManager } from '../../modelTierManager';
import { PlanBoardManager } from '../../planBoard';
import type { GraphSink } from '../../projectGraph/eventBridge';
import { ProjectGraphLifecycle } from '../../projectGraph/lifecycle';
import type { ScanTarget } from '../../projectGraph/scanner';
import { ScanRegistry } from '../../projectGraph/scanRegistry';
import { RoleManager } from '../../roleManager';
import { EventJournal } from '../../session/eventJournal';
import type { LinkMessage, WebviewPayload } from '../../session/protocol';
import { StateHolder } from '../../session/slices';
import { WebviewBus, readMedals } from '../../session/webviewBus';
import { WindowRegistry } from '../../session/windowRegistry';
import { SessionStore } from '../../sessionStore';
import { SharedKnowledgeStore } from '../../sharedKnowledge';
import { SpawnRegistry } from '../../spawnRegistry';
import { TokenAnalyzer } from '../../tokenAnalyzer';
import { TraceStore } from '../../traceStore';
import { serveTabs } from '../../webviewProvider';
import { NO_MCP_CLIENTS } from '../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../verifyApprovals';

vi.setConfig({ testTimeout: 20_000 });

const WAIT = { timeout: 10_000, interval: 5 };

let dir: string;
let projectA: string;
let projectB: string;
const cleanups: Array<() => unknown> = [];

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-graphs-')));
  projectA = createProject('a', { 'alpha.ts': 'export function shared() {}\nexport function alpha() {}\n' });
  projectB = createProject('b', { 'beta.ts': 'export function shared() {}\nexport function beta() {}\n' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const listener = () => ({ dispose: () => {} });
  Object.assign(vscode.workspace, { onDidChangeConfiguration: listener, onDidChangeWorkspaceFolders: listener, findFiles: async () => [] });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function createProject(name: string, files: Record<string, string>): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root);
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content);
  return root;
}

const graphFile = (root: string): string => path.join(root, '.eh', 'graph.db');

function createManagers(): HostManagers {
  return {
    agents: new AgentStateManager(),
    metrics: new MetricsEngine(),
    plans: new PlanBoardManager(),
    messages: new MessageQueue(),
    locks: new LockManager(1000),
    roles: new RoleManager(),
    profiles: new AgentProfiler(),
    knowledge: new SharedKnowledgeStore(),
    sessions: new SessionStore(),
    heartbeats: new HeartbeatManager(),
    budgets: new BudgetManager(),
    modelTiers: new ModelTierManager(),
    traces: new TraceStore(),
    tokens: new TokenAnalyzer(),
    costs: new CostTracker(),
    workers: new SpawnRegistry(),
    fileActivity: new FileActivityTracker(),
    hostMemory: new HostMemory(),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
  };
}

let nextEvent = 0;
function event(type: AgentEvent['type'], agentId: string, payload: Record<string, unknown> = {}): AgentEvent {
  return { id: `ev-${nextEvent++}`, agentId, agentName: agentId, agentType: 'claude-code', type, timestamp: Date.now(), payload };
}

/** The host with window `a` (project A) and a replica `b` (project B), each with an open tab, and one agent in each project. */
async function createHost(windows: Record<string, string[]> = { a: [projectA], b: [projectB] }) {
  const registry = new WindowRegistry();
  const setWindow = (windowId: string, folders: string[]) =>
    registry.set({ windowId, editorName: 'Editor', extensionVersion: '3.5.0', folders });
  for (const [windowId, folders] of Object.entries(windows)) setWindow(windowId, folders);

  const shown: Record<string, WebviewPayload[]> = { a: [], b: [] };
  const bus = new WebviewBus({ windowId: 'a', show: (message) => { shown.a.push(message); } });
  let receive: (windowId: string, message: LinkMessage) => void = () => {};
  bus.setTransport({
    role: 'host',
    link: {
      sendTo: (windowId: string, message: LinkMessage) => {
        if (message.type === 'webview') (shown[windowId] ??= []).push(message.message);
        return true;
      },
      onMessage: (handler: typeof receive) => { receive = handler; return () => {}; },
      onWindowChange: () => () => {},
    } as never,
  });

  const managers = createManagers();
  const mcp = new McpServer({
    lockManager: managers.locks,
    agentStateManager: managers.agents,
    fileActivityTracker: managers.fileActivity,
    planBoardManager: managers.plans,
    messageQueue: managers.messages,
    roleManager: managers.roles,
    agentProfiler: managers.profiles,
    sharedKnowledge: managers.knowledge,
    scanRegistry: new ScanRegistry(),
    folders: () => registry.allFolders(),
  });
  let bridge: GraphSink | undefined;
  const services = createHostServices({
    managers,
    globalState: { get: () => undefined, update: async () => {} } as never,
    isHost: () => true,
    journal: new EventJournal(),
    folders: () => registry.allFolders(),
    windows: registry,
    bus,
    server: {
      broadcast: () => {},
      setEventSearch: () => {},
      setProjectGraph: (...graph) => mcp.setProjectGraph(...graph),
      setGraphBridge: (sink) => { bridge = sink; },
    },
    fileReadCache: new FileReadCache(),
    hooks: { agents: [], writeLockScripts: async () => {}, writeSkills: async () => {}, findUnconfigured: async () => [], nudgeAgents: async () => {} },
    watchPlanFile: () => ({ onDidChange: () => {}, onDidCreate: () => {}, onDidDelete: () => {}, dispose: () => {} }),
    readTelemetryBackup: async () => null,
  });
  serveTabs(bus, managers, services);
  const store = path.join(dir, 'common');
  fs.mkdirSync(store, { recursive: true });
  cleanups.push(() => services.stop());
  await services.start({ dir: store });

  const act = (windowId: string, message: WebviewPayload) =>
    (windowId === 'a' ? bus.handleAction('a', message) : receive(windowId, { type: 'action', message } as LinkMessage));
  const report = (e: AgentEvent): void => {
    services.onAgentEvent(e);
    bridge?.ingestEvent(e);
  };
  report(event('agent.spawn', 'agent-a', { cwd: projectA }));
  report(event('agent.spawn', 'agent-b', { cwd: projectB }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function call(name: string, args: Record<string, unknown>): Promise<any> {
    const response = await mcp.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
    if (response.error) throw new Error(response.error.message);
    return JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
  }
  const finished = (scanId: string) => vi.waitFor(async () => {
    const status = await call('eh_scan_status', { scan_id: scanId });
    expect(status.status).not.toBe('running');
    return status;
  }, WAIT);
  return {
    services, managers, mcp, shown, act, report, call, finished, setWindow,
    async build(agentId: string) {
      const status = await finished((await call('eh_build_graph', { agent_id: agentId })).scanId);
      expect(status.status).toBe('done');
      return status;
    },
    /** Which of the functions the graph of the caller contains. */
    async labels(args: Record<string, unknown>, names = ['alpha', 'beta', 'shared']): Promise<string[]> {
      const found = await Promise.all(names.map((query) => call('eh_query_graph', { op: 'search', query, type: 'function', ...args })));
      return names.filter((name, i) => Object.values((found[i] as { found: Record<string, string[]> }).found).flat().some((row) => row.split(':')[0] === name));
    },
    last: (windowId: string, type: string) => shown[windowId].filter((m) => m.type === type).at(-1),
    count: (windowId: string, type: string) => shown[windowId].filter((m) => m.type === type).length,
  };
}
type Host = Awaited<ReturnType<typeof createHost>>;

/** Makes the scan of one project wait. Returns how to let it go on. */
function holdScan(host: Host, root: string): { started: Promise<void>; release(): void } {
  const scanner = (host.mcp as unknown as { deps: { projectGraphScanner: { scanWorkspace(...args: unknown[]): Promise<unknown> } } }).deps.projectGraphScanner;
  const scan = scanner.scanWorkspace.bind(scanner);
  let release = (): void => {};
  let start = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { start = resolve; });
  vi.spyOn(scanner, 'scanWorkspace').mockImplementation(async (...args) => {
    if ((args[0] as ScanTarget).root === root) {
      start();
      await held;
    }
    return scan(...args);
  });
  return { started, release };
}

describe('graph tools', () => {
  it('use the graph of the calling agent only, also at the same time', async () => {
    const host = await createHost();
    await Promise.all([host.build('agent-a'), host.build('agent-b')]);
    expect(fs.existsSync(graphFile(projectA))).toBe(true);
    expect(fs.existsSync(graphFile(projectB))).toBe(true);
    const found = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => host.labels({ agent_id: i % 2 ? 'agent-b' : 'agent-a' })));
    for (const [i, labels] of found.entries()) expect(labels).toEqual(i % 2 ? ['beta', 'shared'] : ['alpha', 'shared']);
    expect(await host.labels({ cwd: projectB })).toEqual(['beta', 'shared']);

    const curated = await host.call('eh_curate_context', { agent_id: 'agent-b', task_description: 'change `shared` and `alpha`' });
    expect(curated.relativeTo).toBe(projectB);
    expect(Object.keys(curated.files)).toEqual(['beta.ts']);

    await host.call('eh_extract_concepts', { agent_id: 'agent-b', source_file: 'x.md', nodes: [{ label: 'Betaconcept', type: 'concept', confidence: 0.9 }] });
    const concept = { op: 'search', query: 'Betaconcept' };
    expect(await host.call('eh_query_graph', { agent_id: 'agent-b', ...concept })).toMatchObject({ found: { 'x.md': ['concept Betaconcept'] } });
    expect(await host.call('eh_query_graph', { agent_id: 'agent-a', ...concept })).toMatchObject({ found: {} });
  });

  it('rescan files of the own project only, relative to the folder of the agent', async () => {
    const host = await createHost();
    await Promise.all([host.build('agent-a'), host.build('agent-b')]);
    fs.writeFileSync(path.join(projectA, 'alpha.ts'), 'export function alphaNew() {}\n');
    const worktreeFile = path.join(projectA, '.eh-worktrees', 'w', 'alpha.ts');
    fs.mkdirSync(path.dirname(worktreeFile), { recursive: true });
    fs.writeFileSync(worktreeFile, 'export function alphaCopy() {}\n');
    const question = { agent_id: 'agent-a', op: 'search', query: 'alpha' };
    expect((await host.call('eh_query_graph', question)).stale).toMatch(/1 files changed.*of this answer: alpha\.ts/);
    const summary = await host.call('eh_rescan_files', { agent_id: 'agent-a', paths: ['alpha.ts', path.join(projectB, 'beta.ts'), worktreeFile] });
    expect(summary).toMatchObject({ filesProcessed: 1, skipReasons: { outsideProject: 2 } });
    expect(await host.labels({ agent_id: 'agent-a' }, ['alpha', 'alphaNew', 'alphaCopy', 'beta'])).toEqual(['alphaNew']);
    expect(await host.call('eh_query_graph', question)).not.toHaveProperty('stale');
  });

  it('ask for cwd when an agent without a known project could mean several', async () => {
    const host = await createHost();
    for (const args of [{}, { agent_id: 'nobody' }]) {
      expect((await host.call('eh_build_graph', args)).error).toMatch(/2 projects are open .*Pass cwd/);
      expect((await host.call('eh_query_graph', { op: 'search', query: 'x', ...args })).message).toMatch(/Pass cwd/);
      expect((await host.call('eh_rescan_files', { paths: [], ...args })).error).toMatch(/Pass cwd/);
    }
    expect((await host.call('eh_build_graph', { cwd: path.join(dir, 'missing') })).error).toMatch(/cwd is not/);
    expect(fs.readdirSync(projectA)).toEqual(['alpha.ts']);
  });

  it('take the only open project, also when two windows have it open', async () => {
    const host = await createHost({ a: [projectA], b: [projectA] });
    const { scanId, project } = await host.call('eh_build_graph', {});
    expect(project).toBe(projectA);
    await host.finished(scanId);
    expect(await host.labels({})).toEqual(['alpha', 'shared']);
    expect(host.services.graphs.openRoots()).toEqual([projectA]);
  });

  it('count a git worktree as its main project', async () => {
    const gitDir = path.join(projectA, '.git', 'worktrees', 'w');
    fs.mkdirSync(gitDir, { recursive: true });
    const worktree = createProject('worktree', { '.git': `gitdir: ${gitDir}\n` });
    const host = await createHost();
    await host.build('agent-a');
    host.report(event('agent.spawn', 'worker', { cwd: worktree }));
    expect(await host.labels({ agent_id: 'worker' })).toEqual(['alpha', 'shared']);
    expect(fs.existsSync(path.join(worktree, '.eh'))).toBe(false);
  });
});

describe('scans', () => {
  it('of different projects run independently, and of one project only once', async () => {
    const host = await createHost();
    const scan = holdScan(host, projectA);
    const first = await host.call('eh_build_graph', { agent_id: 'agent-a' });
    await scan.started;
    expect((await host.call('eh_build_graph', { cwd: projectA })).scanId).toBe(first.scanId);

    await host.build('agent-b');
    expect(await host.labels({ agent_id: 'agent-b' })).toEqual(['beta', 'shared']);
    expect((await host.call('eh_scan_status', { scan_id: first.scanId })).status).toBe('running');
    scan.release();
    expect(await host.finished(first.scanId)).toMatchObject({ status: 'done', project: projectA });
    expect(await host.labels({ agent_id: 'agent-a' })).toEqual(['alpha', 'shared']);
  });

  it('end with the host, which keeps the previous graph, and the next host says so', async () => {
    const host = await createHost();
    await host.build('agent-a');
    const before = fs.readFileSync(graphFile(projectA));
    const scan = holdScan(host, projectA);
    const { scanId } = await host.call('eh_build_graph', { agent_id: 'agent-a' });
    await scan.started;
    await host.services.stop();
    scan.release();
    const ended = await host.finished(scanId);
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatch(/Start a new scan/);
    expect(fs.readFileSync(graphFile(projectA)).equals(before)).toBe(true);
    expect(host.services.graphs.openRoots()).toEqual([]);

    const next = await createHost();
    const lost = await next.call('eh_scan_status', { scan_id: scanId });
    expect(lost.status).toBe('failed');
    expect(lost.error).toMatch(/window .* closed.*Start a new scan with eh_build_graph/);
    expect(await next.labels({ agent_id: 'agent-a' })).toEqual(['alpha', 'shared']);
  });

  it('that fail leave the previous graph in use', async () => {
    const graphs = new ProjectGraphLifecycle();
    cleanups.push(() => graphs.closeAll());
    await graphs.build(projectA, async (store) => { store.upsertNode(node('kept')); });
    await expect(graphs.build(projectA, async (store) => {
      store.upsertNode(node('partial'));
      throw new Error('disk full');
    })).rejects.toThrow('disk full');
    const store = await graphs.attachIfExists(projectA);
    expect([store!.getNodeById('kept') !== null, store!.getNodeById('partial')]).toEqual([true, null]);
  });
});

const node = (id: string) => ({
  id, label: id, type: 'function' as const, properties: {}, tag: 'EXTRACTED' as const, confidence: 1, createdAt: 1, updatedAt: 1,
});

describe('idle graphs', () => {
  it('are saved and closed, and open again at the next query', async () => {
    const host = await createHost();
    await Promise.all([host.build('agent-a'), host.build('agent-b')]);
    const { graphs } = host.services;
    graphs.getStore(projectA)!.upsertNode(node('sharedLater'));
    graphs.closeIdle();
    expect(graphs.openRoots()).toHaveLength(2);
    graphs.closeIdle(0);
    expect(graphs.openRoots()).toEqual([]);
    expect(await host.labels({ agent_id: 'agent-a' }, ['sharedLater'])).toEqual(['sharedLater']);
    expect(graphs.openRoots()).toEqual([projectA]);
  });

  it('of ten projects stay open only while they are used', async () => {
    let now = 0;
    const graphs = new ProjectGraphLifecycle({ now: () => now });
    cleanups.push(() => graphs.closeAll());
    const roots = Array.from({ length: 10 }, (_, i) => createProject(`p${i}`, {}));
    for (const root of roots) await graphs.openForBuild(root);
    let release: (() => void) | undefined;
    const work = graphs.update(roots[1], () => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    now = 300_000;
    graphs.getStore(roots[0]);
    now = 600_000;
    graphs.closeIdle();
    expect(graphs.openRoots()).toEqual([roots[0], roots[1]]);
    release!();
    await work;
    now = 1_200_000;
    graphs.closeIdle();
    expect(graphs.openRoots()).toEqual([]);
    for (const root of roots) expect(fs.existsSync(graphFile(root))).toBe(true);
  });

  it('are not written by a window that has lost the port', async () => {
    let held = true;
    const graphs = new ProjectGraphLifecycle({ mayOpen: () => held, mayWrite: () => held });
    (await graphs.openForBuild(projectA)).upsertNode(node('first'));
    graphs.flush();
    const before = fs.readFileSync(graphFile(projectA));
    graphs.getStore(projectA)!.upsertNode(node('second'));
    held = false;
    graphs.closeAll();
    expect(fs.readFileSync(graphFile(projectA)).equals(before)).toBe(true);
    expect(await graphs.attachIfExists(projectA)).toBeNull();
    expect(fs.readdirSync(path.join(projectA, '.eh')).sort()).toEqual(['.gitignore', 'graph.db']);
  });
});

describe('activity', () => {
  it('goes to the graph of the project of its agent, which opens for it', async () => {
    const host = await createHost();
    await Promise.all([host.build('agent-a'), host.build('agent-b')]);
    const { graphs } = host.services;
    graphs.closeIdle(0);
    host.report(event('task.complete', 'agent-a', { taskId: '1' }));
    host.report(event('file.write', 'agent-a', { path: path.join(projectA, 'alpha.ts') }));
    host.report(event('task.complete', 'agent-b', { taskId: '2' }));
    host.managers.knowledge.write('note', 'about `beta`', 'workspace', 'B', 'agent-b', undefined, undefined, undefined, undefined, projectB);
    await vi.waitFor(() => expect(graphs.getStore(projectB)?.getNodeById('knowledge:note')).toBeTruthy(), WAIT);

    const activity = (root: string) => graphs.getStore(root)!.allNodes().filter((n) => n.type === 'agent_activity').map((n) => n.properties.agentId);
    expect(activity(projectA)).toEqual(['agent-a']);
    expect(activity(projectB)).toEqual(['agent-b']);
    expect(graphs.getStore(projectA)!.getNodeById('knowledge:note')).toBeNull();
    expect(graphs.getStore(projectA)!.allEdges().filter((e) => e.relationType === 'authored')).toHaveLength(1);
  });
});

describe('knowledge', () => {
  it('in a graph is that of its project, also after a build and while the graph was closed', async () => {
    const host = await createHost();
    const { knowledge } = host.managers;
    const { graphs } = host.services;
    const write = (key: string, project: string) =>
      knowledge.write(key, 'about `alpha`', 'workspace', 'user', 'user', undefined, undefined, undefined, undefined, project);
    const nodes = (root: string) => graphs.getStore(root)!.allNodes().filter((n) => n.id.startsWith('knowledge:')).map((n) => n.label).sort();
    write('of a', projectA);
    write('of b', projectB);
    await host.build('agent-a');
    expect(nodes(projectA)).toEqual(['of a']);
    expect(graphs.getStore(projectA)!.getEdges({ sourceId: 'knowledge:of a' })).not.toEqual([]);

    // As in a graph of a version that did not tell projects apart.
    graphs.getStore(projectA)!.upsertNode({ ...graphs.getStore(projectA)!.getNodeById('knowledge:of a')!, id: 'knowledge:foreign', label: 'foreign' });
    graphs.close(projectA);
    await graphs.attachIfExists(projectA);
    expect(nodes(projectA)).toEqual(['of a']);

    knowledge.assignEntry('of a', projectB, projectA);
    await vi.waitFor(() => expect(nodes(projectA)).toEqual([]), WAIT);
  });

  it('that the user adds in a tab belongs to the project of its window', async () => {
    const host = await createHost();
    const { knowledge } = host.managers;
    const places = () => knowledge.serializeWorkspace().map((e) => [e.key, e.value, e.projectRoot ?? e.assignment]).sort();
    host.act('b', { type: 'knowledge-add', key: 'k', value: 'v', scope: 'workspace' });
    host.act('a', { type: 'knowledge-add', key: 'k', value: 'v', scope: 'workspace' });
    host.act('b', { type: 'knowledge-add', key: 'only b', value: 'v', scope: 'workspace' });
    host.act('b', { type: 'knowledge-add', key: 'z', value: 'v', scope: 'workspace', project: 'all' });
    await vi.waitFor(() => expect(places()).toEqual([['k', 'v', projectA], ['k', 'v', projectB], ['only b', 'v', projectB], ['z', 'v', 'all']]), WAIT);

    host.act('a', { type: 'knowledge-edit', key: 'only b', value: 'new', scope: 'workspace' });
    host.act('a', { type: 'knowledge-delete', key: 'k', scope: 'workspace', project: projectB });
    host.act('a', { type: 'knowledge-delete', key: 'z', scope: 'workspace' });
    await vi.waitFor(() => expect(places()).toEqual([['k', 'v', projectA], ['only b', 'new', projectB]]), WAIT);
  });
});

describe('tabs', () => {
  const browsed = async (host: Host, windowId: string): Promise<string[]> => {
    host.act(windowId, { type: 'graph-browse-request', requestId: nextEvent++, page: 0, pageSize: 100, filter: { type: 'function' } });
    const requestId = nextEvent - 1;
    const answer = await vi.waitFor(() => {
      const last = host.last(windowId, 'graph-browse-result');
      expect(last?.requestId).toBe(requestId);
      return last!;
    }, WAIT);
    return (answer.nodes as Array<{ label: string }>).map((n) => n.label).sort();
  };

  it('show the graph of the first folder of their window, and hear only of its changes', async () => {
    const host = await createHost();
    for (const windowId of ['a', 'b']) host.act(windowId, { type: 'ready' });
    await vi.waitFor(() => { for (const w of ['a', 'b']) expect(host.last(w, 'graph-stats-update')?.stats).toMatchObject({ nodeCount: 0, workspaceOpen: true }); }, WAIT);

    await host.build('agent-b');
    await vi.waitFor(() => expect(host.last('b', 'graph-stats-update')?.stats).toMatchObject({ fileCount: 1 }), WAIT);
    expect(host.count('b', 'graph-data-changed')).toBe(1);
    expect(await browsed(host, 'b')).toEqual(['beta', 'shared']);
    expect(await browsed(host, 'a')).toEqual([]);
    expect(host.count('a', 'graph-data-changed')).toBe(0);

    host.services.graphs.closeIdle(0);
    expect(await browsed(host, 'b')).toEqual(['beta', 'shared']);
  });

  it('change with the folders of their window', async () => {
    const host = await createHost();
    await host.build('agent-b');
    host.act('a', { type: 'ready' });
    await vi.waitFor(() => expect(host.count('a', 'graph-stats-update')).toBe(1), WAIT);
    host.setWindow('a', [projectB]);
    await vi.waitFor(() => expect(host.last('a', 'graph-stats-update')?.stats).toMatchObject({ fileCount: 1 }), WAIT);
    expect(host.count('a', 'graph-data-changed')).toBe(1);
  });
});
