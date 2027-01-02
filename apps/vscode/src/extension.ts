/**
 * VS Code extension entry point: what every window has for itself (tab, status
 * bar, commands, notices) and the start of the shared session. What only the
 * window with the port may run is in hostServices.ts.
 */

import * as fsp from 'fs/promises';
import * as os from 'os';
import { randomUUID } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { MetricsEngine, AgentStateManager } from '@event-horizon/core';
import { createUniverseTab, postToTab, serveTabs } from './webviewProvider';
import { EH_PORT } from './port';
import { startEventServer, stopEventServer, setServing, setHostLink, setCommitBarrier, markReportsSeen, deliverStoredReport, setFileLockingEnabled, setReadInterception, initMcpServer, fileActivityTracker, lockManager, planBoardManager, messageQueue, roleManager, agentProfiler, sharedKnowledge, spawnRegistry, sessionStore, heartbeatManager, worktreeManager, budgetManager, traceStore, modelTierManager, tokenAnalyzer, setAuthToken, setExtensionRoot, wsBroadcast, setMcpOnEvent, setMcpPurgeStaleAgents, setMcpAccess, getAuthToken, setProjectGraph, setActiveBridge, _getMcpServer } from './eventServer';
import { createHostServices, userHookSetup, type HostServices } from './hostServices';
import { HostMemory } from './hostMemory';
import type { McpServerDeps } from './mcpServer';
import { vscodeWatchFactory } from './planFileWatcher';
import { setupCopilotOutputChannel } from './copilotChannel';
import { setAgentKeySource } from './agentAccess';
import { provideCopilotMcp } from './copilotMcp';
import { isCopilotHooksInstalled } from './setupCopilotHooks';
import { runSetupClaudeCodeHooks } from './setupHooks';
import { readTelemetryBackup } from './setupTelemetryEnv';
import { getInstalledSkills, createSkillWatcher } from './skillScanner';
import type { SkillInfo } from './skillScanner';
import { collectLegacySource } from './session/legacyMerge';
import { SharedSession } from './session/session';
import { sessionStatusText, type SessionStatus } from './session/statusText';
import { StateHolder, type SharedManagers } from './session/slices';
import { WebviewBus, readMedals } from './session/webviewBus';
import { FileReadCache } from './fileReadCache';
import { CostTracker } from './costTracker';
import { NO_VERIFY_APPROVALS, VerifyApprovals } from './verifyApprovals';
import { askAboutVerifyCommand, mustAskBeforeVerify } from './verifyQuestion';
import { AGENT_KEY, CREATE_KEY, END_AGENT, McpClients, NO_MCP_CLIENTS } from './mcpClients';
import { askAboutClient, createClientKey, tellLateAnswer } from './mcpClientQuestion';
import { mayCache as mayCacheFile } from './secretScanner';
import { createProjectIgnore } from './projectIgnore';

let session: SharedSession | null = null;
let webviewBus: WebviewBus | null = null;

// ── Status bar ──────────────────────────────────────────────────────────────

/** The session line of the status bar and of the notices, for the state of this window now. */
function sessionStatus({ coordinator, registry }: SharedSession): SessionStatus {
  return sessionStatusText({
    role: coordinator.role,
    windowCount: registry.all().length,
    reason: coordinator.blockedReason ?? undefined,
    detail: coordinator.blockedDetail ?? undefined,
    editorName: coordinator.hostEditorName ?? undefined,
    unresponsive: coordinator.hostUnresponsive,
  });
}

