/**
 * Webview provider for the universe panel (editor area) and sidebar launcher.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fsp from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { runSetupClaudeCodeHooks, isClaudeCodeHooksInstalled, removeClaudeCodeHooks, registerMcpServer, unregisterMcpServer } from './setupHooks.js';
import { runSetupOpenCodeHooks, isOpenCodeHooksInstalled, removeOpenCodeHooks, registerOpenCodeMcpServer, unregisterOpenCodeMcpServer } from './setupOpenCodeHooks.js';
import { runSetupCopilotHooks, isCopilotHooksInstalled, removeCopilotHooks, registerCopilotMcpServer, unregisterCopilotMcpServer } from './setupCopilotHooks.js';
import { setupCursorHooks, isCursorHooksInstalled, removeCursorHooks, registerCursorMcpServer, unregisterCursorMcpServer } from './setupCursorHooks.js';
import type { SkillInfo } from './skillScanner.js';
import { EventSearchEngine } from './eventSearch.js';
import { commandDocument } from './verifyCommand.js';
import { mustAskBeforeVerify, setAskBeforeVerify } from './verifyQuestion.js';
import type { AccessReason, ConnectedAgent } from './agentAccess.js';
import { takeBackApproval } from './verifyApprovals.js';
import { listClients, removeClient, setAskAboutClients } from './mcpClients.js';
import type { HostManagers, HostServices } from './hostServices.js';
import type { PlanBoard } from './planBoard.js';
import type { RoleDefinition } from './roleManager.js';
import type { WebviewPayload } from './session/protocol.js';
import { combineMedals, combineSingularity, readMedals, type OpenTab, type SharedMessage, type TabMessage, type WebviewBus } from './session/webviewBus.js';
import { GraphQueryEngine } from './projectGraph/queryEngine.js';
import { isRecommendationAction } from '@event-horizon/core';
import { dispatchRecommendationAction } from './recommendationActions.js';
import { buildFileDigest } from './knowledgeDigest.js';
import { ALL_PROJECTS, UNASSIGNED } from './knowledgeStore.js';
import { sameRoot } from './projectRoot.js';
import type { GraphEdge, GraphNode, GraphNodeType, GraphTag, ProjectGraphStore } from './projectGraph/index.js';

// ── Marketplace search ───────────────────────────────────────────────────────

async function handleMarketplaceSearch(
  show: (message: TabMessage) => void,
  marketplaceUrl: string,
  query: string,
): Promise<void> {
  const SEARCH_TIMEOUT_MS = 8000;
  try {
    if (marketplaceUrl.includes('skillhub.club')) {
      const searchUrl = `https://www.skillhub.club/api/skills/search?q=${encodeURIComponent(query)}&limit=20`;
      const response = await fetch(searchUrl, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { skills?: Array<{ name?: string; description?: string; author?: string; slug?: string }> };
      const results = (data.skills ?? []).map((s: { name?: string; description?: string; author?: string; slug?: string }) => ({
        name: s.name ?? 'Unknown',
        description: s.description ?? '',
        author: s.author ?? 'Unknown',
        url: `https://www.skillhub.club/skills/${s.slug ?? s.name ?? ''}`,
        source: 'SkillHub',
      }));
      show({ type: 'marketplace-search-results', results, source: marketplaceUrl });
    } else {
      const searchUrl = `${marketplaceUrl.replace(/\/$/, '')}/api/search?q=${encodeURIComponent(query)}`;
      const response = await fetch(searchUrl, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { results?: Array<{ name?: string; description?: string; author?: string; url?: string }> };
      const results = (data.results ?? []).map((s: { name?: string; description?: string; author?: string; url?: string }) => ({
        name: s.name ?? 'Unknown',
        description: s.description ?? '',
        author: s.author ?? 'Unknown',
        url: s.url ?? marketplaceUrl,
        source: new URL(marketplaceUrl).hostname,
      }));
      show({ type: 'marketplace-search-results', results, source: marketplaceUrl });
    }
  } catch (err) {
    const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
    show({ type: 'marketplace-search-error', source: marketplaceUrl, reason: isTimeout ? 'timeout' : 'error' });
  }
}

// ── Skill helpers ────────────────────────────────────────────────────────────

async function handleCreateSkill(msg: Record<string, unknown>): Promise<void> {
  const name = msg.name as string;
  const scope = msg.scope as string;
  const category = (msg.category as string) || '';
  if (!name || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name)) {
    void vscode.window.showErrorMessage('Invalid skill name.');
    return;
  }
  if (category && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(category)) {
    void vscode.window.showErrorMessage('Invalid category name — use kebab-case.');
    return;
  }

  const lines: string[] = ['---'];
  lines.push(`name: ${name}`);
  if (msg.description) lines.push(`description: "${msg.description}"`);
  lines.push(`user-invocable: ${msg.userInvocable !== false}`);
  if (msg.disableModelInvocation === true) lines.push('disable-model-invocation: true');
  if (msg.argumentHint) lines.push(`argument-hint: "${msg.argumentHint}"`);
  lines.push('---');
  lines.push('');
  lines.push('<!-- Write your skill instructions here -->');
  lines.push('');
  const content = lines.join('\n');

  let skillsBase: string;
  if (scope === 'personal') {
    skillsBase = path.join(os.homedir(), '.claude', 'skills');
  } else {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!wsFolder) {
      void vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }
    skillsBase = path.join(wsFolder, '.claude', 'skills');
  }
  const targetDir = category
    ? path.join(skillsBase, category, name)
    : path.join(skillsBase, name);

  const filePath = path.join(targetDir, 'SKILL.md');
  try {
    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.writeFile(filePath, content, 'utf8');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage(`Skill "${name}" created at ${filePath}`);
  } catch (err) {
    void vscode.window.showErrorMessage(`Failed to create skill: ${err}`);
  }
}

async function handleMoveSkill(filePath: string, _newCategory: string): Promise<void> {
  const skillDir = path.dirname(filePath);
  const skillName = path.basename(skillDir);

  const normalized = filePath.split('\\').join('/');
  const parts = normalized.split('/');
  const skillsIdx = parts.lastIndexOf('skills');
  if (skillsIdx < 0) {
    void vscode.window.showErrorMessage('Cannot determine skills root directory.');
    return;
  }
  const skillsRoot = parts.slice(0, skillsIdx + 1).join(path.sep);
  const parentDir = path.dirname(skillDir);
  const newDir = path.join(skillsRoot, skillName);

  if (path.resolve(newDir) === path.resolve(skillDir)) {
    void vscode.window.showInformationMessage(`Skill "${skillName}" is already at the root.`);
    return;
  }

  try {
    await fsp.rename(skillDir, newDir);
    try {
      const remaining = await fsp.readdir(parentDir);
      if (remaining.length === 0 && path.resolve(parentDir) !== path.resolve(skillsRoot)) {
        await fsp.rmdir(parentDir);
      }
    } catch { /* ignore */ }
    void vscode.window.showInformationMessage(
      `Skill "${skillName}" moved to root. Use metadata.category in SKILL.md for categorization.`,
    );
  } catch (err) {
    void vscode.window.showErrorMessage(`Failed to move skill: ${err}`);
  }
}

