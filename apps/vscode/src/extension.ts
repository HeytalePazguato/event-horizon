/**
 * VS Code extension entry point: what every window has for itself (tab, status
 * bar, commands, notices) and the start of the agent server. What only the
 * window with the port may run is in hostServices.ts.
 */

import * as fsp from 'fs/promises';
import { readFileSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { MetricsEngine, AgentStateManager } from '@event-horizon/core';
import type { AgentEvent } from '@event-horizon/core';
import { openUniversePanel } from './webviewProvider';
import { EH_PORT } from './port';
import { startEventServer, stopEventServer, setFileLockingEnabled, setReadInterception, initMcpServer, fileActivityTracker, lockManager, planBoardManager, messageQueue, roleManager, agentProfiler, sharedKnowledge, spawnRegistry, sessionStore, heartbeatManager, budgetManager, traceStore, modelTierManager, tokenAnalyzer, setAuthToken, getAuthToken, setExtensionRoot, wsBroadcast, setMcpOnEvent, setMcpPurgeStaleAgents, setProjectGraphLifecycle, setProjectGraphScanner, setProjectGraphQueryEngine, setActiveBridge, webviewPlanId, _getMcpServer } from './eventServer';
import { createHostServices, restoreSavedState, userHookSetup, type HostManagers, type HostServices, type HostTab } from './hostServices';
import type { McpServerDeps } from './mcpServer';
import type { PlanBoard } from './planBoard';
import { vscodeWatchFactory } from './planFileWatcher';
import { setupCopilotOutputChannel } from './copilotChannel';
import { runSetupClaudeCodeHooks } from './setupHooks';
import { readTelemetryBackup } from './setupTelemetryEnv';
import { getInstalledSkills, createSkillWatcher } from './skillScanner';
import type { SkillInfo } from './skillScanner';
import type { EventHorizonDB } from './persistence';
import { FileReadCache } from './fileReadCache';
import { CostTracker } from './costTracker';
import { mayCache as mayCacheFile, createGitignoreMatcher } from './secretScanner';

const webviewRef: { current: vscode.Webview | null } = { current: null };
/** Null before activation and once the window closes. */
let hostServices: HostServices | null = null;

/** The database for the tab. Null in a window that does not hold the port. */
export function getDatabase(): EventHorizonDB | null {
  return hostServices?.database ?? null;
}

// ── Updates of the tab ──────────────────────────────────────────────────────

/** Last orchestrators sent to the tab, to leave out repeats. */
let lastOrchestrators: string | null = null;

/** A newly opened tab needs the next updates even when nothing has changed. */
export function resetBroadcastHashes(): void {
  lastOrchestrators = null;
  hostServices?.resendToTab();
}

const BATCH_FLUSH_MS = 80;
const eventBatchQueue: AgentEvent[] = [];
let eventBatchTimer: NodeJS.Timeout | null = null;

function flushEventBatch(): void {
  if (eventBatchTimer !== null) { clearTimeout(eventBatchTimer); eventBatchTimer = null; }
  if (eventBatchQueue.length === 0) return;
  const batch = eventBatchQueue.splice(0);
  webviewRef.current?.postMessage({ type: 'events-batch', events: batch });
}

const tab: HostTab = {
  get isOpen() { return webviewRef.current !== null; },
  post: (message) => { void webviewRef.current?.postMessage(message); },
  sendEvent: (event) => {
    eventBatchQueue.push(event);
    eventBatchTimer ??= setTimeout(flushEventBatch, BATCH_FLUSH_MS);
  },
};

/** Serialize a PlanBoard to the webview plan-update format. */
function planToView(board: PlanBoard) {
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

/** Shows changes of plans, knowledge, roles and workers in this window's tab. */
function forwardChangesToTab(): void {
  const postKnowledge = (): void => {
    if (!tab.isOpen) return;
    const { workspace, plan } = sharedKnowledge.getAllEntries(webviewPlanId());
    tab.post({ type: 'knowledge-update', workspace, plan });
  };
  sharedKnowledge.onChange(postKnowledge);

  const prevPlanStatuses = new Map<string, string>();
  planBoardManager.onChange((_boards, changedPlanId) => {
    if (!tab.isOpen) return;
    const allPlans = planBoardManager.getAllPlans();
    // Null for a deleted plan.
    const changed = changedPlanId ? planBoardManager.getPlan(changedPlanId) : null;
    tab.post({
      type: 'plans-update',
      plans: allPlans.map((p) => ({
        id: p.id, name: p.name, status: p.status,
        totalTasks: p.tasks.length,
        doneTasks: p.tasks.filter((t) => t.status === 'done').length,
        lastUpdatedAt: p.lastUpdatedAt,
      })),
      activePlan: changed ? planToView(changed) : undefined,
    });

    // The Knowledge tab shows entries of the selected plan, which may be another one now.
    postKnowledge();

    if (changed) {
      const orchestrator = changed.orchestratorAgentId;
      if (changed.status === 'completed' && prevPlanStatuses.get(changed.id) !== 'completed' && orchestrator) {
        const workers = changed.tasks.flatMap((t) => (t.assignee && t.assignee !== orchestrator ? [t.assignee] : []));
        tab.post({ type: 'plan-completed', orchestratorAgentId: orchestrator, workerAgentIds: [...new Set(workers)] });
      }
      prevPlanStatuses.set(changed.id, changed.status);
    }

    const orchestratorAgentIds: Record<string, boolean> = {};
    for (const p of allPlans) {
      if (p.orchestratorAgentId && p.status === 'active') orchestratorAgentIds[p.orchestratorAgentId] = true;
    }
    const payload = { orchestratorAgentIds, orchestratorMap: planBoardManager.getOrchestratorMap() };
    const text = JSON.stringify(payload);
    if (text !== lastOrchestrators) {
      lastOrchestrators = text;
      tab.post({ type: 'orchestrator-update', ...payload });
    }
  });

  const postRoles = (): void => {
    if (!tab.isOpen) return;
    tab.post({
      type: 'roles-update',
      roles: roleManager.getAllRoles(),
      assignments: roleManager.getAllAssignments(),
      profiles: agentProfiler.getAllProfiles(),
      // Agents get roles when they are spawned, or claim them through a tool.
      agentRoleMap: { ...roleManager.getAgentIdToRoleMap(), ...spawnRegistry.getAgentRoleMap() },
    });
  };
  roleManager.onChange(postRoles);
  spawnRegistry.onChange(postRoles);
}

// ── Status bar ──────────────────────────────────────────────────────────────

/** Shows the number of agents, and blinks while one waits for input. */
function createStatusBar(context: vscode.ExtensionContext, agentStateManager: AgentStateManager): void {
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBarItem.command = 'eventHorizon.focusWaitingAgent';
  statusBarItem.tooltip = 'Event Horizon — Open Universe';
  statusBarItem.text = '$(rocket) 0 agents';
  statusBarItem.show();

  let statusBarBlinkTimer: ReturnType<typeof setInterval> | null = null;

  function updateStatusBar(): void {
    const agents = agentStateManager.getAllAgents();
    const count = agents.length;
    const waitingAgents = agents.filter((a) => a.state === 'waiting');

    if (waitingAgents.length > 0) {
      // Waiting state — blink amber background on/off every 500ms
      const name = waitingAgents[0].name ?? waitingAgents[0].id;
      const label = waitingAgents.length === 1
        ? `${name} needs input`
        : `${waitingAgents.length} agents need input`;
      statusBarItem.text = `$(bell) ${label}`;
      const waitingNames = waitingAgents.map((a) => a.name ?? a.id).join(', ');
      statusBarItem.tooltip = `Event Horizon — Waiting: ${waitingNames}\nClick to focus agent terminal`;
      // Start blinking background if not already
      if (!statusBarBlinkTimer) {
        const warningBg = new vscode.ThemeColor('statusBarItem.warningBackground');
        let on = true;
        statusBarItem.backgroundColor = warningBg;
        statusBarBlinkTimer = setInterval(() => {
          on = !on;
          statusBarItem.backgroundColor = on ? warningBg : undefined;
        }, 500);
      }
    } else {
      // Normal state — clear warning
      statusBarItem.backgroundColor = undefined;
      if (statusBarBlinkTimer) {
        clearInterval(statusBarBlinkTimer);
        statusBarBlinkTimer = null;
      }
      if (count === 0) {
        statusBarItem.text = '$(rocket) Event Horizon';
        statusBarItem.tooltip = 'Event Horizon — Open Universe';
      } else {
        statusBarItem.text = `$(rocket) ${count} agent${count === 1 ? '' : 's'}`;
        statusBarItem.tooltip = `Event Horizon — ${count} active agent${count === 1 ? '' : 's'}`;
      }
    }
  }
  updateStatusBar();
  agentStateManager.onChange(updateStatusBar);
  context.subscriptions.push(statusBarItem, {
    dispose: () => { if (statusBarBlinkTimer) clearInterval(statusBarBlinkTimer); },
  });
}

// ── Notices ─────────────────────────────────────────────────────────────────

/** Show one-time welcome notification on first install. */
function showWelcome(context: vscode.ExtensionContext): void {
  if (context.globalState.get<boolean>('welcomeShown')) return;
  void context.globalState.update('welcomeShown', true);
  void vscode.window
    .showInformationMessage(
      'Event Horizon installed! Connect your AI agents to see them appear as planets.',
      'Connect Claude Code',
      'Show Demo',
    )
    .then((choice) => {
      if (choice === 'Connect Claude Code') {
        void vscode.commands.executeCommand('eventHorizon.setupClaudeCode');
      } else if (choice === 'Show Demo') {
        void vscode.commands.executeCommand('eventHorizon.open');
      }
    });
}

/** Offers the Context Optimizer when instruction files are large, once per session. */
function checkContextSize(context: vscode.ExtensionContext): void {
  const contextOptThreshold = vscode.workspace.getConfiguration('eventHorizon').get<number>('contextOptimizer.threshold', 3000);
  const CONTEXT_OPT_FILES = ['CLAUDE.md', '.cursorrules', 'copilot-instructions.md', '.copilot-instructions.md', '.github/copilot-instructions.md', 'AGENTS.md'];
  let contextOptShownThisSession = false;

  // Scan all workspace folders, collect large files, show ONE notification
  void (async () => {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || contextOptShownThisSession) return;

    const largeFiles: Array<{ name: string; tokens: number; lines: number }> = [];
    for (const folder of folders) {
      for (const fname of CONTEXT_OPT_FILES) {
        try {
          const content = await fsp.readFile(path.join(folder.uri.fsPath, fname), 'utf8');
          const lines = content.split('\n').length;
          const estimatedTokens = Math.round(content.length / 4);
          if (estimatedTokens > contextOptThreshold || lines > 200) {
            largeFiles.push({ name: `${path.basename(folder.uri.fsPath)}/${fname}`, tokens: estimatedTokens, lines });
          }
        } catch { /* not found */ }
      }
    }

    if (largeFiles.length > 0) {
      contextOptShownThisSession = true;
      const totalTokens = largeFiles.reduce((s, f) => s + f.tokens, 0);
      const summary = largeFiles.length === 1
        ? `${largeFiles[0].name} is ~${largeFiles[0].tokens.toLocaleString()} tokens`
        : `${largeFiles.length} instruction files total ~${totalTokens.toLocaleString()} tokens`;
      const action = await vscode.window.showInformationMessage(
        `${summary} — every spawned agent pays this at startup. Run the Context Optimizer?`,
        'Optimize',
        'Dismiss',
      );
      if (action === 'Optimize') {
        const terminal = vscode.window.createTerminal({ name: `EH: Context Optimizer` });
        terminal.show();
        terminal.sendText(`claude -p "Please run /eh:optimize-context to analyze and optimize the instruction files in this workspace."`, true);
      }
    }
  })();

  // Watch for saves — show notification only once per session
  const contextOptWatcher = vscode.workspace.onDidSaveTextDocument(async (doc) => {
    if (contextOptShownThisSession) return;
    const fileName = path.basename(doc.uri.fsPath);
    if (!CONTEXT_OPT_FILES.includes(fileName)) return;
    try {
      const content = await fsp.readFile(doc.uri.fsPath, 'utf8');
      const estimatedTokens = Math.round(content.length / 4);
      if (estimatedTokens > contextOptThreshold || content.split('\n').length > 200) {
        contextOptShownThisSession = true;
        const action = await vscode.window.showInformationMessage(
          `${fileName} is ~${estimatedTokens.toLocaleString()} tokens — Run the Context Optimizer?`,
          'Optimize',
          'Dismiss',
        );
        if (action === 'Optimize') {
          const terminal = vscode.window.createTerminal({ name: `EH: Context Optimizer` });
          terminal.show();
          terminal.sendText(`claude -p "Please run /eh:optimize-context to analyze and optimize the instruction files in this workspace."`, true);
        }
      }
    } catch { /* ignore */ }
  });
  context.subscriptions.push(contextOptWatcher);
}

// ── Settings ────────────────────────────────────────────────────────────────

/** Applies the settings of the managers, now and when they change. */
function applySettings(context: vscode.ExtensionContext): void {
  const config = vscode.workspace.getConfiguration('eventHorizon');
  // The port setting no longer exists. Remove a saved value without reading it.
  // VS Code allows removing an unregistered key; a rejection (for example unsaved
  // settings) is not worth an error.
  if (config.inspect('port')?.globalValue !== undefined) {
    config.update('port', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => {});
  }
  tokenAnalyzer.setContextWindowSize(config.get<number>('contextGauge.windowSize', 200000));

  const settings: Record<string, (current: vscode.WorkspaceConfiguration) => void> = {
    'fileLockingEnabled': (c) => setFileLockingEnabled(c.get<boolean>('fileLockingEnabled', false)),
    'knowledge.interceptReads': (c) => setReadInterception(c.get<boolean>('knowledge.interceptReads', true)),
    'worktreeIsolation': (c) => spawnRegistry.setDefaultIsolation(c.get<boolean>('worktreeIsolation', false) ? 'worktree' : 'none'),
    'budgetWarningThreshold': (c) => budgetManager.setWarningThreshold(c.get<number>('budgetWarningThreshold', 0.8)),
  };
  for (const apply of Object.values(settings)) apply(config);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    for (const [key, apply] of Object.entries(settings)) {
      if (e.affectsConfiguration(`eventHorizon.${key}`)) apply(vscode.workspace.getConfiguration('eventHorizon'));
    }
  }));
}