/** Shows the number of agents, and blinks while one waits for input. */
function createStatusBar(context: vscode.ExtensionContext, agentStateManager: AgentStateManager, shared: SharedSession): void {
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
    let tooltip: string;

    if (waitingAgents.length > 0) {
      // Waiting state — blink amber background on/off every 500ms
      const name = waitingAgents[0].name ?? waitingAgents[0].id;
      const label = waitingAgents.length === 1
        ? `${name} needs input`
        : `${waitingAgents.length} agents need input`;
      statusBarItem.text = `$(bell) ${label}`;
      const waitingNames = waitingAgents.map((a) => a.name ?? a.id).join(', ');
      tooltip = `Event Horizon — Waiting: ${waitingNames}\nClick to focus agent terminal`;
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
        tooltip = 'Event Horizon — Open Universe';
      } else {
        statusBarItem.text = `$(rocket) ${count} agent${count === 1 ? '' : 's'}`;
        tooltip = `Event Horizon — ${count} active agent${count === 1 ? '' : 's'}`;
      }
    }
    const session = sessionStatus(shared).tooltip;
    statusBarItem.tooltip = session ? `${tooltip}\n${session}` : tooltip;
  }
  updateStatusBar();
  agentStateManager.onChange(updateStatusBar);
  const stopRoleListener = shared.coordinator.onRoleChange(() => updateStatusBar());
  const stopWindowListener = shared.registry.onChange(updateStatusBar);
  // State of the host arrives many times per second.
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  shared.hub.onReceive(() => {
    updateTimer ??= setTimeout(() => {
      updateTimer = undefined;
      updateStatusBar();
    }, 200);
  });
  context.subscriptions.push(statusBarItem, {
    dispose: () => {
      if (statusBarBlinkTimer) clearInterval(statusBarBlinkTimer);
      clearTimeout(updateTimer);
      stopRoleListener();
      stopWindowListener();
    },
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

type SettingActions = Record<string, (current: vscode.WorkspaceConfiguration) => void>;

/** Settings of each window for itself. */
const WINDOW_SETTINGS: SettingActions = {
  'knowledge.interceptReads': (c) => setReadInterception(c.get<boolean>('knowledge.interceptReads', true)),
  'worktreeIsolation': (c) => spawnRegistry.setDefaultIsolation(c.get<boolean>('worktreeIsolation', false) ? 'worktree' : 'none'),
};

/** Settings that are part of the shared state, where those of the host count. */
const SESSION_SETTINGS: SettingActions = {
  'fileLockingEnabled': (c) => setFileLockingEnabled(c.get<boolean>('fileLockingEnabled', false)),
  'budgetWarningThreshold': (c) => budgetManager.setWarningThreshold(c.get<number>('budgetWarningThreshold', 0.8)),
  'contextGauge.windowSize': (c) => tokenAnalyzer.setContextWindowSize(c.get<number>('contextGauge.windowSize', 200000)),
};

function applySettings(actions: SettingActions, change?: vscode.ConfigurationChangeEvent): void {
  const config = vscode.workspace.getConfiguration('eventHorizon');
  for (const [key, apply] of Object.entries(actions)) {
    if (!change || change.affectsConfiguration(`eventHorizon.${key}`)) apply(config);
  }
}

function followSettings(context: vscode.ExtensionContext, shared: SharedSession): void {
  const config = vscode.workspace.getConfiguration('eventHorizon');
  // The port setting no longer exists. Remove a saved value without reading it.
  // VS Code allows removing an unregistered key; a rejection (for example unsaved
  // settings) is not worth an error.
  if (config.inspect('port')?.globalValue !== undefined) {
    config.update('port', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => {});
  }
  applySettings(WINDOW_SETTINGS);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    applySettings(WINDOW_SETTINGS, e);
    if (shared.coordinator.role === 'host') applySettings(SESSION_SETTINGS, e);
  }));
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ── Commands ────────────────────────────────────────────────────────────────

type ExportFormat = 'events-json' | 'events-csv' | 'sessions-json';

