/**
 * MCP Server tests — exercises JSON-RPC protocol, all 6 tools, and error handling.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { McpServer, FileActivityTracker, MCP_TOOLS, type McpServerDeps } from '../mcpServer.js';
import { LockManager } from '../lockManager.js';
import { AgentStateManager } from '@event-horizon/core';
import { PlanBoardManager, type PlanBoard } from '../planBoard.js';
import { BudgetManager } from '../budgetManager.js';
import type { SpawnedAgentInfo, SpawnOpts, SpawnRegistry } from '../spawnRegistry.js';
import { MessageQueue } from '../messageQueue.js';
import { RoleManager } from '../roleManager.js';
import { AgentProfiler } from '../agentProfiler.js';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';
import { ProjectGraphLifecycle } from '../projectGraph/lifecycle.js';
import { EventHorizonDB } from '../persistence.js';
import { EventSearchEngine } from '../eventSearch.js';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let lockManager: LockManager;
let agentStateManager: AgentStateManager;
let fileActivityTracker: FileActivityTracker;
let mcp: McpServer;

beforeEach(() => {
  lockManager = new LockManager(100); // 100ms TTL for fast tests
  lockManager.setEnabled(true);
  agentStateManager = new AgentStateManager();
  fileActivityTracker = new FileActivityTracker();
  mcp = new McpServer({ lockManager, agentStateManager, fileActivityTracker, planBoardManager: new PlanBoardManager(), messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(), sharedKnowledge: new SharedKnowledgeStore() });
});

function rpc(method: string, params?: Record<string, unknown>, id: number | string = 1) {
  return mcp.handleRequest({ jsonrpc: '2.0', method, params, id });
}

function callTool(name: string, args: Record<string, unknown>, id: number | string = 1) {
  return rpc('tools/call', { name, arguments: args }, id);
}

// ── Protocol tests ──────────────────────────────────────────────────────────

describe('JSON-RPC protocol', () => {
  it('rejects non-2.0 requests', async () => {
    const res = await mcp.handleRequest({ jsonrpc: '1.0', method: 'initialize', id: 1 });
    expect(res.error?.code).toBe(-32600);
  });

  it('rejects missing method', async () => {
    const res = await mcp.handleRequest({ jsonrpc: '2.0', id: 1 });
    expect(res.error?.code).toBe(-32600);
  });

  it('rejects unknown method', async () => {
    const res = await rpc('unknown/method');
    expect(res.error?.code).toBe(-32601);
  });
});

// ── initialize ──────────────────────────────────────────────────────────────

describe('initialize', () => {
  it('returns server info and capabilities', async () => {
    const res = await rpc('initialize');
    expect(res.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'Event Horizon' },
    });
  });
});

// ── tools/list ──────────────────────────────────────────────────────────────

describe('tools/list', () => {
  it('returns all tools', async () => {
    const res = await rpc('tools/list');
    const result = res.result as { tools: Array<{ name: string }> };
    expect(result.tools).toHaveLength(54);
    const names = result.tools.map((t) => t.name);
    expect(names).toContain('eh_check_lock');
    expect(names).toContain('eh_acquire_lock');
    expect(names).toContain('eh_release_lock');
    expect(names).toContain('eh_list_agents');
    expect(names).toContain('eh_file_activity');
    expect(names).toContain('eh_query_graph');
    expect(names).toContain('eh_wait_for_unlock');
    expect(names).toContain('eh_load_plan');
    expect(names).toContain('eh_get_plan');
    expect(names).toContain('eh_claim_task');
    expect(names).toContain('eh_update_task');
    expect(names).toContain('eh_send_message');
    expect(names).toContain('eh_get_messages');
    expect(names).toContain('eh_rescan_files');
    expect(names).toContain('eh_get_task');
    expect(names).toContain('eh_cancel_task');
  });
});

// ── eh_check_lock ───────────────────────────────────────────────────────────

describe('eh_check_lock', () => {
  it('returns not locked for a free file', async () => {
    const res = await callTool('eh_check_lock', { file_path: 'src/index.ts', agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ locked: false });
  });

  it('returns locked with owner info when another agent holds it', async () => {
    lockManager.acquire('src/index.ts', 'a1', 'Agent A', 'Refactoring');
    const res = await callTool('eh_check_lock', { file_path: 'src/index.ts', agent_id: 'a2' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.locked).toBe(true);
    expect(parsed.owner).toBe('Agent A');
    expect(parsed.reason).toBe('Refactoring');
  });

  it('returns not locked for the lock owner', async () => {
    lockManager.acquire('src/index.ts', 'a1', 'Agent A');
    const res = await callTool('eh_check_lock', { file_path: 'src/index.ts', agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ locked: false });
  });
});

// ── eh_acquire_lock ─────────────────────────────────────────────────────────

describe('eh_acquire_lock', () => {
  it('acquires a free file', async () => {
    const res = await callTool('eh_acquire_lock', { file_path: 'src/a.ts', agent_id: 'a1', agent_name: 'Agent A' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ acquired: true });
  });

  it('fails when another agent holds the lock', async () => {
    lockManager.acquire('src/a.ts', 'a1', 'Agent A', 'editing');
    const res = await callTool('eh_acquire_lock', { file_path: 'src/a.ts', agent_id: 'a2', agent_name: 'Agent B' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.acquired).toBe(false);
    expect(parsed.owner).toBe('Agent A');
  });
});

// ── eh_release_lock ─────────────────────────────────────────────────────────

describe('eh_release_lock', () => {
  it('releases a held lock', async () => {
    lockManager.acquire('src/a.ts', 'a1', 'Agent A');
    const res = await callTool('eh_release_lock', { file_path: 'src/a.ts', agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ released: true });

    // Verify the lock is actually released
    const check = lockManager.query('src/a.ts', 'a2');
    expect(check.allowed).toBe(true);
  });
});

// ── eh_list_agents ──────────────────────────────────────────────────────────

describe('eh_list_agents', () => {
  it('returns empty list when no agents', async () => {
    const res = await callTool('eh_list_agents', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ agents: [] });
  });

  it('lists agents with their locks', async () => {
    // Spawn an agent
    agentStateManager.apply({
      id: 'ev1', agentId: 'a1', agentName: 'Claude', agentType: 'claude-code',
      type: 'agent.spawn', timestamp: Date.now(), payload: { cwd: '/project' },
    });
    lockManager.acquire('src/index.ts', 'a1', 'Claude', 'editing');

    const res = await callTool('eh_list_agents', { agent_id: 'a2' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].name).toBe('Claude');
    expect(parsed.agents[0].locks).toHaveLength(1);
    expect(parsed.agents[0].locks[0].file).toContain('src/index.ts');
  });
});

describe('eh_purge_stale_agents', () => {
  it('reports the ids returned by the lifecycle-owned purge', async () => {
    const purge = vi.fn(() => ['dead-1', 'dead-2']);
    mcp.setPurgeStaleAgents(purge);
    const res = await callTool('eh_purge_stale_agents', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ purged: ['dead-1', 'dead-2'], count: 2 });
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('returns an empty purge when the lifecycle finds nothing to remove', async () => {
    mcp.setPurgeStaleAgents(() => []);
    const res = await callTool('eh_purge_stale_agents', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ purged: [], count: 0 });
  });

  it('does not inspect heartbeats or emit terminate events itself', async () => {
    const onEvent = vi.fn();
    mcp.setOnEvent(onEvent);
    agentStateManager.apply({
      id: 'ev1', agentId: 'stale-1', agentName: 'Stale', agentType: 'claude-code',
      type: 'agent.spawn', timestamp: Date.now(), payload: { cwd: '/project' },
    });
    mcp.setPurgeStaleAgents(() => []);
    await callTool('eh_purge_stale_agents', { agent_id: 'a1' });
    expect(onEvent).not.toHaveBeenCalled();
    expect(agentStateManager.getAgent('stale-1')).toBeDefined();
  });

  it('returns an error when no lifecycle purge is wired', async () => {
    const res = await callTool('eh_purge_stale_agents', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ error: 'Lifecycle manager not available' });
  });
});

// ── eh_file_activity ────────────────────────────────────────────────────────

describe('eh_file_activity', () => {
  it('returns empty when no activity', async () => {
    const res = await callTool('eh_file_activity', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ entries: [] });
  });

  it('returns recorded activity', async () => {
    fileActivityTracker.record({
      filePath: 'src/index.ts', agentId: 'a1', agentName: 'Claude', action: 'write', timestamp: 1000,
    });
    fileActivityTracker.record({
      filePath: 'src/utils.ts', agentId: 'a2', agentName: 'Copilot', action: 'read', timestamp: 2000,
    });

    const res = await callTool('eh_file_activity', { agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.entries).toHaveLength(2);
  });

  it('filters by file_path', async () => {
    fileActivityTracker.record({
      filePath: 'src/index.ts', agentId: 'a1', agentName: 'Claude', action: 'write', timestamp: 1000,
    });
    fileActivityTracker.record({
      filePath: 'src/utils.ts', agentId: 'a2', agentName: 'Copilot', action: 'read', timestamp: 2000,
    });

    const res = await callTool('eh_file_activity', { file_path: 'src/index.ts', agent_id: 'a1' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].filePath).toBe('src/index.ts');
  });
});

// ── eh_wait_for_unlock ──────────────────────────────────────────────────────

describe('eh_wait_for_unlock', () => {
  it('returns immediately for a free file', async () => {
    const res = await callTool('eh_wait_for_unlock', { file_path: 'src/a.ts', agent_id: 'a1', agent_name: 'Agent A' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toEqual({ acquired: true });
  });

  it('waits and acquires after release', async () => {
    lockManager.acquire('src/a.ts', 'a1', 'Agent A');
    const promise = callTool('eh_wait_for_unlock', { file_path: 'src/a.ts', agent_id: 'a2', agent_name: 'Agent B', timeout_seconds: 5 });
    setTimeout(() => lockManager.release('src/a.ts', 'a1'), 50);
    const res = await promise;
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text).acquired).toBe(true);
  });
});

// ── Error handling ──────────────────────────────────────────────────────────

describe('error handling', () => {
  it('rejects unknown tool name', async () => {
    const res = await callTool('eh_nonexistent', { agent_id: 'a1' });
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toContain('Unknown tool');
  });

  it('rejects missing required params', async () => {
    const res = await callTool('eh_check_lock', { agent_id: 'a1' });
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toContain('file_path');
  });

  it('rejects missing tool name', async () => {
    const res = await rpc('tools/call', { arguments: {} });
    expect(res.error?.code).toBe(-32602);
  });
});

// ── FileActivityTracker ─────────────────────────────────────────────────────

describe('FileActivityTracker', () => {
  it('respects max entries', () => {
    const tracker = new FileActivityTracker(3);
    for (let i = 0; i < 5; i++) {
      tracker.record({ filePath: `f${i}.ts`, agentId: 'a1', agentName: 'A', action: 'read', timestamp: i });
    }
    expect(tracker.query().map((e) => e.filePath)).toEqual(['f4.ts', 'f3.ts', 'f2.ts']);
    expect(tracker.query(['F3.ts'])).toHaveLength(1);
    expect(tracker.query(undefined, 4)).toHaveLength(1);
  });
});

// ── eh_query_graph ──────────────────────────────────────────────────────────

/** A project folder with an empty graph, as the only open one. */
async function projectWithGraph() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-mcp-graph-')));
  const projectGraphLifecycle = new ProjectGraphLifecycle();
  const store = await projectGraphLifecycle.openForBuild(root);
  return {
    store,
    deps: { projectGraphLifecycle, folders: () => [root] },
    remove: () => {
      projectGraphLifecycle.closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('eh_query_graph', () => {
  let project: Awaited<ReturnType<typeof projectWithGraph>>;
  let mcpWithGraph: McpServer;

  beforeEach(async () => {
    project = await projectWithGraph();
    const { store } = project;
    mcpWithGraph = new McpServer({
      lockManager,
      agentStateManager,
      fileActivityTracker,
      planBoardManager: new PlanBoardManager(),
      messageQueue: new MessageQueue(),
      roleManager: new RoleManager(),
      agentProfiler: new AgentProfiler(),
      sharedKnowledge: new SharedKnowledgeStore(),
      ...project.deps,
    });

    store.upsertNode({
      id: 'fn:parseToken',
      label: 'parseToken',
      type: 'function',
      sourceFile: '/src/auth.ts',
      tag: 'EXTRACTED',
      confidence: 1.0,
      properties: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  afterEach(() => project.remove());

  function graphCall(args: Record<string, unknown>) {
    return mcpWithGraph.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'eh_query_graph', arguments: args }, id: 1 });
  }

  it('returns informative message when there is no graph', async () => {
    const bare = new McpServer({ lockManager, agentStateManager, fileActivityTracker, planBoardManager: new PlanBoardManager(), messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(), sharedKnowledge: new SharedKnowledgeStore(), folders: () => [process.cwd()] });
    const res = await bare.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'eh_query_graph', arguments: { op: 'search', query: 'foo' } }, id: 1 });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('No project graph');
  });

  it('search op returns matching nodes', async () => {
    const res = await graphCall({ op: 'search', query: 'parseToken' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text).found).toEqual({ '/src/auth.ts': ['parseToken'] });
  });

  it('search op returns error when query missing', async () => {
    const res = await graphCall({ op: 'search' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toContain('query is required');
  });

  it('callers op returns error when node_id missing', async () => {
    const res = await graphCall({ op: 'callers' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toContain('node_id is required');
  });

  it('callers op returns no rows for leaf node', async () => {
    const res = await graphCall({ op: 'callers', node_id: 'fn:parseToken' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text)).toMatchObject({ of: 'parseToken /src/auth.ts', callers: {} });
  });

  it('explain op returns full node detail', async () => {
    const res = await graphCall({ op: 'explain', node_id: 'fn:parseToken' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const result = JSON.parse(content.text);
    expect(result.node).toBe('parseToken /src/auth.ts');
    expect(result).not.toHaveProperty('stale');
  });

  it('explain op says that a node is unknown', async () => {
    const res = await graphCall({ op: 'explain', node_id: 'fn:nonexistent' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text).error).toContain('Not in the graph: fn:nonexistent');
  });

  it('path op returns error when source_id missing', async () => {
    const res = await graphCall({ op: 'path', target_id: 'fn:parseToken' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toContain('source_id is required');
  });

  it('recent_activity op returns error when file_path missing', async () => {
    const res = await graphCall({ op: 'recent_activity' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toContain('file_path is required');
  });

  it('recent_activity op says that a file is unknown', async () => {
    const res = await graphCall({ op: 'recent_activity', file_path: '/src/auth.ts' });
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    expect(JSON.parse(content.text).error).toContain('Not in the graph: /src/auth.ts');
  });
});

// ── eh_rescan_files ─────────────────────────────────────────────────────────

describe('eh_rescan_files', () => {
  type ScanResult = { filesProcessed: number; filesSkipped: number; nodesCreated: number; edgesCreated: number; durationMs: number; filesMatched: number };

  let project: Awaited<ReturnType<typeof projectWithGraph>>;
  beforeEach(async () => { project = await projectWithGraph(); });
  afterEach(() => project.remove());

  const baseDeps = () => ({
    ...project.deps,
    lockManager,
    agentStateManager,
    fileActivityTracker,
    planBoardManager: new PlanBoardManager(),
    messageQueue: new MessageQueue(),
    roleManager: new RoleManager(),
    agentProfiler: new AgentProfiler(),
    sharedKnowledge: new SharedKnowledgeStore(),
  });

  function parseResult(res: Awaited<ReturnType<McpServer['handleRequest']>>) {
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    return JSON.parse(content.text);
  }

  function rescanCall(server: McpServer, paths: string[], id: number | string = 1) {
    return server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'eh_rescan_files', arguments: { paths } }, id });
  }

  it('returns error when scanner not wired', async () => {
    const bare = new McpServer(baseDeps());
    const res = await rescanCall(bare, []);
    expect(parseResult(res).error).toContain('scanner not available');
  });

  it('returns an error when the project has no graph', async () => {
    const server = new McpServer({
      ...baseDeps(),
      projectGraphScanner: { rescanFiles: async () => { throw new Error('unexpected'); } } as never,
      projectGraphLifecycle: new ProjectGraphLifecycle({ mayOpen: () => false }),
    });
    const parsed = parseResult(await rescanCall(server, []));
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('No project graph yet');
  });

  it('empty paths returns no-op summary without throwing', async () => {
    const server = new McpServer({
      ...baseDeps(),
      projectGraphScanner: { rescanFiles: async () => ({ filesProcessed: 0, filesSkipped: 0, nodesCreated: 0, edgesCreated: 0, durationMs: 1, filesMatched: 0 } as ScanResult) } as never,
    });
    const res = await rescanCall(server, []);
    const parsed = parseResult(res);
    expect(parsed.filesProcessed).toBe(0);
    expect(parsed.filesMatched).toBe(0);
    expect(parsed.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('serializes concurrent calls — second awaits first', async () => {
    const order: string[] = [];
    let resolveFirst!: () => void;

    const server = new McpServer({
      ...baseDeps(),
      projectGraphScanner: {
        rescanFiles: async (_target: unknown, paths: string[]) => {
          if (path.basename(paths[0]) === 'first.ts') {
            order.push('first:start');
            await new Promise<void>((r) => { resolveFirst = r; });
            order.push('first:end');
          } else {
            order.push('second:start');
            order.push('second:end');
          }
          return { filesProcessed: 1, filesSkipped: 0, nodesCreated: 0, edgesCreated: 0, durationMs: 1, filesMatched: 1 } as ScanResult;
        },
      } as never,
    });

    const p1 = server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'eh_rescan_files', arguments: { paths: ['first.ts'] } }, id: 1 });
    await vi.waitFor(() => expect(order).toContain('first:start'));
    const p2 = server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'eh_rescan_files', arguments: { paths: ['second.ts'] } }, id: 2 });

    resolveFirst();
    await Promise.all([p1, p2]);

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(parseResult(await p1).filesProcessed).toBe(1);
    expect(parseResult(await p2).filesProcessed).toBe(1);
  });
});

// ── eh_build_graph + eh_scan_status (async-start + poll) ────────────────────

describe('eh_build_graph + eh_scan_status', () => {
  type ScanResult = { filesProcessed: number; filesSkipped: number; nodesCreated: number; edgesCreated: number; durationMs: number; filesMatched: number };

  // Lazy import the registry — keeps the rest of the suite from depending on
  // the projectGraph subdir for tests that don't use it.
  let ScanRegistry: typeof import('../projectGraph/scanRegistry.js').ScanRegistry;

  beforeEach(async () => {
    ({ ScanRegistry } = await import('../projectGraph/scanRegistry.js'));
  });

  let project: Awaited<ReturnType<typeof projectWithGraph>>;
  beforeEach(async () => { project = await projectWithGraph(); });
  afterEach(() => project.remove());

  const baseDeps = () => ({
    ...project.deps,
    lockManager,
    agentStateManager,
    fileActivityTracker,
    planBoardManager: new PlanBoardManager(),
    messageQueue: new MessageQueue(),
    roleManager: new RoleManager(),
    agentProfiler: new AgentProfiler(),
    sharedKnowledge: new SharedKnowledgeStore(),
  });

  function parseResult(res: Awaited<ReturnType<McpServer['handleRequest']>>) {
    const content = (res.result as { content: Array<{ text: string }> }).content[0];
    return JSON.parse(content.text);
  }

  function call(server: McpServer, name: string, args: Record<string, unknown> = {}) {
    return server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
  }

  it('eh_build_graph returns scanId immediately while scan runs in background', async () => {
    let scanResolve!: (s: ScanResult) => void;
    const scanPromise = new Promise<ScanResult>((r) => { scanResolve = r; });

    const server = new McpServer({
      ...baseDeps(),
      scanRegistry: new ScanRegistry(),
      projectGraphScanner: { scanWorkspace: () => scanPromise } as never,
    });

    // The scan is still running — eh_build_graph must NOT block on it.
    const res = await Promise.race([
      call(server, 'eh_build_graph'),
      new Promise((_r, rej) => setTimeout(() => rej(new Error('eh_build_graph blocked')), 500)),
    ]) as Awaited<ReturnType<McpServer['handleRequest']>>;
    const parsed = parseResult(res);

    expect(parsed.status).toBe('started');
    expect(typeof parsed.scanId).toBe('string');
    expect(parsed.scanId.length).toBeGreaterThan(0);

    // Let the scan finish so the test doesn't leak a pending promise.
    scanResolve({ filesProcessed: 5, filesSkipped: 1, nodesCreated: 12, edgesCreated: 8, durationMs: 42, filesMatched: 6 });
    await scanPromise;
  });

  it('eh_scan_status reports running, then done with summary', async () => {
    let scanResolve!: (s: ScanResult) => void;
    const scanPromise = new Promise<ScanResult>((r) => { scanResolve = r; });
    const registry = new ScanRegistry();

    const server = new McpServer({
      ...baseDeps(),
      scanRegistry: registry,
      projectGraphScanner: { scanWorkspace: () => scanPromise } as never,
    });

    const start = parseResult(await call(server, 'eh_build_graph'));
    const scanId = start.scanId as string;

    // Mid-scan: status should be running with the original scanId.
    const mid = parseResult(await call(server, 'eh_scan_status', { scan_id: scanId }));
    expect(mid.status).toBe('running');
    expect(mid.scanId).toBe(scanId);
    expect(mid.summary).toBeUndefined();

    // Resolve the scan and let the registry catch up.
    const summary: ScanResult = { filesProcessed: 5, filesSkipped: 1, nodesCreated: 12, edgesCreated: 8, durationMs: 42, filesMatched: 6 };
    scanResolve(summary);
    const done = await vi.waitFor(async () => {
      const status = parseResult(await call(server, 'eh_scan_status', { scan_id: scanId }));
      expect(status.status).toBe('done');
      return status;
    });
    expect(done.summary).toMatchObject({ filesProcessed: 5, nodesCreated: 12, edgesCreated: 8 });
    expect(done.durationMs).toBe(42);
  });

  it('eh_scan_status reports failed when the scanner throws', async () => {
    const registry = new ScanRegistry();
    const server = new McpServer({
      ...baseDeps(),
      scanRegistry: registry,
      projectGraphScanner: { scanWorkspace: async () => { throw new Error('disk full'); } } as never,
    });

    const start = parseResult(await call(server, 'eh_build_graph'));
    const scanId = start.scanId as string;

    const result = await vi.waitFor(async () => {
      const status = parseResult(await call(server, 'eh_scan_status', { scan_id: scanId }));
      expect(status.status).toBe('failed');
      return status;
    });
    expect(result.error).toContain('disk full');
  });

  it('eh_build_graph returns the existing scanId when a scan is already running', async () => {
    let scanResolve!: (s: ScanResult) => void;
    const scanPromise = new Promise<ScanResult>((r) => { scanResolve = r; });
    const registry = new ScanRegistry();
    const server = new McpServer({
      ...baseDeps(),
      scanRegistry: registry,
      projectGraphScanner: { scanWorkspace: () => scanPromise } as never,
    });

    const first = parseResult(await call(server, 'eh_build_graph'));
    const second = parseResult(await call(server, 'eh_build_graph'));
    expect(second.scanId).toBe(first.scanId);
    expect(second.note).toContain('already in progress');

    scanResolve({ filesProcessed: 0, filesSkipped: 0, nodesCreated: 0, edgesCreated: 0, durationMs: 1, filesMatched: 0 });
    await scanPromise;
  });

  it('eh_scan_status returns error for unknown scanId', async () => {
    const server = new McpServer({
      ...baseDeps(),
      scanRegistry: new ScanRegistry(),
      projectGraphScanner: { scanWorkspace: async () => ({ filesProcessed: 0, filesSkipped: 0, nodesCreated: 0, edgesCreated: 0, durationMs: 0, filesMatched: 0 } as ScanResult) } as never,
    });
    const res = parseResult(await call(server, 'eh_scan_status', { scan_id: 'does-not-exist' }));
    expect(res.status).toBe('failed');
    expect(res.error).toContain('Unknown scanId');
  });

  it('eh_build_graph returns error when scanner not wired', async () => {
    const server = new McpServer({ ...baseDeps(), scanRegistry: new ScanRegistry() });
    const res = parseResult(await call(server, 'eh_build_graph'));
    expect(res.error).toContain('scanner not available');
  });

  it('eh_build_graph returns error when scanRegistry not wired', async () => {
    const server = new McpServer({
      ...baseDeps(),
      projectGraphScanner: { scanWorkspace: async () => ({ filesProcessed: 0, filesSkipped: 0, nodesCreated: 0, edgesCreated: 0, durationMs: 0, filesMatched: 0 } as ScanResult) } as never,
    });
    const res = parseResult(await call(server, 'eh_build_graph'));
    expect(res.error).toContain('scan registry not wired');
  });
});

// ── Plan file sync tool surface ─────────────────────────────────────────────

describe('plan tool surface (file-backed)', () => {
  const PLAN = [
    '# Sync Plan',
    '- [ ] 1.1 Setup',
    '- [ ] 1.2 Build',
    '  - depends: 1.1',
    '- [ ] 1.3 Docs',
    '  - **Accept**: docs written',
    '',
  ].join('\n');

  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  let tmp: string;
  let outside: string;
  let pbm: PlanBoardManager;
  let server: McpServer;
  let loaded: Array<[string, string]>;
  let closed: string[];
  const ws = vscode.workspace as unknown as { workspaceFolders: Array<{ uri: { fsPath: string } }> };
  const prevFolders = ws.workspaceFolders;

  async function t(name: string, args: Record<string, unknown>): Promise<Json> {
    const res = await server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
    if (res.error) return { __error: res.error.message };
    return JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as Json;
  }

  beforeEach(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-mcp-ws-')));
    outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-mcp-out-')));
    fs.mkdirSync(path.join(tmp, 'docs'));
    fs.writeFileSync(path.join(tmp, 'docs', 'plan.md'), PLAN);
    fs.writeFileSync(path.join(outside, 'plan.md'), PLAN);
    ws.workspaceFolders = [{ uri: { fsPath: tmp } }];
    pbm = new PlanBoardManager();
    loaded = [];
    closed = [];
    server = new McpServer({
      lockManager: new LockManager(100), agentStateManager: new AgentStateManager(), fileActivityTracker: new FileActivityTracker(),
      planBoardManager: pbm, messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(),
      sharedKnowledge: new SharedKnowledgeStore(),
      onPlanLoaded: (id, abs) => { loaded.push([id, abs]); },
      onPlanClosed: (id) => { closed.push(id); },
    });
  });

  afterEach(() => {
    ws.workspaceFolders = prevFolders;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('loads by relative path inside the workspace without content, compact response', async () => {
    const r = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    expect(r.loaded).toBe(true);
    expect(r.watching).toBe(true);
    expect(r.taskCount).toBe(3);
    expect(r.tasks).toBeUndefined();
    expect(typeof r.revision).toBe('number');
    expect(r.counts.pending).toBe(2);
    expect(r.counts.blocked).toBe(1);
    expect(Object.keys(r).sort()).toEqual(['counts', 'loaded', 'name', 'plan_id', 'revision', 'taskCount', 'watching']);
    expect(loaded).toHaveLength(1);
    expect(loaded[0][0]).toBe(r.plan_id);
    expect(path.normalize(loaded[0][1]).toLowerCase()).toBe(path.join(tmp, 'docs', 'plan.md').toLowerCase());
    expect(pbm.getPlan(r.plan_id)!.orchestratorAgentId).toBe('orch');
  });

  it('rejects a path outside the workspace', async () => {
    const r = await t('eh_load_plan', { agent_id: 'orch', file_path: path.join(outside, 'plan.md') });
    expect(r.loaded).toBe(false);
    expect(r.error).toMatch(/outside/);
    const r2 = await t('eh_load_plan', { agent_id: 'orch', file_path: `../${path.basename(outside)}/plan.md` });
    expect(r2.loaded).toBe(false);
    expect(pbm.getAllPlans()).toHaveLength(0);
    expect(loaded).toHaveLength(0);
  });

  it('ignores content when file_path is given', async () => {
    const r = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md', content: '# Other\n- [ ] 9.9 Nope' });
    expect(r.name).toBe('Sync Plan');
    expect(r.taskCount).toBe(3);
  });

  it('second load of the same path merges and preserves a claim', async () => {
    const first = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    expect((await t('eh_claim_task', { agent_id: 'w1', task_id: '1.1' })).claimed).toBe(true);
    fs.writeFileSync(path.join(tmp, 'docs', 'plan.md'), PLAN + '- [ ] 1.4 Extra\n');
    const second = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    expect(second.plan_id).toBe(first.plan_id);
    expect(second.merged).toBe(true);
    expect(second.diff.added).toEqual(['1.4']);
    expect(second.taskCount).toBe(4);
    const task = pbm.getPlan(first.plan_id)!.tasks.find((x) => x.id === '1.1')!;
    expect(task.status).toBe('claimed');
    expect(task.assignee).toBe('w1');
  });

  it('plan_id rebinds an inline plan to the file', async () => {
    const inline = await t('eh_load_plan', { agent_id: 'orch', content: PLAN });
    expect(inline.watching).toBe(false);
    await t('eh_claim_task', { agent_id: 'w1', task_id: '1.1', plan_id: inline.plan_id });
    const r = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md', plan_id: inline.plan_id });
    expect(r.plan_id).toBe(inline.plan_id);
    expect(r.watching).toBe(true);
    const board = pbm.getPlan(inline.plan_id)!;
    expect(board.sourceFile).not.toBe('inline');
    expect(board.tasks.find((x) => x.id === '1.1')!.assignee).toBe('w1');
  });

  it('eh_get_plan default rows have exactly 5 keys; filters and fields work', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const r = await t('eh_get_plan', { agent_id: 'orch' });
    expect(r.tasks).toHaveLength(3);
    for (const row of r.tasks) {
      expect(Object.keys(row).sort()).toEqual(['assignee', 'blockedBy', 'id', 'status', 'title']);
    }
    const withFields = await t('eh_get_plan', { agent_id: 'orch', fields: ['acceptanceCriteria'], task_ids: ['1.3'] });
    expect(withFields.tasks).toHaveLength(1);
    expect(withFields.tasks[0].acceptanceCriteria).toBe('docs written');
    const byStatus = await t('eh_get_plan', { agent_id: 'orch', status: ['blocked'] });
    expect(byStatus.tasks.map((x: { id: string }) => x.id)).toEqual(['1.2']);
  });

  it('eh_get_plan since_revision returns only the delta', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const base = await t('eh_get_plan', { agent_id: 'orch' });
    const none = await t('eh_get_plan', { agent_id: 'orch', since_revision: base.revision });
    expect(none.unchanged).toBe(true);
    expect(none.tasks).toEqual([]);
    await t('eh_claim_task', { agent_id: 'w1', task_id: '1.3' });
    const delta = await t('eh_get_plan', { agent_id: 'orch', since_revision: base.revision });
    expect(delta.tasks.map((x: { id: string }) => x.id)).toEqual(['1.3']);
    expect(delta.revision).toBeGreaterThan(base.revision);
  });

  it('eh_get_task returns full detail', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const r = await t('eh_get_task', { agent_id: 'w1', task_id: '1.3' });
    expect(r.found).toBe(true);
    expect(r.task.acceptanceCriteria).toBe('docs written');
    expect(r.task.notesTruncated).toBe(0);
    const missing = await t('eh_get_task', { agent_id: 'w1', task_id: '9.9' });
    expect(missing.found).toBe(false);
  });

  it('eh_update_task batch updates several tasks and bumps revision once', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    await t('eh_claim_task', { agent_id: 'w1', task_id: '1.1' });
    await t('eh_claim_task', { agent_id: 'w1', task_id: '1.3' });
    const before = pbm.getPlan()!.revision;
    const r = await t('eh_update_task', { agent_id: 'w1', task_ids: ['1.1', '1.3', '9.9'], status: 'in_progress' });
    expect(Object.keys(r).sort()).toEqual(['failed', 'revision', 'updated']);
    expect(r.updated).toEqual(['1.1', '1.3']);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].id).toBe('9.9');
    expect(r.revision).toBe(before + 1);
  });

  it('eh_update_task requires task_id or task_ids', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const r = await t('eh_update_task', { agent_id: 'w1', status: 'done' });
    expect(r.__error).toMatch(/task_id/);
  });

  it('eh_cancel_task by a non-orchestrator is rejected', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const r = await t('eh_cancel_task', { agent_id: 'w1', task_id: '1.3', reason: 'nope' });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/orchestrator/);
    expect(pbm.getPlan()!.tasks.find((x) => x.id === '1.3')).toBeDefined();
  });

  it('eh_cancel_task removes an unclaimed task immediately', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    const r = await t('eh_cancel_task', { agent_id: 'orch', task_id: '1.3', reason: 'not needed' });
    expect(r).toEqual({ success: true, status: 'removed', assignee: null });
    expect(pbm.getPlan()!.tasks.find((x) => x.id === '1.3')).toBeUndefined();
  });

  it('aborted flow via MCP: cancel claimed task, assignee confirms, dependents unblock', async () => {
    await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    await t('eh_claim_task', { agent_id: 'w1', task_id: '1.1' });
    const c = await t('eh_cancel_task', { agent_id: 'orch', task_id: '1.1', reason: 'scope cut' });
    expect(c).toEqual({ success: true, status: 'cancelling', assignee: 'w1' });
    const refused = await t('eh_update_task', { agent_id: 'w1', task_id: '1.1', status: 'done' });
    expect(refused.updated).toEqual([]);
    const other = await t('eh_update_task', { agent_id: 'w2', task_id: '1.1', status: 'aborted' });
    expect(other.updated).toEqual([]);
    const ok = await t('eh_update_task', { agent_id: 'w1', task_id: '1.1', status: 'aborted' });
    expect(ok.updated).toEqual(['1.1']);
    const plan = await t('eh_get_plan', { agent_id: 'orch' });
    expect(plan.tasks.map((x: { id: string }) => x.id)).toEqual(['1.2', '1.3']);
    expect(plan.tasks.find((x: { id: string }) => x.id === '1.2').status).toBe('pending');
  });

  it('archive and delete fire onPlanClosed', async () => {
    const a = await t('eh_load_plan', { agent_id: 'orch', file_path: 'docs/plan.md' });
    expect((await t('eh_archive_plan', { agent_id: 'orch', plan_id: a.plan_id })).archived).toBe(true);
    expect((await t('eh_delete_plan', { agent_id: 'orch', plan_id: a.plan_id })).deleted).toBe(true);
    expect(closed).toEqual([a.plan_id, a.plan_id]);
    await t('eh_delete_plan', { agent_id: 'orch', plan_id: 'missing' });
    expect(closed).toHaveLength(2);
  });
});