async function handleDuplicateSkill(filePath: string, newName: string): Promise<void> {
  if (!newName || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(newName)) {
    void vscode.window.showErrorMessage('Invalid skill name — use kebab-case (e.g. my-skill-copy).');
    return;
  }

  const skillDir = path.dirname(filePath);
  const parentDir = path.dirname(skillDir);

  let content: string;
  try {
    content = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    void vscode.window.showErrorMessage(`Failed to read source skill: ${err}`);
    return;
  }

  content = content.replace(/^(name:\s*).+$/m, `$1${newName}`);

  const newDir = path.join(parentDir, newName);
  const newFilePath = path.join(newDir, 'SKILL.md');

  try {
    await fsp.mkdir(newDir, { recursive: true });
    await fsp.writeFile(newFilePath, content, 'utf8');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(newFilePath));
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage(`Skill "${newName}" duplicated from "${path.basename(skillDir)}".`);
  } catch (err) {
    void vscode.window.showErrorMessage(`Failed to duplicate skill: ${err}`);
  }
}

// ── Connected agents ─────────────────────────────────────────────────────

async function getConnectedAgentTypes(): Promise<string[]> {
  const types: string[] = [];
  if (await isClaudeCodeHooksInstalled()) types.push('claude-code');
  if (await isOpenCodeHooksInstalled()) types.push('opencode');
  if (await isCopilotHooksInstalled()) types.push('copilot');
  if (await isCursorHooksInstalled()) types.push('cursor');
  return types;
}

// ── VS Code native settings helpers ─────────────────────────────────────────

/** Agent type keys used in VS Code settings (camelCase) → store keys (kebab-case). */
const AGENT_CONFIG_MAP: Record<string, string> = {
  claudeCode: 'claude-code',
  copilot: 'copilot',
  opencode: 'opencode',
  cursor: 'cursor',
  unknown: 'unknown',
};

/** Read the current VS Code configuration and return the settings objects. */
function readVscodeConfig(): {
  settings: Record<string, { color: string; sizeMult: number }>;
  achievementsEnabled: boolean;
  animationSpeed: number;
  fileLockingEnabled: boolean;
  worktreeIsolation: boolean;
  askBeforeVerify: boolean;
  viewMode: 'universe' | 'operations';
  planShowAllColumns: boolean;
  fontSize: 'small' | 'default' | 'large';
} {
  const cfg = vscode.workspace.getConfiguration('eventHorizon');
  const settings: Record<string, { color: string; sizeMult: number }> = {};
  for (const [cfgKey, storeKey] of Object.entries(AGENT_CONFIG_MAP)) {
    settings[storeKey] = {
      color: cfg.get<string>(`agentColors.${cfgKey}`, '#aaccff'),
      sizeMult: cfg.get<number>(`agentSizes.${cfgKey}`, 1.0),
    };
  }
  return {
    settings,
    achievementsEnabled: cfg.get<boolean>('achievementsEnabled', true),
    animationSpeed: cfg.get<number>('animationSpeed', 1.0),
    fileLockingEnabled: cfg.get<boolean>('fileLockingEnabled', false),
    worktreeIsolation: cfg.get<boolean>('worktreeIsolation', false),
    askBeforeVerify: mustAskBeforeVerify(),
    viewMode: cfg.get<'universe' | 'operations'>('defaultView', 'universe'),
    planShowAllColumns: cfg.get<boolean>('planShowAllColumns', false),
    fontSize: cfg.get<'small' | 'default' | 'large'>('fontSize', 'default'),
  };
}

/** Write settings back to VS Code configuration (user-level). */
async function writeVscodeConfig(msg: {
  settings?: Record<string, { color: string; sizeMult: number }>;
  achievementsEnabled?: boolean;
  animationSpeed?: number;
  fileLockingEnabled?: boolean;
  worktreeIsolation?: boolean;
  askBeforeVerify?: boolean;
  viewMode?: 'universe' | 'operations';
  planShowAllColumns?: boolean;
  fontSize?: 'small' | 'default' | 'large';
}): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('eventHorizon');
  if (msg.achievementsEnabled !== undefined) {
    await cfg.update('achievementsEnabled', msg.achievementsEnabled, vscode.ConfigurationTarget.Global);
  }
  if (msg.animationSpeed !== undefined) {
    await cfg.update('animationSpeed', msg.animationSpeed, vscode.ConfigurationTarget.Global);
  }
  if (msg.fileLockingEnabled !== undefined) {
    await cfg.update('fileLockingEnabled', msg.fileLockingEnabled, vscode.ConfigurationTarget.Global);
  }
  if (msg.worktreeIsolation !== undefined) {
    await cfg.update('worktreeIsolation', msg.worktreeIsolation, vscode.ConfigurationTarget.Global);
  }
  if (typeof msg.askBeforeVerify === 'boolean') await setAskBeforeVerify(msg.askBeforeVerify);
  if (msg.viewMode !== undefined) {
    await cfg.update('defaultView', msg.viewMode, vscode.ConfigurationTarget.Global);
  }
  if (msg.planShowAllColumns !== undefined) {
    await cfg.update('planShowAllColumns', msg.planShowAllColumns, vscode.ConfigurationTarget.Global);
  }
  if (msg.fontSize !== undefined) {
    await cfg.update('fontSize', msg.fontSize, vscode.ConfigurationTarget.Global);
  }
  if (msg.settings) {
    for (const [cfgKey, storeKey] of Object.entries(AGENT_CONFIG_MAP)) {
      const v = msg.settings[storeKey];
      if (v) {
        await cfg.update(`agentColors.${cfgKey}`, v.color, vscode.ConfigurationTarget.Global);
        await cfg.update(`agentSizes.${cfgKey}`, v.sizeMult, vscode.ConfigurationTarget.Global);
      }
    }
  }
}

// ── Shared content ───────────────────────────────────────────────────────────

/** A plan as the tab shows it. */
function planView(board: PlanBoard) {
  return {
    loaded: true as const,
    id: board.id,
    name: board.name,
    status: board.status,
    sourceFile: board.sourceFile,
    lastUpdatedAt: board.lastUpdatedAt,
    strategy: board.strategy,
    maxBudgetUsd: board.maxBudgetUsd,
    tasks: board.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      assignee: t.assigneeName ?? t.assignee,
      assigneeId: t.assignee,
      blockedBy: t.blockedBy,
      notes: t.notes,
      role: t.role,
      retryCount: t.retryCount ?? 0,
      failedReason: t.failedReason ?? null,
      acceptanceCriteria: t.acceptanceCriteria ?? null,
      verifyCommand: t.verifyCommand ?? null,
      complexity: t.complexity ?? null,
      modelTier: t.modelTier ?? null,
      verificationStatus: t.verificationStatus ?? null,
    })),
  };
}