// ── Commands ────────────────────────────────────────────────────────────────

async function exportData(): Promise<void> {
  if (!getDatabase()) {
    void vscode.window.showWarningMessage('Event Horizon: persistence is disabled. Enable eventHorizon.persistence.enabled to use export.');
    return;
  }
  // Step 1: pick format
  const format = await vscode.window.showQuickPick(
    [
      { label: 'Events (JSON)', detail: 'All persisted events as JSON array', id: 'events-json' },
      { label: 'Events (CSV)', detail: 'Events with summary columns: id, type, agentId, agentType, timestamp, payload', id: 'events-csv' },
      { label: 'Agent Sessions (JSON)', detail: 'Session history with token usage and cost', id: 'sessions-json' },
    ] as const,
    { placeHolder: 'Choose export format' }
  );
  if (!format) return;

  // Step 2: pick date range
  const range = await vscode.window.showQuickPick(
    [
      { label: 'Last 24 hours', ms: 24 * 60 * 60 * 1000 },
      { label: 'Last 7 days', ms: 7 * 24 * 60 * 60 * 1000 },
      { label: 'Last 30 days', ms: 30 * 24 * 60 * 60 * 1000 },
      { label: 'All time', ms: 0 },
    ] as const,
    { placeHolder: 'Choose date range' }
  );
  if (!range) return;

  // Step 3: save dialog
  const ext = format.id.endsWith('csv') ? 'csv' : 'json';
  const defaultName = `event-horizon-${format.id}-${new Date().toISOString().slice(0, 10)}.${ext}`;
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultName),
    filters: ext === 'csv' ? { 'CSV': ['csv'] } : { 'JSON': ['json'] },
  });
  if (!uri) return;

  // Step 4: query + serialize
  try {
    // Read again: the services may have stopped while the dialogs were open.
    const database = getDatabase();
    if (!database) throw new Error('the database is closed');
    const since = range.ms > 0 ? Date.now() - range.ms : undefined;
    let content: string;
    if (format.id === 'sessions-json') {
      const sessions = database.getSessions(since);
      content = JSON.stringify(sessions, null, 2);
    } else {
      const events = database.queryEvents({ since, limit: 100_000 });
      if (format.id === 'events-csv') {
        // CSV: id,type,agentId,agentType,timestamp,payload
        const escape = (s: string) => `"${s.replace(/"/g, '""')}"`;
        const header = 'id,type,agentId,agentType,timestamp,payload\n';
        const rows = events.map((e) => [
          escape(e.id),
          escape(e.type),
          escape(e.agentId),
          escape(e.agentType),
          String(e.timestamp),
          escape(JSON.stringify(e.payload ?? {})),
        ].join(','));
        content = header + rows.join('\n');
      } else {
        content = JSON.stringify(events, null, 2);
      }
    }
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
    const choice = await vscode.window.showInformationMessage(
      `Event Horizon: exported ${format.label} to ${uri.fsPath}`,
      'Open File',
    );
    if (choice === 'Open File') {
      void vscode.commands.executeCommand('vscode.open', uri);
    }
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: export failed — ${String(err)}`);
  }
}

async function focusWaitingAgent(agentStateManager: AgentStateManager): Promise<void> {
  const showTerminal = (agentId: string): void => {
    const terminal = spawnRegistry.findTerminalForAgent(agentId);
    if (terminal) terminal.show();
    else void vscode.commands.executeCommand('eventHorizon.open');
  };
  const waiting = agentStateManager.getAllAgents().filter((a) => a.state === 'waiting');
  if (waiting.length === 0) {
    void vscode.commands.executeCommand('eventHorizon.open');
  } else if (waiting.length === 1) {
    showTerminal(waiting[0].id);
  } else {
    const picked = await vscode.window.showQuickPick(
      waiting.map((a) => ({ label: a.name ?? a.id, description: `${a.type} — ${a.state}`, agentId: a.id })),
      { placeHolder: 'Select a waiting agent to focus' },
    );
    if (picked) showTerminal(picked.agentId);
  }
}

function purgeTelemetry(services: HostServices): void {
  if (!services.telemetry) {
    void vscode.window.showInformationMessage('Event Horizon: no telemetry is stored (persistence is off or telemetry has not started).');
    return;
  }
  services.telemetry.purge();
  void vscode.window.showInformationMessage('Event Horizon: stored Claude Code telemetry was deleted.');
}

function purgeStaleAgents(services: HostServices): void {
  const purged = services.purgeStaleAgents().length;
  void vscode.window.showInformationMessage(purged > 0
    ? `Event Horizon: purged ${purged} stale agent(s).`
    : 'Event Horizon: no stale agents to purge.');
}

// ── Agent server ────────────────────────────────────────────────────────────

/** Token-like content, key files and ignored files are counted but never kept. Changes of .gitignore apply after a reload. */
function createFileReadCache(): FileReadCache {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let isIgnored: (p: string) => boolean = () => false;
  if (root) {
    try {
      isIgnored = createGitignoreMatcher(readFileSync(path.join(root, '.gitignore'), 'utf8'), root);
    } catch { /* no .gitignore */ }
  }
  return new FileReadCache((p, c) => mayCacheFile(p, c, { isIgnored }));
}

/** The MCP server reads these when a tool runs, so they can be set after it was created. */
function connectMcpServer(services: HostServices, fileReadCache: FileReadCache): void {
  setMcpOnEvent(services.onAgentEvent);
  setMcpPurgeStaleAgents(services.purgeStaleAgents);
  const mcp = _getMcpServer();
  if (!mcp) return;
  const mcpDeps = (mcp as unknown as { deps: McpServerDeps }).deps;
  mcpDeps.fileReadCache = fileReadCache;
  mcpDeps.onPlanLoaded = services.onPlanLoaded;
  mcpDeps.onPlanClosed = services.onPlanClosed;
  mcpDeps.showBudgetRequest = async (planId, currentLimit, requestedAmount, reason) => {
    const answer = await vscode.window.showInformationMessage(
      `Budget increase requested for plan "${planId}": $${currentLimit.toFixed(2)} -> $${requestedAmount.toFixed(2)}. Reason: ${reason}`,
      'Yes', 'No',
    );
    return answer === 'Yes';
  };
}

/** Takes the port, and starts the host services only if this window got it. */
async function startServer(context: vscode.ExtensionContext, services: HostServices): Promise<void> {
  // Hooks and MCP configurations contain the token, so it must survive a restart.
  const savedToken = context.globalState.get<string>('eventServerToken');
  if (savedToken) setAuthToken(savedToken);

  try {
    await startEventServer({
      onEvent: services.onAgentEvent,
      onOtlpMetrics: services.onOtlpMetrics,
      onOtlpLogs: services.onOtlpLogs,
      onStatusLine: services.onStatusLine,
    });
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    void vscode.window.showErrorMessage(code === 'EADDRINUSE'
      ? `Event Horizon: port ${EH_PORT} is used by another window or program. This window does not receive agent events.`
      : `Event Horizon: could not start the server on port ${EH_PORT}. ${message}`);
    return;
  }
  // The window may have closed in the meantime.
  if (hostServices !== services) return;
  void context.globalState.update('eventServerToken', getAuthToken());
  try {
    await services.start();
  } catch (err) {
    console.warn('[Event Horizon] Could not start the host services:', err);
  }
}

// ── Activation ──────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  const agentStateManager = new AgentStateManager();
  const metricsEngine = new MetricsEngine();
  const costTracker = new CostTracker();
  const managers: HostManagers = {
    agents: agentStateManager,
    metrics: metricsEngine,
    costs: costTracker,
    plans: planBoardManager,
    messages: messageQueue,
    locks: lockManager,
    roles: roleManager,
    profiles: agentProfiler,
    knowledge: sharedKnowledge,
    sessions: sessionStore,
    heartbeats: heartbeatManager,
    budgets: budgetManager,
    modelTiers: modelTierManager,
    traces: traceStore,
    tokens: tokenAnalyzer,
    workers: spawnRegistry,
    fileActivity: fileActivityTracker,
  };

  setExtensionRoot(context.extensionPath);
  const fileReadCache = createFileReadCache();
  tokenAnalyzer.setFileReadCache(fileReadCache);
  initMcpServer({ agentStateManager, metricsEngine });
  restoreSavedState(context.globalState, managers);
  applySettings(context);

  const services = createHostServices({
    managers,
    globalState: context.globalState,
    storageDir: context.globalStorageUri.fsPath,
    folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    tab,
    server: {
      broadcast: wsBroadcast,
      setEventSearch: (search) => _getMcpServer()?.setEventSearch(search),
      setProjectGraph: (lifecycle, scanner, queries) => {
        setProjectGraphLifecycle(lifecycle);
        setProjectGraphScanner(scanner);
        setProjectGraphQueryEngine(queries);
      },
      setGraphBridge: setActiveBridge,
    },
    fileReadCache,
    hooks: userHookSetup(),
    watchPlanFile: vscodeWatchFactory,
    readTelemetryBackup: () => readTelemetryBackup(),
  });
  hostServices = services;
  connectMcpServer(services, fileReadCache);
  forwardChangesToTab();
  createStatusBar(context, agentStateManager);
  void startServer(context, services);
  context.subscriptions.push(setupCopilotOutputChannel(services.onAgentEvent));

  // ── Skills ──
  const workspaceFolderPaths = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  let skills: SkillInfo[] = [];
  const showSkills = (found: SkillInfo[]): void => {
    skills = found; // a tab that opens later reads them from here
    tab.post({ type: 'skills-update', skills });
  };
  void getInstalledSkills(workspaceFolderPaths).then(showSkills);
  context.subscriptions.push(createSkillWatcher(showSkills));
  const rescanSkills = async (): Promise<SkillInfo[]> => (skills = await getInstalledSkills(workspaceFolderPaths));

  checkContextSize(context);

  const openUniverse = () => openUniversePanel(
    context, webviewRef, agentStateManager, metricsEngine, () => skills, rescanSkills,
    () => ({ totalUsd: costTracker.grandTotal(), byAgent: Object.fromEntries(costTracker.ledger.allTotals()) }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.open', openUniverse),
    vscode.commands.registerCommand('eventHorizon.setupClaudeCode', runSetupClaudeCodeHooks),
    vscode.commands.registerCommand('eventHorizon.toggleView', () => tab.post({ type: 'toggle-view' })),
    vscode.commands.registerCommand('eventHorizon.exportData', exportData),
    vscode.commands.registerCommand('eventHorizon.focusWaitingAgent', () => focusWaitingAgent(agentStateManager)),
    vscode.commands.registerCommand('eventHorizon.purgeTelemetry', () => purgeTelemetry(services)),
    vscode.commands.registerCommand('eventHorizon.purgeStaleAgents', () => purgeStaleAgents(services)),
    { dispose: () => spawnRegistry.dispose() },
  );

  showWelcome(context);
}

export async function deactivate(): Promise<void> {
  flushEventBatch();
  const services = hostServices;
  // The services keep writing hook files until they have stopped, and those need
  // the token that stopEventServer() forgets.
  const stopped = services?.stop();
  hostServices = null;
  webviewRef.current = null;
  await stopped;
  stopEventServer();
}