// ── Agents of several projects on one server ────────────────────────────────

describe('plan tools with two projects', () => {
  const plan = (name: string): string => [
    `# ${name}`,
    '- [ ] 1.1 Pending',
    '- [ ] 1.2 Done',
    '- [ ] 1.3 Failed',
    '- [ ] 1.4 Running',
    '',
  ].join('\n');

  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Only A is open in the window; B is reached through the cwd of its agent. */
  let rootA: string;
  let rootB: string;
  let pbm: PlanBoardManager;
  let agents: AgentStateManager;
  let knowledge: SharedKnowledgeStore;
  let budget: BudgetManager;
  let spawns: SpawnOpts[];
  let server: McpServer;
  const ws = vscode.workspace as unknown as { workspaceFolders: Array<{ uri: { fsPath: string } }> };
  const prevFolders = ws.workspaceFolders;

  async function t(name: string, args: Json): Promise<Json> {
    const res = await server.handleRequest({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
    if (res.error) return { __error: res.error.message };
    return JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as Json;
  }

  function addAgent(id: string, cwd?: string): void {
    agents.apply({
      id: `spawn-${id}`, agentId: id, agentName: id, agentType: 'claude-code',
      type: 'agent.spawn', timestamp: Date.now(), payload: cwd ? { cwd } : {},
    });
  }

  function makeProject(prefix: string, name: string): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, 'docs'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'docs', 'PLAN.md'), plan(name));
    return root;
  }

  /** Load a project's plan with one task in each status, the last one held by `worker`. */
  function seed(root: string, name: string, orchestrator: string | undefined, worker: string): PlanBoard {
    const board = pbm.loadPlan(plan(name), path.join(root, 'docs', 'PLAN.md'), orchestrator, root);
    pbm.updateTask('1.2', worker, 'done', undefined, undefined, board.id);
    pbm.updateTask('1.3', worker, 'failed', 'broken', undefined, board.id);
    pbm.claimTask('1.4', worker, worker, board.id);
    knowledge.write('fact', `plan fact of ${name}`, 'plan', 'agent-a', 'agent-a', board.id);
    budget.setLimit(board.id, 10);
    return board;
  }

  /** Everything a call could change in a plan, independent of the live objects. */
  const snapshot = (id: string): string =>
    JSON.stringify([pbm.getPlan(id), knowledge.serializePlan(id), budget.getRemaining(id)]);

  beforeEach(() => {
    rootA = makeProject('eh-proj-a-', 'Plan A');
    rootB = makeProject('eh-proj-b-', 'Plan B');
    ws.workspaceFolders = [{ uri: { fsPath: rootA } }];
    pbm = new PlanBoardManager();
    agents = new AgentStateManager();
    knowledge = new SharedKnowledgeStore();
    knowledge.write('ws-fact', 'workspace fact', 'workspace', 'peer', 'peer', undefined, undefined, undefined, undefined, 'all');
    budget = new BudgetManager();
    spawns = [];
    server = new McpServer({
      lockManager: new LockManager(100), agentStateManager: agents, fileActivityTracker: new FileActivityTracker(),
      planBoardManager: pbm, messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(),
      sharedKnowledge: knowledge, budgetManager: budget,
      spawnRegistry: {
        spawn: async (_type: string, opts: SpawnOpts) => { spawns.push(opts); return { status: 'spawned' }; },
        stop: async () => ({ stopped: true }),
        findSpawnId: () => null,
        findRecord: () => undefined,
        linkSession: () => undefined,
      } as unknown as SpawnRegistry,
    });
  });

  afterEach(() => {
    ws.workspaceFolders = prevFolders;
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  });

  describe('workers', () => {
    const folderOf = async (args: Json): Promise<unknown> => {
      spawns.length = 0;
      const result = await t('eh_spawn_agent', { prompt: 'go', agent_type: 'claude-code', ...args });
      return spawns[0]?.cwd ?? result.error;
    };

    it('start in the project of the plan or of the caller', async () => {
      (server as unknown as { deps: McpServerDeps }).deps.folders = () => [rootB, rootA];
      addAgent('agent-a', path.join(rootA, 'src'));
      addAgent('agent-x');
      const a = seed(rootA, 'Plan A', 'agent-a', 'worker');
      const b = seed(rootB, 'Plan B', 'agent-a', 'worker');
      const x = pbm.loadPlan(plan('X'), 'inline', 'agent-x');
      expect(await folderOf({ agent_id: 'agent-a', plan_id: a.id })).toBe(path.join(rootA, 'src'));
      expect(await folderOf({ agent_id: 'agent-a', plan_id: b.id })).toBe(rootB);
      expect(await folderOf({ agent_id: 'agent-a', plan_id: b.id, cwd: 'docs' })).toBe(path.join(rootB, 'docs'));
      expect(await folderOf({ agent_id: 'agent-a', plan_id: a.id, cwd: rootB })).toBe(rootB);
      expect(await folderOf({ agent_id: 'agent-x', plan_id: x.id })).toContain('Pass cwd');
      (server as unknown as { deps: McpServerDeps }).deps.folders = () => [rootB];
      expect(await folderOf({ agent_id: 'agent-x', plan_id: x.id })).toBe(rootB);
    });

    it('of other projects are not stopped with all workers', async () => {
      const stopAll = vi.fn(async (ids: string[]) => ({ ids }));
      const workers = new Map<string, Partial<SpawnedAgentInfo>>([
        ['own-project', { cwd: rootA }],
        ['own-plan', { cwd: rootB }],
        ['started-by-it', { cwd: rootB, spawnedBy: 'agent-a' }],
        ['other', { cwd: rootB, spawnedBy: 'agent-b' }],
      ]);
      Object.assign((server as unknown as { deps: McpServerDeps }).deps.spawnRegistry!, { stopAll, getSpawnedAgents: () => workers });
      addAgent('agent-a', rootA);
      workers.get('own-plan')!.planId = seed(rootA, 'Plan A', 'agent-a', 'worker').id;
      workers.get('other')!.planId = seed(rootB, 'Plan B', 'agent-b', 'worker').id;
      expect((await t('eh_stop_all_workers', { agent_id: 'agent-a' })).ids).toEqual(['own-project', 'own-plan', 'started-by-it']);
      (server as unknown as { deps: McpServerDeps }).deps.folders = () => [rootA, rootB];
      addAgent('agent-x'); pbm.loadPlan(plan('X'), 'inline', 'agent-x');
      expect((await t('eh_stop_all_workers', { agent_id: 'agent-x' })).ids).toEqual([]);
    });
  });

  describe('eh_load_plan', () => {
    it.each(['relative', 'absolute'])('loads the plan of a project that is not open (%s path)', async (kind) => {
      addAgent('agent-a', rootA);
      addAgent('agent-b', rootB);
      const a = await t('eh_load_plan', { agent_id: 'agent-a', file_path: 'docs/PLAN.md' });
      const b = await t('eh_load_plan', {
        agent_id: 'agent-b',
        file_path: kind === 'relative' ? 'docs/PLAN.md' : path.join(rootB, 'docs', 'PLAN.md'),
      });
      expect(a).toMatchObject({ loaded: true, name: 'Plan A' });
      expect(b).toMatchObject({ loaded: true, name: 'Plan B', watching: true });
      expect(b.plan_id).not.toBe(a.plan_id);
      expect(pbm.getPlan(a.plan_id)!.projectRoot).toBe(rootA);
      expect(pbm.getPlan(b.plan_id)!.projectRoot).toBe(rootB);
      // B is the newest plan; each agent still gets its own.
      expect((await t('eh_get_plan', { agent_id: 'agent-a' })).plan_id).toBe(a.plan_id);
      expect((await t('eh_get_plan', { agent_id: 'agent-b' })).plan_id).toBe(b.plan_id);
    });

    it('refuses the plan of a project that is neither open nor the agent\'s', async () => {
      addAgent('agent-a', rootA);
      const r = await t('eh_load_plan', { agent_id: 'agent-a', file_path: path.join(rootB, 'docs', 'PLAN.md') });
      expect(r).toMatchObject({ loaded: false });
      expect(r.error).toMatch(/outside/);
    });

    it('gives the plan the project of its file when that is another open folder', async () => {
      ws.workspaceFolders = [{ uri: { fsPath: rootA } }, { uri: { fsPath: rootB } }];
      addAgent('agent-a', rootA);
      const r = await t('eh_load_plan', { agent_id: 'agent-a', file_path: path.join(rootB, 'docs', 'PLAN.md') });
      expect(pbm.getPlan(r.plan_id)!.projectRoot).toBe(rootB);
    });

    it('uses the folders of all windows, not only those of this editor window', async () => {
      // This editor window has A open; B is open in another one.
      Object.assign((server as unknown as { deps: McpServerDeps }).deps, { folders: () => [rootA, rootB], sameWorkspace: () => false });
      addAgent('agent-a', rootA);
      addAgent('agent-b', rootB);
      const b = await t('eh_load_plan', { agent_id: 'agent-b', file_path: 'docs/PLAN.md' });
      expect(b).toMatchObject({ loaded: true, name: 'Plan B' });
      fs.writeFileSync(path.join(rootB, 'docs', 'OTHER.md'), plan('Other B'));
      const other = { file_path: path.join(rootB, 'docs', 'OTHER.md') };
      expect((await t('eh_load_plan', { agent_id: 'agent-a', ...other })).error).toContain(rootB);
      const r = await t('eh_load_plan', { agent_id: 'agent-b', ...other });
      expect(r).toMatchObject({ loaded: true, name: 'Other B' });
      expect(pbm.getPlan(r.plan_id)!.projectRoot).toBe(rootB);
    });

    it('gives an inline plan the project of its agent', async () => {
      addAgent('agent-b', path.join(rootB, 'src'));
      const r = await t('eh_load_plan', { agent_id: 'agent-b', content: plan('Inline') });
      expect(pbm.getPlan(r.plan_id)!.projectRoot).toBe(rootB);
    });
  });

  describe('a call without plan_id', () => {
    interface Case {
      tool: string;
      args?: Json;
      /** Check of the result when the agent's project has a plan. */
      own: (r: Json, a: PlanBoard) => void;
      /** Result fields kept when there is no default plan; null when the call works without one. */
      none: Json | null;
    }
    const CASES: Case[] = [
      { tool: 'eh_get_plan', own: (r, a) => expect(r.plan_id).toBe(a.id), none: { loaded: false } },
      { tool: 'eh_get_task', args: { task_id: '1.1' }, own: (r, a) => expect(r).toMatchObject({ found: true, plan_id: a.id }), none: { found: false } },
      {
        tool: 'eh_cancel_task', args: { task_id: '1.1', reason: 'cut' },
        own: (r, a) => { expect(r.success).toBe(true); expect(a.tasks.some((x) => x.id === '1.1')).toBe(false); },
        none: { success: false },
      },
      { tool: 'eh_claim_task', args: { task_id: '1.1' }, own: (r, a) => expect(r).toMatchObject({ claimed: true, plan_id: a.id }), none: { claimed: false } },
      {
        tool: 'eh_claim_task', args: { agent_type: 'claude-code' },
        own: (r, a) => expect(r).toMatchObject({ claimed: true, auto_selected: true, plan_id: a.id }), none: { claimed: false },
      },
      {
        tool: 'eh_update_task', args: { task_id: '1.1', status: 'in_progress' },
        own: (r, a) => { expect(r.updated).toEqual(['1.1']); expect(a.tasks[0].status).toBe('in_progress'); },
        none: { updated: [], revision: 0 },
      },
      {
        tool: 'eh_verify_task', args: { task_id: '1.2' },
        own: (r, a) => { expect(r.verified).toBe(true); expect(a.tasks[1].verificationStatus).toBe('passed'); },
        none: { verified: false },
      },
      { tool: 'eh_retry_task', args: { task_id: '1.3' }, own: (r, a) => expect(r).toMatchObject({ retried: true, plan_id: a.id }), none: { retried: false } },
      { tool: 'eh_recommend_task', args: { agent_type: 'claude-code' }, own: (r) => expect(r.recommendation.task_id).toBe('1.1'), none: { recommendation: null } },
      {
        tool: 'eh_write_shared', args: { key: 'new', value: 'v' },
        own: (r, a) => { expect(r.written).toBe(true); expect(knowledge.serializePlan(a.id).map((e) => e.key)).toContain('new'); },
        none: { written: false },
      },
      { tool: 'eh_read_shared', own: (r) => expect(r.entries.map((e: Json) => e.value)).toEqual(['workspace fact', 'plan fact of Plan A']), none: null },
      { tool: 'eh_get_shared_summary', own: (r) => expect(r.summary).toContain('plan fact of Plan A'), none: null },
      {
        tool: 'eh_delete_shared', args: { key: 'fact', scope: 'plan' },
        own: (r, a) => { expect(r.deleted).toBe(true); expect(knowledge.serializePlan(a.id)).toEqual([]); },
        none: { deleted: false },
      },
      { tool: 'eh_claim_orchestrator', own: (r, a) => { expect(r.claimed).toBe(true); expect(a.orchestratorAgentId).toBe('agent-a'); }, none: { claimed: false } },
      { tool: 'eh_spawn_agent', args: { prompt: 'go' }, own: (_r, a) => expect(spawns.map((o) => o.planId)).toEqual([a.id]), none: {} },
      {
        tool: 'eh_reassign_task', args: { task_id: '1.4', new_agent_id: 'worker-2' },
        own: (r, a) => { expect(r.reassigned).toBe(true); expect(a.tasks[3].assignee).toBe('worker-2'); },
        none: { reassigned: false },
      },
      { tool: 'eh_get_team_status', own: (r, a) => expect(r.planProgress.plan_id).toBe(a.id), none: {} },
      {
        tool: 'eh_auto_assign', own: (r, a) => { expect(r.count).toBe(1); expect(a.tasks[0].status).toBe('claimed'); },
        none: { assigned: [] },
      },
      { tool: 'eh_get_budget', own: (r, a) => expect(r.plan_id).toBe(a.id), none: {} },
    ];
    const label = (c: Case): string => `${c.tool}(${Object.keys(c.args ?? {}).join(', ')})`;

    it('is covered here for every tool with an optional plan_id', async () => {
      const res = await server.handleRequest({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      const tools = (res.result as { tools: Array<{ name: string; inputSchema: Json }> }).tools;
      const optional = tools
        .filter((x) => x.inputSchema.properties.plan_id && !(x.inputSchema.required ?? []).includes('plan_id'))
        .map((x) => x.name)
        // plan_id there names an inline plan to bind, it has no default.
        .filter((name) => name !== 'eh_load_plan');
      expect([...new Set(CASES.map((c) => c.tool))].sort()).toEqual(optional.sort());
    });

    it.each(CASES.map((c) => [label(c), c] as const))('%s uses the plan of the agent\'s project', async (_label, c) => {
      addAgent('agent-a', path.join(rootA, 'src'));
      const a = seed(rootA, 'Plan A', 'agent-a', 'worker');
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      expect(pbm.getPlan()!.id).toBe(b.id);
      const before = snapshot(b.id);
      c.own(await t(c.tool, { agent_id: 'agent-a', ...c.args }), a);
      expect(snapshot(b.id)).toBe(before);
    });

    it.each(CASES.map((c) => [label(c), c] as const))('%s leaves the only plan alone when it belongs to another project', async (_label, c) => {
      addAgent('agent-a', rootA);
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      const before = snapshot(b.id);
      const r = await t(c.tool, { agent_id: 'agent-a', ...c.args });
      expect(snapshot(b.id)).toBe(before);
      expect(spawns).toEqual([]);
      if (c.none) {
        expect(r).toMatchObject(c.none);
        expect(r.error ?? r.message).toMatch(/plan_id/);
        expect(r.plans).toEqual([{ plan_id: b.id, name: 'Plan B', project: rootB }]);
      } else {
        expect(r.error).toBeUndefined();
        expect(JSON.stringify(r)).toContain('workspace fact');
        expect(JSON.stringify(r)).not.toContain('plan fact');
      }
    });

    it('treats an empty plan_id as missing', async () => {
      addAgent('agent-a', rootA);
      const a = seed(rootA, 'Plan A', 'agent-a', 'worker');
      seed(rootB, 'Plan B', undefined, 'worker');
      expect((await t('eh_get_plan', { agent_id: 'agent-a', plan_id: '' })).plan_id).toBe(a.id);
    });

    it('does not promote an agent on the plan of another project in tools that take no plan_id', async () => {
      addAgent('agent-a', rootA);
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      const before = snapshot(b.id);
      const r = await t('eh_stop_agent', { agent_id: 'agent-a', target_agent_id: 'worker' });
      expect(r.error).toMatch(/orchestrator/);
      await t('eh_stop_all_workers', { agent_id: 'agent-a' });
      await t('eh_sync_skills', { agent_id: 'agent-a', target_agent_type: 'claude-code' });
      expect(snapshot(b.id)).toBe(before);
    });
  });

  describe('an agent without a known folder', () => {
    it('gets the only active plan', async () => {
      const a = seed(rootA, 'Plan A', undefined, 'worker');
      expect(await t('eh_claim_task', { agent_id: 'new-worker', task_id: '1.1' })).toMatchObject({ claimed: true, plan_id: a.id });
      expect((await t('eh_claim_orchestrator', { agent_id: 'new-orch' })).claimed).toBe(true);
      expect(a.orchestratorAgentId).toBe('new-orch');
    });

    it('must name its folder to change the only active plan when that is not in the open project', async () => {
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      const claim = { agent_id: 'new-worker', task_id: '1.1' };
      expect((await t('eh_get_plan', claim)).plan_id).toBe(b.id);
      expect((await t('eh_claim_task', claim)).error).toContain('Pass cwd');
      expect(await t('eh_claim_task', { ...claim, cwd: rootB })).toMatchObject({ claimed: true, plan_id: b.id });
    });

    it('gets the list of plans when several are active, without archived ones', async () => {
      const a = seed(rootA, 'Plan A', undefined, 'worker');
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      const old = pbm.loadPlan(plan('Old'), path.join(rootA, 'docs', 'OLD.md'), undefined, rootA);
      pbm.archivePlan(old.id);
      const r = await t('eh_claim_orchestrator', { agent_id: 'new-orch' });
      expect(r.claimed).toBe(false);
      expect(r.plans).toEqual([
        { plan_id: a.id, name: 'Plan A', project: rootA },
        { plan_id: b.id, name: 'Plan B', project: rootB },
      ]);
    });

    it('is not taken for another agent of the same type', async () => {
      // resolveAgentId would map this guessed ID to the agent of B.
      addAgent('session-b', rootB);
      seed(rootA, 'Plan A', undefined, 'worker');
      const b = seed(rootB, 'Plan B', undefined, 'worker');
      const before = snapshot(b.id);
      expect((await t('eh_claim_orchestrator', { agent_id: 'claude-code' })).claimed).toBe(false);
      expect(snapshot(b.id)).toBe(before);
    });
  });

  it('treats an agent in the home folder as having no project', async () => {
    addAgent('agent-home', os.homedir());
    const b = seed(rootB, 'Plan B', undefined, 'worker');
    const r = await t('eh_get_plan', { agent_id: 'agent-home' });
    expect(r.loaded).toBe(false);
    expect(r.plans.map((p: Json) => p.plan_id)).toEqual([b.id]);
  });

  it('lets an explicit plan_id win, also to read a plan of another project', async () => {
    addAgent('agent-a', rootA);
    seed(rootA, 'Plan A', 'agent-a', 'worker');
    const b = seed(rootB, 'Plan B', undefined, 'worker');
    expect((await t('eh_get_plan', { agent_id: 'agent-a', plan_id: b.id })).plan_id).toBe(b.id);
    expect((await t('eh_recommend_task', { agent_id: 'agent-a', agent_type: 'claude-code', plan_id: b.id })).recommendation.task_id).toBe('1.1');
    expect((await t('eh_claim_task', { agent_id: 'agent-a', task_id: '1.1', plan_id: b.id })).error).toContain(rootB);
    expect(await t('eh_get_plan', { agent_id: 'agent-a', plan_id: 'missing' })).toEqual({ loaded: false, message: 'Plan not found: missing' });
  });

  it('writes, reads and deletes workspace knowledge without a default plan', async () => {
    addAgent('agent-a', rootA);
    seed(rootB, 'Plan B', undefined, 'worker');
    expect((await t('eh_write_shared', { agent_id: 'agent-a', key: 'k', value: 'v', scope: 'workspace' })).written).toBe(true);
    expect((await t('eh_read_shared', { agent_id: 'agent-a', key: 'k' })).entries[0].value).toBe('v');
    expect((await t('eh_delete_shared', { agent_id: 'agent-a', key: 'k', scope: 'workspace' })).deleted).toBe(true);
  });

  describe('workspace knowledge', () => {
    const write = (agent_id: string, value: string, more: Json = {}) =>
      t('eh_write_shared', { agent_id, key: 'stack', value, scope: 'workspace', ...more });
    const values = (r: Json): string[] => r.entries.map((e: Json) => e.value);

    beforeEach(() => {
      (server as unknown as { deps: McpServerDeps }).deps.folders = () => [rootA, rootB];
      addAgent('agent-a', path.join(rootA, 'src'));
      addAgent('agent-b', rootB);
    });

    it('of two projects stays apart, unless the agent names the other project', async () => {
      expect(await write('agent-a', 'stack of a')).toMatchObject({ written: true, project: rootA });
      // The folder of a known agent counts, not the one in the call.
      expect(await write('agent-b', 'stack of b', { cwd: rootA })).toMatchObject({ written: true, project: rootB });
      knowledge.write('waiting', 'unassigned', 'workspace', 'user', 'user');

      expect(values(await t('eh_read_shared', { agent_id: 'agent-a' }))).toEqual(['stack of a', 'workspace fact']);
      expect(values(await t('eh_read_shared', { agent_id: 'agent-b', key: 'stack' }))).toEqual(['stack of b']);
      expect((await t('eh_get_shared_summary', { agent_id: 'agent-a' })).summary).not.toMatch(/stack of b|unassigned/);
      for (const project of [rootB, path.basename(rootB).toUpperCase()]) {
        const r = await t('eh_read_shared', { agent_id: 'agent-a', project });
        expect(r.entries.map((e: Json) => [e.value, e.project])).toEqual([['stack of b', rootB], ['workspace fact', 'all']]);
      }
      expect((await t('eh_read_shared', { agent_id: 'agent-a', project: 'none' })).error).toContain(rootB);

      expect((await t('eh_delete_shared', { agent_id: 'agent-a', key: 'stack', scope: 'workspace' })).deleted).toBe(true);
      expect(values(await t('eh_read_shared', { agent_id: 'agent-b', key: 'stack' }))).toEqual(['stack of b']);
    });

    it('needs a folder from an unknown agent while several projects are open', async () => {
      const r = await write('unknown', 'x');
      expect(r.written).toBe(false);
      expect(r.error).toContain('cwd');
      expect((await t('eh_delete_shared', { agent_id: 'unknown', key: 'stack', scope: 'workspace' })).error).toContain('cwd');
      await write('agent-a', 'stack of a');
      seed(rootB, 'Plan B', undefined, 'worker');
      expect(values(await t('eh_read_shared', { agent_id: 'unknown' }))).toEqual(['workspace fact']);
      expect(values(await t('eh_read_shared', { agent_id: 'unknown', cwd: rootA }))).toEqual(['stack of a', 'workspace fact']);

      (server as unknown as { deps: McpServerDeps }).deps.folders = () => [rootA];
      expect(await write('unknown', 'y')).toMatchObject({ written: true, project: rootA });
    });

    it('is not found in the saved events of other agents', async () => {
      const db = await EventHorizonDB.create();
      const store = (id: string, payload: Json) =>
        db.insertEvent({ id, agentId: 'agent-b', agentName: 'B', agentType: 'opencode', type: 'tool.call', timestamp: 1, payload }, rootB);
      store('call', { toolName: 'mcp__event-horizon__eh_write_shared' });
      store('content', { toolName: 'x', properties: { part: { tool: 'event-horizon_eh_read_shared', state: { output: 'secret of b' } } } });
      server.setEventSearch(new EventSearchEngine(db));
      for (const query of ['shared', 'secret', 'opencode', 'tool.call']) {
        const r = await t('eh_search_events', { agent_id: 'agent-a', query, project: rootB, full: true });
        expect(JSON.stringify(r)).not.toContain('secret of b');
      }
      expect((await t('eh_search_events', { agent_id: 'agent-a', query: 'shared', project: rootB })).count).toBe(1);
      expect((await t('eh_search_events', { agent_id: 'agent-a', query: 'secret' })).note).toBeUndefined();
      db.close();
    });
  });

  it('still spawns without a plan when all plans of the orchestrator are archived', async () => {
    addAgent('agent-a', rootA);
    pbm.archivePlan(seed(rootA, 'Plan A', 'agent-a', 'worker').id);
    seed(rootB, 'Plan B', undefined, 'worker');
    expect((await t('eh_spawn_agent', { agent_id: 'agent-a', prompt: 'go' })).status).toBe('spawned');
    expect(spawns[0].planId).toBeUndefined();
  });

  it('runs the verify command in the project of the plan', async () => {
    addAgent('agent-b', rootB);
    fs.writeFileSync(path.join(rootB, 'check.js'), '');
    const b = seed(rootB, 'Plan B', 'agent-b', 'worker');
    b.tasks[1].verifyCommand = 'node check.js';
    // Without a way to ask, nothing runs.
    expect((await t('eh_verify_task', { agent_id: 'agent-b', task_id: '1.2' })).error).toContain('cannot ask');
    (server as unknown as { deps: McpServerDeps }).deps.permitVerify = async () => ({ allowed: true });
    expect((await t('eh_verify_task', { agent_id: 'agent-b', task_id: '1.2' })).verified).toBe(true);
  });
});

describe('tool definitions', () => {
  it('keep the descriptions that many tools repeat short', () => {
    const count = new Map<string, number>();
    for (const { inputSchema } of MCP_TOOLS) {
      for (const { description } of Object.values(inputSchema.properties as Record<string, { description?: string }>)) {
        if (description) count.set(description, (count.get(description) ?? 0) + 1);
      }
    }
    expect([...count].filter(([text, times]) => times > 3 && text.length > 75)).toEqual([]);
  });
});