function graphStats(root: string | null, store: ProjectGraphStore | null): SharedMessage {
  const stats = store?.getStats() ?? { nodeCount: 0, edgeCount: 0, fileCount: 0 };
  return {
    type: 'graph-stats-update',
    stats: { ...stats, ...(stats.fileCount > 0 && { lastBuildAt: Date.now() }), workspaceOpen: root !== null },
  };
}

function browseGraph(store: ProjectGraphStore, message: WebviewPayload, page: number, pageSize: number) {
  const filter = (message.filter as { type?: string; tag?: string; search?: string }) ?? {};
  let nodes: GraphNode[];
  let total: number;
  let matchIds: string[] | undefined;
  if (filter.search) {
    // Search path: return matches PLUS their 1-hop neighbours so
    // the user sees the full local context of a query, not just
    // isolated dots. Total budget = pageSize (200), prioritising
    // matches first; neighbours fill the remaining budget by
    // edge-degree so the most-connected adjacent nodes win.
    const allMatches = store.searchNodes(filter.search, {
      type: filter.type as GraphNodeType | undefined,
      tag: filter.tag as GraphTag | undefined,
    });
    total = allMatches.length;
    const matchSlice = allMatches.slice(0, pageSize);
    matchIds = matchSlice.map((n) => n.id);
    const matchSet = new Set(matchIds);

    // Collect 1-hop neighbours via getEdges (both directions).
    const neighborDegree = new Map<string, number>();
    for (const m of matchSlice) {
      const outE = store.getEdges({ sourceId: m.id });
      for (const e of outE) {
        if (matchSet.has(e.targetId)) continue;
        neighborDegree.set(e.targetId, (neighborDegree.get(e.targetId) ?? 0) + 1);
      }
      const inE = store.getEdges({ targetId: m.id });
      for (const e of inE) {
        if (matchSet.has(e.sourceId)) continue;
        neighborDegree.set(e.sourceId, (neighborDegree.get(e.sourceId) ?? 0) + 1);
      }
    }

    // Rank neighbours by how many matches they connect to, then
    // fill the remaining budget.
    const remaining = Math.max(0, pageSize - matchSlice.length);
    const rankedNeighborIds = Array.from(neighborDegree.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, remaining)
      .map(([id]) => id);
    const neighborNodes: GraphNode[] = [];
    for (const id of rankedNeighborIds) {
      const n = store.getNodeById(id);
      if (n) neighborNodes.push(n);
    }
    nodes = [...matchSlice, ...neighborNodes];
  } else if (!filter.type) {
    // No specific type filter: build a quota table from the
    // ACTUAL type distribution in the DB so the sampling fits
    // any project shape. A docs-only project gets mostly docs;
    // a code-heavy project gets mostly code. Algorithm:
    //   1. Count nodes per type (live SQL group-by)
    //   2. raw quota = pageSize × (typeCount / totalCount)
    //   3. Apply a min floor of 5 per type that has ≥5 nodes —
    //      so even a tiny minority type still surfaces a few
    //      representatives instead of being squeezed to zero
    //      by the dominant type
    //   4. Renormalise so quotas sum to pageSize
    //   5. For each type, listNodes top-by-degree of that quota
    //   6. Spill leftover budget to most-prevalent types
    //      (some types may have fewer rows than their quota)
    const counts = store.countByType({ tag: filter.tag as GraphTag | undefined });
    const totalAcrossTypes = Array.from(counts.values()).reduce((a, b) => a + b, 0);

    let quotas = new Map<GraphNodeType, number>();
    if (totalAcrossTypes === 0) {
      quotas = new Map();
    } else {
      const FLOOR = 5;
      // Pass A: raw proportional quotas with floor applied.
      for (const [type, count] of counts) {
        if (count <= 0) continue;
        const raw = pageSize * (count / totalAcrossTypes);
        const floored = count >= FLOOR ? Math.max(FLOOR, raw) : Math.min(count, raw);
        quotas.set(type, Math.min(count, Math.round(floored)));
      }
      // Pass B: renormalise to sum to pageSize. If quotas sum
      // exceeds budget (because of floors stacking up), trim
      // proportionally from the largest. If under, top up the
      // dominant type.
      let sum = Array.from(quotas.values()).reduce((a, b) => a + b, 0);
      if (sum > pageSize) {
        // Sort largest-quota first; trim from those until sum fits.
        const ranked = Array.from(quotas.entries()).sort((a, b) => b[1] - a[1]);
        let over = sum - pageSize;
        for (const [type] of ranked) {
          if (over <= 0) break;
          const cur = quotas.get(type)!;
          // Don't trim below the floor (5) unless we have to.
          const minKeep = Math.min(cur, 5);
          const trimmable = cur - minKeep;
          const take = Math.min(trimmable, over);
          quotas.set(type, cur - take);
          over -= take;
        }
        // If still over (every type at floor), trim flat.
        if (over > 0) {
          for (const [type] of ranked) {
            if (over <= 0) break;
            const cur = quotas.get(type)!;
            if (cur > 1) {
              const take = Math.min(cur - 1, over);
              quotas.set(type, cur - take);
              over -= take;
            }
          }
        }
      } else if (sum < pageSize) {
        // Top up: give the surplus to the type with the most
        // rows in the DB (most likely to have unallocated nodes).
        const ranked = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
        let under = pageSize - sum;
        for (const [type, count] of ranked) {
          if (under <= 0) break;
          const cur = quotas.get(type) ?? 0;
          const room = count - cur;
          const give = Math.min(room, under);
          quotas.set(type, cur + give);
          under -= give;
        }
      }
      sum = Array.from(quotas.values()).reduce((a, b) => a + b, 0);
      void sum;
    }

    const collected: GraphNode[] = [];
    const idsSeen = new Set<string>();
    for (const [type, slot] of quotas) {
      if (slot <= 0) continue;
      const r = store.listNodes({
        type,
        tag: filter.tag as GraphTag | undefined,
        offset: 0,
        limit: slot,
      });
      for (const n of r.nodes) {
        if (idsSeen.has(n.id)) continue;
        collected.push(n);
        idsSeen.add(n.id);
      }
    }
    // Final spill: if we got fewer than pageSize (a type had less
    // than its quota), pull the rest from the global top-by-degree
    // list so we always fill the budget when the graph allows.
    if (collected.length < pageSize) {
      const fillR = store.listNodes({
        tag: filter.tag as GraphTag | undefined,
        offset: 0,
        limit: pageSize,
      });
      for (const n of fillR.nodes) {
        if (collected.length >= pageSize) break;
        if (idsSeen.has(n.id)) continue;
        collected.push(n);
        idsSeen.add(n.id);
      }
    }
    nodes = collected;
    total = totalAcrossTypes;
  } else {
    const result = store.listNodes({
      type: filter.type as GraphNodeType | undefined,
      tag: filter.tag as GraphTag | undefined,
      offset: page * pageSize,
      limit: pageSize,
    });
    nodes = result.nodes;
    total = result.total;
  }
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges: GraphEdge[] = [];
  for (const node of nodes) {
    const outEdges = store.getEdges({ sourceId: node.id });
    for (const edge of outEdges) {
      if (nodeIds.has(edge.targetId)) edges.push(edge);
    }
  }
  return { nodes, edges, total, matchIds };
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

function readRole(value: unknown): Omit<RoleDefinition, 'builtIn'> | null {
  const { id, name, description, instructions, skills } = (value ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof description !== 'string' || typeof instructions !== 'string') return null;
  if (!Array.isArray(skills) || !skills.every((s): s is string => typeof s === 'string')) return null;
  return { id, name, description, instructions, skills };
}

/** Writes the MCP entry of an agent, with its key if it has one. */
const WRITE_ACCESS: Record<ConnectedAgent, (reason: AccessReason) => Promise<void>> = {
  'claude-code': registerMcpServer,
  opencode: registerOpenCodeMcpServer,
  copilot: registerCopilotMcpServer,
  cursor: registerCursorMcpServer,
};

/**
 * Serves the tabs of all windows from this window's managers: publishes their
 * changes and runs the actions on them. The bus leaves it idle in a replica.
 */
export function serveTabs(
  bus: WebviewBus,
  managers: HostManagers,
  services: Pick<HostServices, 'database' | 'databaseProblem' | 'periodicUpdates' | 'graphs' | 'projectOfWindow' | 'projectRootFor' | 'openProjects' | 'onProjectsChange'>,
): void {
  const { agents, metrics, costs, plans, roles, profiles, knowledge, workers, medals, singularity, verifyApprovals, mcpClients } = managers;

  // ── Content ──

  const knowledgeUpdate = (planId = plans.getPlan()?.id): SharedMessage => {
    const { workspace, plan } = knowledge.getAllEntries(planId);
    return { type: 'knowledge-update', workspace, plan };
  };

  const plansUpdate = (activePlan: ReturnType<typeof planView> | { loaded: false } | undefined): SharedMessage => ({
    type: 'plans-update',
    plans: plans.getAllPlans().map((p) => ({
      id: p.id, name: p.name, status: p.status,
      totalTasks: p.tasks.length,
      doneTasks: p.tasks.filter((t) => t.status === 'done').length,
      lastUpdatedAt: p.lastUpdatedAt,
    })),
    activePlan,
  });

  const orchestratorUpdate = (): SharedMessage => {
    const orchestratorAgentIds: Record<string, boolean> = {};
    for (const p of plans.getAllPlans()) {
      if (p.orchestratorAgentId && p.status === 'active') orchestratorAgentIds[p.orchestratorAgentId] = true;
    }
    return { type: 'orchestrator-update', orchestratorAgentIds, orchestratorMap: plans.getOrchestratorMap() };
  };

  const rolesUpdate = (): SharedMessage => ({
    type: 'roles-update',
    roles: roles.getAllRoles(),
    assignments: roles.getAllAssignments(),
    profiles: profiles.getAllProfiles(),
    // Agents get roles when they are spawned, or claim them through a tool.
    agentRoleMap: { ...roles.getAgentIdToRoleMap(), ...workers.getAgentRoleMap() },
  });

  const approvalsUpdate = (): SharedMessage => ({
    type: 'verify-approvals-update',
    approvals: verifyApprovals.get().always.map(({ project, command }) => ({ project, command, shown: commandDocument(command) })),
  });
  verifyApprovals.onChange(() => bus.publish(approvalsUpdate()));

  const clientsUpdate = (): SharedMessage => ({ type: 'mcp-clients-update', clients: listClients(mcpClients), ask: mcpClients.get().ask });
  mcpClients.onChange(() => bus.publish(clientsUpdate()));

  const connectedAgents = async (): Promise<SharedMessage> => ({ type: 'connected-agents', agentTypes: await getConnectedAgentTypes() });

  /**
   * Recent events for the log of a new tab, and sessions of agents that may
   * still be alive. Few, because the tab replays them all at once.
   */
  function eventHistory(): SharedMessage | null {
    try {
      const since = Date.now() - 10 * 60 * 1000;
      const events = services.database?.queryEvents({ since, limit: 200 }) ?? [];
      const sessions = (services.database?.getSessions(since).slice(0, 50) ?? [])
        .map((session) => ({ ...session, cwd: services.projectRootFor(session.cwd ?? undefined) }));
      return events.length > 0 || sessions.length > 0 ? { type: 'event-history', events, sessions } : null;
    } catch {
      return null; // the tab works without it
    }
  }

  /** All shared content. With `refresh` it also clears what no longer exists, and leaves out what the tab would add again. */
  function sendAll({ windowId, planId }: OpenTab, refresh: boolean): void {
    const reply = (message: SharedMessage): void => bus.replyTo(windowId, message);
    void connectedAgents().then(reply);

    const known = agents.getAllAgents().map((agent) => ({ ...agent, cwd: services.projectRootFor(agent.cwd) }));
    if (known.length > 0 || refresh) reply({ type: 'init-state', agents: known, metrics: metrics.getAllMetrics() });
    // The ledger includes agents that are gone, which the metrics no longer contain.
    reply({ type: 'cost-totals', totalUsd: costs.grandTotal(), byAgent: Object.fromEntries(costs.ledger.allTotals()) });
    sendGraph(windowId, refresh).catch(graphFailed);
    const history = refresh ? null : eventHistory();
    if (history) reply(history);

    // Also without any medal: the tab counts achievements only after this message.
    reply({ type: 'init-medals', ...medals.get() });
    const stats = singularity.get();
    if (stats) reply({ type: 'init-singularity', stats });

    reply(knowledgeUpdate(planId));
    sendProjects(windowId).catch(projectsFailed);
    reply(orchestratorUpdate());
    reply(rolesUpdate());
    reply(approvalsUpdate());
    reply(clientsUpdate());
    const all = plans.getAllPlans();
    const shown = (planId && plans.getPlan(planId)) || all.find((p) => p.status === 'active') || all[0];
    if (shown) reply(plansUpdate(planView(shown)));
    else if (refresh) reply(plansUpdate({ loaded: false }));
    services.periodicUpdates().forEach(reply);
  }

  /** What the tab of each window was last told to show. */
  const shownGraphs = new Map<string, { root: string | null; exists: boolean }>();

  async function graphOf(windowId: string): Promise<{ root: string | null; store: ProjectGraphStore | null }> {
    const root = await services.projectOfWindow(windowId);
    return { root, store: root ? await services.graphs.attachIfExists(root) : null };
  }

  /** Statistics of the graph, and the request to load it: with `reload` always, else if there is one. */
  async function sendGraph(windowId: string, reload: boolean): Promise<void> {
    const root = await services.projectOfWindow(windowId);
    const shown = { root, exists: false };
    shownGraphs.set(windowId, shown);
    const store = root ? await services.graphs.attachIfExists(root) : null;
    shown.exists = store !== null;
    bus.replyTo(windowId, graphStats(root, store));
    if (store || reload) bus.replyTo(windowId, { type: 'graph-data-changed' });
  }

  /** What the Knowledge tab offers to filter by and to assign to. */
  async function sendProjects(windowId: string): Promise<void> {
    const [current, projects] = await Promise.all([services.projectOfWindow(windowId), services.openProjects()]);
    bus.replyTo(windowId, { type: 'knowledge-projects', current, projects });
  }

  const projectsFailed = (err: unknown): void => console.warn('[Event Horizon] Could not list the open projects:', err);

  // ── Changes ──

  const postKnowledge = (): void => bus.publishEach((tab) => knowledgeUpdate(tab.planId));
  knowledge.onChange(postKnowledge);

  /** Last orchestrators published, to leave out repeats. */
  let lastOrchestrators: string | null = null;
  const prevPlanStatuses = new Map<string, string>();
  plans.onChange((_boards, changedPlanId) => {
    if (!bus.isOpen) return;
    // Null for a deleted plan.
    const changed = changedPlanId ? plans.getPlan(changedPlanId) : null;
    bus.publish(plansUpdate(changed ? planView(changed) : undefined));

    // The Knowledge tab shows entries of the selected plan, which may be another one now.
    postKnowledge();

    if (changed) {
      const orchestrator = changed.orchestratorAgentId;
      if (changed.status === 'completed' && prevPlanStatuses.get(changed.id) !== 'completed' && orchestrator) {
        const assignees = changed.tasks.flatMap((t) => (t.assignee && t.assignee !== orchestrator ? [t.assignee] : []));
        bus.publish({ type: 'plan-completed', orchestratorAgentId: orchestrator, workerAgentIds: [...new Set(assignees)] });
      }
      prevPlanStatuses.set(changed.id, changed.status);
    }

    const orchestrators = orchestratorUpdate();
    const orchestratorsText = JSON.stringify(orchestrators);
    if (orchestratorsText !== lastOrchestrators) {
      lastOrchestrators = orchestratorsText;
      bus.publish(orchestrators);
    }
  });

  const postRoles = (): void => { if (bus.isOpen) bus.publish(rolesUpdate()); };
  roles.onChange(postRoles);
  workers.onChange(postRoles);

  const graphFailed = (err: unknown): void => console.warn('[Event Horizon] Could not show the project graph:', err);

  function forEachTab(run: (windowId: string) => void): void {
    bus.publishEach(({ windowId }) => {
      run(windowId);
      return null;
    });
  }

  services.graphs.onDataChange((root) => forEachTab((windowId) => {
    const shown = shownGraphs.get(windowId)?.root;
    if (shown && sameRoot(shown, root)) sendGraph(windowId, true).catch(graphFailed);
  }));

  services.onProjectsChange(() => forEachTab((windowId) => {
    sendProjects(windowId).catch(projectsFailed);
    const shown = shownGraphs.get(windowId);
    if (!shown) return; // its first content is on the way
    graphOf(windowId).then(({ root, store }) => {
      // Most changes are those of other windows.
      if (root !== shown.root || (store !== null) !== shown.exists) return sendGraph(windowId, true);
    }).catch(graphFailed);
  }));

  // ── Actions ──

  function saveMedals(windowId: string, message: WebviewPayload): void {
    const before = medals.get();
    const sent = readMedals(message);
    const combined = combineMedals(before, sent);
    medals.set(combined);
    // Every tab counts agent events itself. If counts alone were sent back, a
    // tab that receives one before the event would count that event twice.
    const isNews = combined.unlockedAchievements.length > before.unlockedAchievements.length
      || !isDeepStrictEqual(combined.achievementTiers, before.achievementTiers);
    if (!isNews) return;
    const senderHasAll = isDeepStrictEqual(combineMedals(sent, combined), sent);
    bus.publishEach((tab) => (tab.windowId === windowId && senderHasAll ? null : { type: 'init-medals', ...combined }));
  }

  function searchEvents(message: WebviewPayload): SharedMessage {
    const query = text(message.query) ?? '';
    const answer = (events: unknown[], error?: string): SharedMessage => ({ type: 'search-results', query, events, ...(error && { error }) });
    const db = services.database;
    if (!db) return answer([], services.databaseProblem ?? undefined);
    try {
      return answer(new EventSearchEngine(db).search(query, {
        agentId: text(message.agentId),
        type: text(message.type_filter),
        since: count(message.since),
        limit: count(message.limit) ?? 100,
      }));
    } catch (err) {
      return answer([], String(err));
    }
  }

  /**
   * All events while a task was worked on. Not filtered by agent: the assignee
   * of a task and the agent ID of its events can differ.
   */
  function taskExecution(message: WebviewPayload): SharedMessage {
    const answer = (events: unknown[], error?: string): SharedMessage => ({ type: 'task-execution-events', taskId: message.taskId, events, ...(error && { error }) });
    const db = services.database;
    if (!db) return answer([], services.databaseProblem ?? undefined);
    // Notes can be added well after the work itself.
    const padMs = 5 * 60 * 1000;
    const claimTime = count(message.claimTime);
    const completeTime = count(message.completeTime);
    try {
      return answer(db.queryEvents({
        since: claimTime !== undefined ? claimTime - padMs : Date.now() - 24 * 60 * 60 * 1000,
        until: completeTime !== undefined ? completeTime + padMs : Date.now(),
        limit: 500,
      }));
    } catch (err) {
      return answer([], String(err));
    }
  }

  function graphNodeDetails(store: ProjectGraphStore | null, message: WebviewPayload): SharedMessage {
    const engine = store && new GraphQueryEngine(store);
    const found = engine?.explain(text(message.nodeId) ?? '');
    const sourceFile = found?.node?.sourceFile;
    return {
      type: 'graph-node-details',
      requestId: message.requestId,
      node: found?.node ?? null,
      in: found?.in ?? [],
      out: found?.out ?? [],
      rationale: found?.rationale ?? [],
      recentActivity: (engine && sourceFile && engine.recentActivity(sourceFile, Date.now() - 7 * 24 * 60 * 60 * 1000).activities) || [],
    };
  }

  const isProject = (value: unknown): value is string =>
    typeof value === 'string' && (value === ALL_PROJECTS || value === UNASSIGNED || path.isAbsolute(value));

  /**
   * The project of the entry that the user adds, edits or deletes: the one that
   * the message names, else that of the window. An entry that exists may be in
   * another project, because the tab shows those of all projects.
   */
  async function projectOfAction(windowId: string, { type, key, project }: WebviewPayload): Promise<string> {
    if (isProject(project)) return project;
    const own = (await services.projectOfWindow(windowId)) ?? UNASSIGNED;
    return type === 'knowledge-add' ? own : knowledge.projectWith(key as string, own);
  }

  const actionFailed = (err: unknown): void => console.warn('[Event Horizon] Could not change the shared knowledge:', err);

  bus.onHostAction((message, tab) => {
    const reply = (answer: SharedMessage): void => bus.replyTo(tab.windowId, answer);
    const planId = tab.planId ?? plans.getPlan()?.id;
    switch (message.type) {
      case 'ready':
        sendAll(tab, message.refresh === true);
        // This tab has not seen that one, so the next change is no repeat for it.
        lastOrchestrators = null;
        return;
      case 'request-plan': {
        const board = tab.planId ? plans.getPlan(tab.planId) : null;
        if (board) reply({ type: 'plan-update', plan: planView(board) });
        reply(knowledgeUpdate(tab.planId));
        return;
      }
      case 'request-roles':
        reply(rolesUpdate());
        return;
      case 'persist-medals':
        saveMedals(tab.windowId, message);
        return;
      case 'persist-singularity':
        singularity.set(combineSingularity(singularity.get(), message.stats));
        return;
      case 'agents-configured':
        void connectedAgents().then((update) => bus.publish(update));
        return;
      case 'spawn-worker': {
        const agentType = text(message.agentType);
        const prompt = text(message.prompt);
        if (!agentType || !prompt) return;
        void workers.spawn(agentType, { prompt, role: text(message.role), cwd: text(message.cwd) }).then((result) => {
          if (result.status === 'spawned') {
            void vscode.window.showInformationMessage(`Spawned ${agentType} agent: ${result.terminalName}`);
          } else {
            void vscode.window.showWarningMessage(`Spawn failed: ${result.message}`);
          }
        });
        return;
      }
      case 'assign-role':
        if (text(message.roleId) && text(message.agentType)) roles.assignRole(message.roleId as string, message.agentType as string, null);
        return;
      case 'create-role':
      case 'edit-role': {
        const role = readRole(message.role);
        if (!role) return;
        if (message.type === 'create-role') roles.addCustomRole(role);
        else roles.editRole(role.id, role);
        return;
      }
      case 'delete-role':
        roles.removeCustomRole(text(message.roleId) ?? '');
        return;
      case 'knowledge-add':
      case 'knowledge-edit': {
        const { key, value, scope, tier } = message;
        if (typeof key !== 'string' || typeof value !== 'string' || (scope !== 'workspace' && scope !== 'plan')) return;
        const write = (project?: string): unknown => knowledge.write(
          key, value, scope, 'user', 'user', planId, count(message.validUntil),
          tier === 'L0' || tier === 'L1' || tier === 'L2' ? tier : undefined,
          message.source === 'user' ? 'user' : undefined,
          project,
        );
        if (scope === 'plan') write((planId && plans.getPlan(planId)?.projectRoot) || undefined);
        else projectOfAction(tab.windowId, message).then(write).catch(actionFailed);
        return;
      }
      case 'knowledge-delete': {
        const { key, scope } = message;
        if (typeof key !== 'string') return;
        if (scope === 'plan') knowledge.delete(key, scope, 'user', planId);
        else if (scope === 'workspace') {
          projectOfAction(tab.windowId, message).then((project) => knowledge.delete(key, scope, 'user', undefined, project)).catch(actionFailed);
        }
        return;
      }
      case 'knowledge-assign': {
        const { key, target, from } = message;
        if (typeof key !== 'string' || !isProject(target) || !isProject(from)) return;
        reply({ type: 'knowledge-assign-result', key, target, result: knowledge.assignEntry(key, target, from) });
        return;
      }
      case 'verify-approval-remove':
        if (text(message.project) && text(message.command)) takeBackApproval(verifyApprovals, { project: message.project as string, command: message.command as string });
        return;
      case 'mcp-client-remove':
        if (text(message.id)) {
          const agent = removeClient(mcpClients, message.id as string);
          // Without its key the agent can sign in like any other program.
          if (agent) void WRITE_ACCESS[agent]('refresh').catch((err: unknown) => console.warn(`[Event Horizon] Could not update the settings of ${agent}:`, err));
        }
        return;
      case 'mcp-clients-ask':
        if (typeof message.ask === 'boolean') setAskAboutClients(mcpClients, message.ask);
        return;
      case 'search-events':
        reply(searchEvents(message));
        return;
      case 'request-task-execution':
        reply(taskExecution(message));
        return;
      case 'graph-browse-request':
        void graphOf(tab.windowId).then(({ root, store }) => {
          const page = count(message.page) ?? 0;
          // The user's limit for the canvas: many thousand nodes would freeze it.
          const cap = vscode.workspace.getConfiguration('eventHorizon').get<number>('projectGraph.canvasMaxNodes', 5000);
          const pageSize = Math.max(1, Math.min(count(message.pageSize) ?? 50, cap));
          const found = store ? browseGraph(store, message, page, pageSize) : { nodes: [], edges: [], total: 0 };
          reply({ type: 'graph-browse-result', requestId: message.requestId, ...found, page, pageSize });
          // The graph may have been filled by a tool since the last statistics.
          reply(graphStats(root, store));
        }).catch(graphFailed);
        return;
      case 'graph-node-details-request':
        void graphOf(tab.windowId).then(({ store }) => reply(graphNodeDetails(store, message))).catch(graphFailed);
    }
  });
}

// ── Universe tab of this window ──────────────────────────────────────────────

let universePanel: vscode.WebviewPanel | null = null;

/** Shows a message in the tab of this window, if it is open. */
export function postToTab(message: WebviewPayload): void {
  void universePanel?.webview.postMessage(message);
}

/** Removes the hooks, the access to the MCP tools and its entry in the settings of the agent. */
const disconnect = (removeHooks: () => Promise<unknown>, removeAccess: () => Promise<void>) => async (): Promise<void> => {
  await removeHooks();
  await removeAccess();
};

/** Connected agents with the functions that set them up and remove them. */
const AGENT_SETUP: Record<string, { setup(): Promise<unknown>; remove(): Promise<unknown>; removed: string }> = {
  'claude-code': { setup: runSetupClaudeCodeHooks, remove: disconnect(removeClaudeCodeHooks, unregisterMcpServer), removed: 'Claude Code hooks removed.' },
  'opencode': { setup: runSetupOpenCodeHooks, remove: disconnect(removeOpenCodeHooks, unregisterOpenCodeMcpServer), removed: 'OpenCode plugin removed.' },
  'copilot': { setup: runSetupCopilotHooks, remove: disconnect(removeCopilotHooks, unregisterCopilotMcpServer), removed: 'Copilot hooks removed.' },
  'cursor': { setup: setupCursor, remove: disconnect(removeCursorHooks, unregisterCursorMcpServer), removed: 'Cursor hooks removed.' },
};

async function setupCursor(): Promise<void> {
  try {
    await setupCursorHooks();
    await registerCursorMcpServer('connect');
    void vscode.window.showInformationMessage('Event Horizon: Cursor hooks installed.');
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: Failed to set up Cursor hooks. ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openFile(filePath: string, line = 0): Promise<void> {
  const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(filePath)));
  if (line <= 0) return;
  const pos = new vscode.Position(line - 1, 0);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

/** Opens an address in the browser: `https:`, and `http:` only if the user typed it. Shows any other address instead. */
function openWebAddress(address: string, isTyped: boolean): boolean {
  const scheme = URL.canParse(address) ? new URL(address).protocol : '';
  if (scheme === 'https:' || (scheme === 'http:' && isTyped)) {
    void vscode.env.openExternal(vscode.Uri.parse(new URL(address).href));
    return true;
  }
  // Without brackets, which would make a link in the message.
  const shown = address.replace(/[[\]]/g, encodeURIComponent).slice(0, 300);
  void vscode.window.showWarningMessage(`Event Horizon did not open this address, because it does not start with https: ${shown}`);
  return false;
}

/** Runs the tab's actions that concern only this window. Returns the command that opens the tab. */
export function createUniverseTab(
  context: vscode.ExtensionContext,
  bus: WebviewBus,
  getSkills: () => SkillInfo[],
  rescanSkills: () => Promise<SkillInfo[]>,
): () => Promise<void> {
  /** Lets the host do the shared part of an action. */
  const sendToHost = (message: SharedMessage): void => bus.handleAction(bus.windowId, message);
  const workspaceRoot = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  /** Marketplaces that the user searched. A result without an address of its own has that of its marketplace. */
  const searchedMarketplaces = new Set<string>();

  /** Set while the tab's own settings are saved, which must not be sent back to it. */
  let suppressConfigEcho = false;
  const showSettings = (): void => bus.show({
    type: 'init-settings',
    ...readVscodeConfig(),
    // The only setting that is not in the configuration.
    tourCompleted: context.globalState.get<{ tourCompleted?: unknown }>('generalSettings')?.tourCompleted,
  });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (!suppressConfigEcho && e.affectsConfiguration('eventHorizon')) showSettings();
  }));

  const showSkills = (skills: SkillInfo[]): void => bus.show({ type: 'skills-update', skills });
  const rescan = async (): Promise<void> => showSkills(await rescanSkills());

  function showOwnContent(): void {
    showSettings();
    const skills = getSkills();
    if (skills.length > 0) showSkills(skills);
    else void rescan();
  }

  function saveSettings(msg: WebviewPayload): void {
    void context.globalState.update('generalSettings', { tourCompleted: msg.tourCompleted });
    suppressConfigEcho = true;
    void writeVscodeConfig(msg as Parameters<typeof writeVscodeConfig>[0]).finally(() => {
      // The change events arrive a little later.
      setTimeout(() => { suppressConfigEcho = false; }, 200);
    });
  }

  function spawnAgent(msg: WebviewPayload): void {
    if (msg.agentType && msg.prompt) {
      sendToHost({ type: 'spawn-worker', agentType: msg.agentType, prompt: msg.prompt, role: msg.role, cwd: workspaceRoot() });
    } else if (typeof msg.command === 'string' && ['claude', 'opencode', 'aider'].includes(msg.command)) {
      const terminal = vscode.window.createTerminal({ name: `Event Horizon: ${msg.label ?? msg.command}` });
      terminal.sendText(msg.command);
      terminal.show();
    }
  }

  const broadcast = (value: string): void => sendToHost({ type: 'knowledge-add', key: `broadcast-${Date.now()}`, value, scope: 'workspace', project: ALL_PROJECTS });

  async function askForBroadcast(): Promise<void> {
    const value = await vscode.window.showInputBox({ prompt: 'Broadcast message to all agents', placeHolder: 'Enter a message...' });
    if (!value?.trim()) return;
    broadcast(value.trim());
    bus.show({ type: 'tell-all-result', success: true });
  }

  /** Button of the Cost panel. */
  async function runRecommendation(msg: WebviewPayload): Promise<void> {
    const id = text(msg.id) ?? '';
    if (!isRecommendationAction(msg.action)) {
      bus.show({ type: 'recommendation-action-result', id, ok: false, message: 'Unknown action.' });
      return;
    }
    const result = await dispatchRecommendationAction(msg.action, {
      workspaceRoot: workspaceRoot(),
      readFile: (p) => fsp.readFile(p, 'utf8'),
      buildDigest: (p, content) => buildFileDigest(p, content),
      writeKnowledge: (key, value) => sendToHost({ type: 'knowledge-add', key, value, scope: 'workspace', source: 'user' }),
      openFile: async (p) => { await vscode.window.showTextDocument(vscode.Uri.file(p)); },
      broadcast,
      postToWebview: (m) => bus.show(m as TabMessage),
    });
    bus.show({ type: 'recommendation-action-result', id, ...result });
  }

  bus.onWindowAction((msg) => {
    switch (msg.type) {
      case 'persist-settings':
        saveSettings(msg);
        return;
      case 'setup-agent':
      case 'remove-agent': {
        const agent = typeof msg.agentType === 'string' && Object.hasOwn(AGENT_SETUP, msg.agentType) ? AGENT_SETUP[msg.agentType] : null;
        if (!agent) return;
        void (msg.type === 'setup-agent' ? agent.setup() : agent.remove()).then(() => {
          if (msg.type === 'remove-agent') void vscode.window.showInformationMessage(`Event Horizon: ${agent.removed}`);
        }).catch((err: unknown) => {
          void vscode.window.showErrorMessage(`Event Horizon: ${err instanceof Error ? err.message : String(err)}`);
        }).finally(() => sendToHost({ type: 'agents-configured' }));
        return;
      }
      case 'mcp-key-create':
        void vscode.commands.executeCommand('eventHorizon.createMcpKey');
        return;
      case 'spawn-agent':
        spawnAgent(msg);
        return;
      case 'open-skill-file':
        if (typeof msg.filePath === 'string') void openFile(msg.filePath);
        return;
      case 'graph-reveal-in-editor':
        if (typeof msg.filePath === 'string' && msg.filePath) void openFile(msg.filePath, count(msg.line));
        return;
      case 'create-skill':
        void handleCreateSkill(msg).then(rescan);
        return;
      case 'move-skill':
        if (typeof msg.filePath === 'string' && typeof msg.newCategory === 'string') void handleMoveSkill(msg.filePath, msg.newCategory).then(rescan);
        return;
      case 'duplicate-skill':
        if (typeof msg.filePath === 'string' && typeof msg.newName === 'string') void handleDuplicateSkill(msg.filePath, msg.newName).then(rescan);
        return;
      case 'open-marketplace-url':
        // The address of an entry in the list of marketplaces, which only the user extends.
        if (typeof msg.url === 'string') openWebAddress(msg.url, true);
        return;
      case 'install-skill-from-url':
        if (typeof msg.url !== 'string' || !openWebAddress(msg.url, searchedMarketplaces.has(msg.url))) return;
        void vscode.window.showInformationMessage(`Opening skill page. Use "skillhub install" or download manually to install.`);
        return;
      case 'marketplace-search':
        if (typeof msg.marketplaceUrl === 'string' && typeof msg.query === 'string') {
          searchedMarketplaces.add(msg.marketplaceUrl);
          void handleMarketplaceSearch((m) => bus.show(m), msg.marketplaceUrl, msg.query);
        }
        return;
      case 'tell-all-prompt':
        void askForBroadcast();
        return;
      case 'recommendation-action':
        void runRecommendation(msg);
    }
  });

  return async () => {
    if (universePanel) {
      universePanel.reveal(vscode.ViewColumn.One);
      return;
    }
    const version = (context.extension.packageJSON as { version: string }).version;
    const panel = vscode.window.createWebviewPanel(
      'eventHorizon.universe',
      'Event Horizon',
      { viewColumn: vscode.ViewColumn.One, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'webview-dist')],
      },
    );
    universePanel = panel;
    panel.onDidDispose(() => {
      universePanel = null;
      sendToHost({ type: 'tab-closed' });
    });
    panel.webview.onDidReceiveMessage((message: WebviewPayload) => {
      if (message?.type === 'ready') showOwnContent();
      bus.handleAction(bus.windowId, message);
    });

    const scriptUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'webview-dist', 'main.js'));
    const connectedAgents = await getConnectedAgentTypes();
    // The tab may have been closed in the meantime.
    if (universePanel === panel) panel.webview.html = getUniverseHtml(panel.webview, scriptUri, version, connectedAgents);
  };
}