/** Runs in the host, which has the database. It writes the file itself, because the data can be too large to send. */
async function writeExport(services: HostServices, params: unknown): Promise<void> {
  const { format, since, file } = params as { format: ExportFormat; since?: number; file: string };
  const { database } = services;
  if (!database) throw new Error(services.databaseProblem ?? 'The saved history is not available.');
  let content: string;
  if (format === 'sessions-json') {
    content = JSON.stringify(database.getSessions(since), null, 2);
  } else {
    const events = database.queryEvents({ since, limit: 100_000 });
    if (format === 'events-csv') {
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
  await fsp.writeFile(file, content, 'utf8');
}

async function exportData(shared: SharedSession): Promise<void> {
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

  // Step 4: the host queries and writes
  try {
    const since = range.ms > 0 ? Date.now() - range.ms : undefined;
    await shared.request('exportData', { format: format.id, since, file: uri.fsPath });
    const choice = await vscode.window.showInformationMessage(
      `Event Horizon: exported ${format.label} to ${uri.fsPath}`,
      'Open File',
    );
    if (choice === 'Open File') {
      void vscode.commands.executeCommand('vscode.open', uri);
    }
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: export failed. ${messageOf(err)}`);
  }
}

async function focusWaitingAgent(agentStateManager: AgentStateManager, shared: SharedSession): Promise<void> {
  const showTerminal = async (agentId: string): Promise<void> => {
    if (spawnRegistry.showHere(agentId)) return;
    const windowId = await shared.request('showTerminal', agentId).catch(() => null);
    const window = shared.registry.all().find((w) => w.windowId === windowId);
    if (!window) {
      void vscode.commands.executeCommand('eventHorizon.open');
      return;
    }
    // An extension cannot bring another window to the front.
    const name = window.folders.map((folder) => path.basename(folder)).join(', ');
    void vscode.window.showInformationMessage(`Event Horizon: the terminal of this agent is open in the ${window.editorName} window${name && ` of ${name}`}.`);
  };
  const waiting = agentStateManager.getAllAgents().filter((a) => a.state === 'waiting');
  if (waiting.length === 0) {
    void vscode.commands.executeCommand('eventHorizon.open');
  } else if (waiting.length === 1) {
    await showTerminal(waiting[0].id);
  } else {
    const picked = await vscode.window.showQuickPick(
      waiting.map((a) => ({ label: a.name ?? a.id, description: `${a.type} — ${a.state}`, agentId: a.id })),
      { placeHolder: 'Select a waiting agent to focus' },
    );
    if (picked) await showTerminal(picked.agentId);
  }
}

async function purgeTelemetry(shared: SharedSession): Promise<void> {
  try {
    void vscode.window.showInformationMessage(await shared.request('purgeTelemetry')
      ? 'Event Horizon: stored Claude Code telemetry was deleted.'
      : 'Event Horizon: no telemetry is stored (persistence is off or telemetry has not started).');
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: could not delete the telemetry. ${messageOf(err)}`);
  }
}

async function purgeStaleAgents(shared: SharedSession): Promise<void> {
  try {
    const purged = await shared.request('purgeStaleAgents') as number;
    void vscode.window.showInformationMessage(purged > 0
      ? `Event Horizon: purged ${purged} stale agent(s).`
      : 'Event Horizon: no stale agents to purge.');
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: could not purge stale agents. ${messageOf(err)}`);
  }
}

/** The part of the commands that runs in the host, also for the other windows. */
function handleCommands(shared: SharedSession): void {
  const { services } = shared;
  shared.handle('exportData', (params) => writeExport(services, params));
  shared.handle('purgeTelemetry', () => {
    services.telemetry?.purge();
    return services.telemetry !== null;
  });
  shared.handle('purgeStaleAgents', () => services.purgeStaleAgents().length);
  shared.handle('showTerminal', (agentId) => spawnRegistry.showTerminal(agentId as string));
}

// ── Agent server ────────────────────────────────────────────────────────────

/** Token-like content, key files and ignored files are counted but never kept. */
function createFileReadCache(folders: () => string[]): FileReadCache {
  const isIgnored = createProjectIgnore(folders);
  return new FileReadCache((p, c) => mayCacheFile(p, c, { isIgnored }));
}

/** The MCP server reads these when a tool runs, so they can be set after it was created. */
function connectMcpServer(services: HostServices, fileReadCache: FileReadCache, windows: SharedSession['registry'], approvals: VerifyApprovals): void {
  setMcpOnEvent(services.onAgentEvent);
  setMcpPurgeStaleAgents(services.purgeStaleAgents);
  const mcp = _getMcpServer();
  if (!mcp) return;
  const mcpDeps = (mcp as unknown as { deps: McpServerDeps }).deps;
  mcpDeps.folders = () => windows.allFolders();
  mcpDeps.sameWorkspace = (a, b) => windows.sameWorkspace(a, b);
  mcpDeps.fileReadCache = fileReadCache;
  mcpDeps.permitVerify = (question) => approvals.permit(question);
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

const RELOAD_WINDOW = 'Reload Window';

/** Lets the user decide which programs may use the MCP tools. */
function connectMcpClients(context: vscode.ExtensionContext, shared: SharedSession, { mcpClients: state }: SharedManagers, windowId: string): void {
  const clients = new McpClients({
    windowId,
    state,
    windows: shared.registry,
    requests: shared,
    isHost: () => shared.coordinator.role === 'host',
    secret: () => getAuthToken() ?? '',
    ask: askAboutClient,
    tellLate: tellLateAnswer,
  });
  setMcpAccess(clients);
  setAgentKeySource({
    get: async (agent, reason) => await shared.request(AGENT_KEY, { agent, reason }) as string | null,
    end: async (agent) => { await shared.request(END_AGENT, agent); },
  });
  const copilot = provideCopilotMcp(isCopilotHooksInstalled);
  if (copilot) context.subscriptions.push(copilot);
  const noteFocus = (): void => { if (vscode.window.state.focused) clients.noteFocus(); };
  shared.coordinator.onRoleChange((role) => {
    if (role !== 'host') clients.reset();
    // A new host does not know where the user is.
    noteFocus();
  });
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(noteFocus),
    vscode.commands.registerCommand('eventHorizon.createMcpKey', () =>
      createClientKey(async (name) => await shared.request(CREATE_KEY, name) as string)),
  );
}

/** One notice per problem, although the session keeps trying. A problem ends when this window is host or replica again. */
function reportSessionProblems(shared: SharedSession): void {
  let shown: string | null = null;
  shared.coordinator.onRoleChange((role) => {
    const status = sessionStatus(shared);
    if (!status.notify) {
      if (role === 'host' || role === 'replica') shown = null;
      return;
    }
    if (status.tooltip === shown) return;
    shown = status.tooltip;
    const answer = status.action === 'reload'
      ? vscode.window.showErrorMessage(status.tooltip, RELOAD_WINDOW)
      : vscode.window.showErrorMessage(status.tooltip);
    void answer.then((choice) => {
      if (choice === RELOAD_WINDOW) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  });
}

// ── Activation ──────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  const agentStateManager = new AgentStateManager();
  const metricsEngine = new MetricsEngine();
  const costTracker = new CostTracker();
  const managers: SharedManagers = {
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
    worktrees: worktreeManager,
    budgets: budgetManager,
    modelTiers: modelTierManager,
    traces: traceStore,
    tokens: tokenAnalyzer,
    workers: spawnRegistry,
    fileActivity: fileActivityTracker,
    hostMemory: new HostMemory(),
    medals: new StateHolder(readMedals(null)),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
  const folders = (): string[] => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const windowId = randomUUID();
  const bus = new WebviewBus({ windowId, show: postToTab });
  webviewBus = bus;

  setExtensionRoot(context.extensionPath);
  const fileReadCache = createFileReadCache(() => session?.registry.allFolders() ?? folders());
  tokenAnalyzer.setFileReadCache(fileReadCache);
  initMcpServer({ agentStateManager, metricsEngine });

  const shared = new SharedSession({
    window: {
      windowId,
      editorName: vscode.env.appName,
      extensionVersion: (context.extension.packageJSON as { version: string }).version,
      folders: folders(),
    },
    commonDir: path.join(os.homedir(), '.event-horizon'),
    port: EH_PORT,
    managers,
    bus,
    server: { startEventServer, stopEventServer, setServing, setHostLink, setCommitBarrier, setAuthToken, markReportsSeen, deliverStoredReport },
    createServices: ({ journal, isHost, windows }) => createHostServices({
      managers,
      globalState: context.globalState,
      isHost,
      journal,
      folders: () => windows.allFolders(),
      windows,
      bus,
      server: {
        broadcast: wsBroadcast,
        setEventSearch: (search) => _getMcpServer()?.setEventSearch(search),
        setProjectGraph,
        setGraphBridge: setActiveBridge,
      },
      fileReadCache,
      hooks: userHookSetup(),
      watchPlanFile: vscodeWatchFactory,
      readTelemetryBackup: () => readTelemetryBackup(),
    }),
    legacySource: () => collectLegacySource((key) => context.globalState.get(key), context.globalStorageUri.fsPath),
    applySettings: () => applySettings(SESSION_SETTINGS),
  });
  session = shared;
  const { services } = shared;
  const verifyApprovals = new VerifyApprovals({
    windowId,
    state: managers.verifyApprovals,
    windows: shared.registry,
    requests: shared,
    isHost: () => shared.coordinator.role === 'host',
    mustAsk: mustAskBeforeVerify,
    ask: askAboutVerifyCommand,
  });
  connectMcpServer(services, fileReadCache, shared.registry, verifyApprovals);
  connectMcpClients(context, shared, managers, windowId);
  serveTabs(bus, managers, services);
  followSettings(context, shared);
  createStatusBar(context, agentStateManager, shared);
  handleCommands(shared);
  reportSessionProblems(shared);
  shared.start();
  context.subscriptions.push(
    setupCopilotOutputChannel((event) => shared.reportEvent(event)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => shared.setFolders(folders())),
  );

  // ── Skills ──
  const workspaceFolderPaths = folders();
  let skills: SkillInfo[] = [];
  const showSkills = (found: SkillInfo[]): void => {
    skills = found; // a tab that opens later reads them from here
    bus.show({ type: 'skills-update', skills });
  };
  void getInstalledSkills(workspaceFolderPaths).then(showSkills);
  context.subscriptions.push(createSkillWatcher(showSkills));
  const rescanSkills = async (): Promise<SkillInfo[]> => (skills = await getInstalledSkills(workspaceFolderPaths));

  checkContextSize(context);

  const openUniverse = createUniverseTab(context, bus, () => skills, rescanSkills);
  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.open', openUniverse),
    vscode.commands.registerCommand('eventHorizon.setupClaudeCode', runSetupClaudeCodeHooks),
    vscode.commands.registerCommand('eventHorizon.toggleView', () => bus.show({ type: 'toggle-view' })),
    vscode.commands.registerCommand('eventHorizon.exportData', () => exportData(shared)),
    vscode.commands.registerCommand('eventHorizon.focusWaitingAgent', () => focusWaitingAgent(agentStateManager, shared)),
    vscode.commands.registerCommand('eventHorizon.purgeTelemetry', () => purgeTelemetry(shared)),
    vscode.commands.registerCommand('eventHorizon.purgeStaleAgents', () => purgeStaleAgents(shared)),
    { dispose: () => spawnRegistry.dispose() },
    { dispose: () => setAgentKeySource(null) },
  );

  showWelcome(context);
}

export async function deactivate(): Promise<void> {
  webviewBus?.flushEvents();
  await session?.stop();
}