// ── Sidebar launcher (activity bar) ─────────────────────────────────────────

/**
 * Minimal sidebar view that shows an "Open Universe" button and carries the
 * agent count badge on the activity bar icon.
 */
export function createSidebarProvider(
  _context: vscode.ExtensionContext,
  webviewViewRef: { current: vscode.WebviewView | null },
): vscode.WebviewViewProvider {
  return {
    resolveWebviewView(
      webviewView: vscode.WebviewView,
      _resolveContext: vscode.WebviewViewResolveContext,
      _token: vscode.CancellationToken,
    ): void {
      if (webviewViewRef) webviewViewRef.current = webviewView;

      webviewView.onDidDispose(() => {
        if (webviewViewRef) webviewViewRef.current = null;
      });

      webviewView.webview.options = { enableScripts: true };

      webviewView.webview.html = getSidebarHtml();

      webviewView.webview.onDidReceiveMessage((msg: { type?: string }) => {
        if (msg?.type === 'open-universe') {
          void vscode.commands.executeCommand('eventHorizon.open');
        }
      });
    },
  };
}

// ── HTML ──────────────────────────────────────────────────────────────────────

function getUniverseHtml(
  webview: vscode.Webview,
  scriptUri: vscode.Uri,
  version: string,
  connectedAgents: string[] = [],
): string {
  const csp = [
    "default-src 'none'",
    "script-src 'unsafe-eval' " + webview.cspSource,
    "style-src 'unsafe-inline'",
    "img-src " + webview.cspSource + " data:",
  ].join('; ');

  const scriptSrc = scriptUri.toString() + '?v=' + version;
  const initData = JSON.stringify({ connectedAgents, version });

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>Event Horizon</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; min-height: 420px; font-family: system-ui; overflow: auto; display: flex; flex-direction: column; }
    body { background: #050510 linear-gradient(180deg, #0a0a18 0%, #050508 50%, #030306 100%); }
    #root { position: relative; z-index: 1; flex: 1; min-height: 380px; min-width: 0; box-sizing: border-box; display: flex; flex-direction: column; }
    .loading { flex: 1; min-height: 320px; display: flex; align-items: center; justify-content: center; color: #8899aa; font-size: 14px; }
    .err { text-align: center; padding: 1em; color: #e88; }
  </style>
</head>
<body>
  <div id="root" data-eh-init="${initData.replace(/"/g, '&quot;')}"><div class="loading">Loading app\u2026</div></div>
  <script src="${scriptSrc}"></script>
</body>
</html>`;
}

function getSidebarHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%;
      font-family: system-ui;
      background: #050510 linear-gradient(180deg, #0a0a18 0%, #050508 50%, #030306 100%);
      color: #8899aa;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .launcher {
      text-align: center;
      padding: 24px 16px;
    }
    .title {
      font-size: 13px;
      font-weight: 600;
      color: #90d0a0;
      margin-bottom: 8px;
      letter-spacing: 0.04em;
    }
    .subtitle {
      font-size: 10px;
      color: #4a6a5a;
      margin-bottom: 16px;
      line-height: 1.5;
    }
    .open-btn {
      display: inline-block;
      padding: 8px 20px;
      font-size: 11px;
      font-weight: 600;
      font-family: Consolas, monospace;
      color: #b0f0c0;
      background: linear-gradient(180deg, #1e3228 0%, #142820 100%);
      border: 1px solid #3a6a4a;
      border-radius: 3px;
      cursor: pointer;
      letter-spacing: 0.04em;
      transition: box-shadow 0.15s;
    }
    .open-btn:hover {
      box-shadow: 0 0 8px rgba(60,160,90,0.35);
      border-color: #50aa70;
    }
    .hint {
      font-size: 9px;
      color: #3a5a4a;
      margin-top: 12px;
    }
  </style>
</head>
<body>
  <div class="launcher">
    <div class="title">Event Horizon</div>
    <div class="subtitle">AI agent universe visualization</div>
    <button class="open-btn" id="openBtn">Open Universe</button>
    <div class="hint">Opens in the main editor area</div>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('openBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'open-universe' });
    });
  </script>
</body>
</html>`;
}
