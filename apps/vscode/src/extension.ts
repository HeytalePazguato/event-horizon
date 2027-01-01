/**
 * VS Code extension entry point — activation and commands.
 */

import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { EventBus, MetricsEngine, AgentStateManager } from '@event-horizon/core';
import type { AgentEvent } from '@event-horizon/core';
import { openUniversePanel } from './webviewProvider';
import { EH_PORT } from './port';
import { startEventServer, stopEventServer, setFileLockingEnabled, setReadInterception, releaseAgentLocks, initMcpServer, fileActivityTracker, lockManager, planBoardManager, messageQueue, roleManager, agentProfiler, sharedKnowledge, spawnRegistry, sessionStore, heartbeatManager, budgetManager, traceStore, modelTierManager, tokenAnalyzer, setAuthToken, getAuthToken, setExtensionRoot, wsBroadcast, setEventSearchEngine, setMcpOnEvent, setMcpPurgeStaleAgents, setProjectGraphLifecycle, setProjectGraphScanner, setProjectGraphQueryEngine, setEventBridgeOnSharedKnowledge, setActiveBridge, webviewPlanId, _getMcpServer } from './eventServer';
import { EventSearchEngine } from './eventSearch';
import { notifyOrchestratorsOfFailure } from './orchestratorNotifier';
import { Watchdog } from './watchdog';
import { AgentLifecycleManager } from './agentLifecycle';
import type { DeathSignal } from './agentLifecycle';
import { applyLifecycleClassification } from './lifecycleSignals';
import { backfillSessionCost, forgetBackfill } from './openCodeCostBackfill';
import type { PlanBoard } from './planBoard';
import { PlanFileWatcher, vscodeWatchFactory } from './planFileWatcher';
import { PlanWriteBack } from './planWriteBack';
import { PlanEditAuthority } from './planEditAuthority';
import { setupCopilotOutputChannel } from './copilotChannel';
import { runSetupClaudeCodeHooks, setupClaudeCodeHooks, isClaudeCodeHooksInstalled, registerMcpServer, ensureLockScripts } from './setupHooks';
import { setupOpenCodeHooks, isOpenCodeHooksInstalled, registerOpenCodeMcpServer } from './setupOpenCodeHooks';
import { setupCopilotHooks, isCopilotHooksInstalled, registerCopilotMcpServer } from './setupCopilotHooks';
import { setupCursorHooks, isCursorHooksInstalled, registerCursorMcpServer } from './setupCursorHooks';
import { getInstalledSkills, createSkillWatcher } from './skillScanner';
import type { SkillInfo } from './skillScanner';
import { TranscriptWatcher } from './transcriptWatcher';
import { OpenCodeSSEWatcher } from './openCodeSSEWatcher';
import { ensureBundledSkills } from './bundledSkills';
import { EventHorizonDB } from './persistence';
import { KnowledgeStore, migrateLegacyKnowledgeOnce, LEGACY_KNOWLEDGE_KEY, KNOWLEDGE_MIGRATED_FLAG } from './knowledgeStore';
import { deriveEventCategory } from '@event-horizon/core';
import { CrossAgentCorrelator } from './crossAgentCorrelator';
import { EventBridge } from './projectGraph/eventBridge';
import { ProjectGraphScanner } from './projectGraph/scanner';
import { treeSitterExtractor } from './projectGraph/treeSitterExtractor';
import { extractMarkdown } from './projectGraph/markdownExtractor';
import { GraphQueryEngine } from './projectGraph/queryEngine';
import { ProjectGraphLifecycle } from './projectGraph/lifecycle';
import { FileReadCache } from './fileReadCache';
import { CostTracker, costSampleFromEvent, type CostSample } from './costTracker';
import { OtlpCostAccumulator, otlpLogToEvent, type OtlpMetricSample, type OtlpLogRecord } from './otlp/otlpReceiver';
import { OtlpForwarder } from './otlp/otlpForwarder';
import { TelemetryStore } from './otlp/telemetryStore';
import type { StatusLineSnapshot } from './statusLine';
import { readTelemetryBackup } from './setupTelemetryEnv';
import { mayCache as mayCacheFile, createGitignoreMatcher } from './secretScanner';
import { readFileSync, writeFileSync } from 'fs';

const webviewRef: { current: vscode.Webview | null } = { current: null };
let cachedSkills: SkillInfo[] = [];
let ehDatabase: EventHorizonDB | null = null;

// ── Debounce timer for instruction file scanner broadcasts ────────────────────
let instructionScannerDebounceTimer: NodeJS.Timeout | null = null;

// ── Debounce timer for planBoards globalState writes ─────────────────────────
let planBoardsPersistTimer: NodeJS.Timeout | null = null;
let planBoardsPersistFlush: (() => void) | null = null;

// ── Hash-based dedup for periodic broadcasts ─────────────────────────────────
let lastTracesHash: string | null = null;
let lastCostInsightsHash: string | null = null;
let lastHeartbeatHash: string | null = null;
let lastWormholesHash: string | null = null;
let lastOrchestratorHash: string | null = null;

/** Reset all broadcast hashes so a freshly-mounted webview receives the next snapshot. */
export function resetBroadcastHashes(): void {
  lastTracesHash = null;
  lastCostInsightsHash = null;
  lastHeartbeatHash = null;
  lastWormholesHash = null;
  lastOrchestratorHash = null;
}
const crossAgentCorrelator = new CrossAgentCorrelator();

/** Access the persistence database (if enabled). Used by webviewProvider for event replay. */
export function getDatabase(): EventHorizonDB | null {
  return ehDatabase;
}

// ── Batched postMessage queue (reduces IPC cost on event bursts) ─────────────
const eventBatchQueue: AgentEvent[] = [];
let eventBatchTimer: NodeJS.Timeout | null = null;
const BATCH_FLUSH_MS = 80;

function flushEventBatch(): void {
  if (eventBatchTimer !== null) { clearTimeout(eventBatchTimer); eventBatchTimer = null; }
  if (eventBatchQueue.length === 0) return;
  const batch = eventBatchQueue.splice(0);
  webviewRef.current?.postMessage({ type: 'events-batch', events: batch });
}

/** Forward an event to the main webview (batched, flushed every 80 ms). */
function broadcastEvent(event: AgentEvent): void {
  eventBatchQueue.push(event);
  if (eventBatchTimer === null) {
    eventBatchTimer = setTimeout(flushEventBatch, BATCH_FLUSH_MS);
  }
}



// ── Nudge running agents to announce themselves ─────────────────────────────

import * as fsp from 'fs/promises';

/**
 * Touch agent config files (read + write identical content) so any
 * already-running agent detects the change and fires a ConfigChange hook.
 * Each running session sends its real session ID, name, and cwd — no
 * fake placeholder planets needed.
 */
async function nudgeRunningAgents(): Promise<void> {
  const home = os.homedir();
  const filesToTouch: string[] = [
    // Claude Code: touching settings.json triggers ConfigChange hook
    path.join(home, '.claude', 'settings.json'),
    // OpenCode: touching the plugin file may trigger a reload
    path.join(home, '.config', 'opencode', 'plugins', 'event-horizon.ts'),
  ];
  for (const filePath of filesToTouch) {
    try {
      const content = await fsp.readFile(filePath, 'utf8');
      await fsp.writeFile(filePath, content, 'utf8');
    } catch { /* file doesn't exist or not writable — skip */ }
  }
}



// ── Workspace-aware cooperation detection ────────────────────────────────────

/** Normalize a path for cross-platform comparison. */
function normalizePath(p: string): string {
  return p.split('\\').join('/').toLowerCase();
}

/**
 * Map a working directory to the project it belongs to.
 *
 * Addresses name the project, and the project name comes from the last path
 * segment — so an agent running in `event-horizon/apps/vscode` was labelled
 * project "vscode" while its sibling in the repo root was "event-horizon". Two
 * agents in one repo appeared to be in different projects, and an agent that
 * changed directory appeared to change project.
 *
 * Resolving to the containing VS Code workspace folder keeps every agent in a
 * repo under one name. A cwd outside any open folder is returned unchanged —
 * agents in other projects are the normal case, not an error.
 */
function projectRootFor(cwd: string | undefined): string | undefined {
  if (!cwd) return cwd;
  const target = normalizePath(cwd);
  let best: string | undefined;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = normalizePath(folder.uri.fsPath);
    if (target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`)) {
      // Deepest matching folder wins, for nested multi-root setups.
      if (!best || root.length > normalizePath(best).length) best = folder.uri.fsPath;
    }
  }
  return best ?? cwd;
}

/**
 * Returns true if two cwd paths share a workspace folder or one is a parent of the other.
 * Uses VS Code's workspace folders as the authority for multi-root workspaces.
 */
function areAgentsCooperating(cwdA: string, cwdB: string): boolean {
  const normA = normalizePath(cwdA);
  const normB = normalizePath(cwdB);

  // Exact match
  if (normA === normB) return true;

  // One is nested inside the other
  if (normA.startsWith(normB + '/') || normB.startsWith(normA + '/')) return true;

  // Both fall under the same VS Code workspace folder
  const folders = vscode.workspace.workspaceFolders;
  if (folders) {
    for (const folder of folders) {
      const normFolder = normalizePath(folder.uri.fsPath);
      const normFolderSlash = normFolder.endsWith('/') ? normFolder : normFolder + '/';
      if ((normA === normFolder || normA.startsWith(normFolderSlash)) &&
          (normB === normFolder || normB.startsWith(normFolderSlash))) return true;
    }
  }

  return false;
}

export function activate(context: vscode.ExtensionContext): void {
  const eventBus = new EventBus();
  const metricsEngine = new MetricsEngine();
  // Starts in memory; switches to SQLite once the DB opens (see ledger.attach below).
  const costTracker = new CostTracker();
  // Separate file and cadence; null when persistence is disabled or it failed to open.
  let telemetryStore: TelemetryStore | null = null;
  const agentStateManager = new AgentStateManager();
  let ratingPromptShown = context.globalState.get<boolean>('ratingPromptShown') ?? false;

  // Expose extension root so /logo.png can locate assets/icon.png.
  setExtensionRoot(context.extensionPath);

  // Shared file-read cache (dedup layer consumed by McpServer + ContextCurator).
  // Created before the MCP server so its deps can reference this single instance.
  // Secret gate: .env / key files / gitignored paths / token-looking content are counted but never retained.
  // .gitignore is read once at activation (no watcher yet; edits apply after reload).
  const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let isIgnored: (p: string) => boolean = () => false;
  if (wsRoot) {
    try {
      isIgnored = createGitignoreMatcher(readFileSync(path.join(wsRoot, '.gitignore'), 'utf8'), wsRoot);
    } catch { /* no .gitignore */ }
  }
  const fileReadCache = new FileReadCache((p, c) => mayCacheFile(p, c, { isIgnored }));
  // Let the analyzer report actual cache-backed savings for duplicate reads.
  tokenAnalyzer.setFileReadCache(fileReadCache);

  // Initialize MCP server with runtime dependencies
  initMcpServer({ agentStateManager, metricsEngine });

  // Set once the event server holds the port. A window without it must not write
  // planBoards, plan files or hook files: they belong to the window that has it.
  let ownsPort = false;

  // ── Plan file sync: watcher (file → board), write-back (board → file), edit authority ──
  const planEditAuthority = new PlanEditAuthority((p) => lockManager.normalizePath(p));
  const sendFromEH = (toAgentId: string, text: string): void => {
    try { messageQueue.send('event-horizon', 'Event Horizon', toAgentId, text); } catch { /* best effort */ }
  };
  const planFileWatcher = new PlanFileWatcher({
    factory: vscodeWatchFactory,
    readFile: (p) => fsp.readFile(p, 'utf8'),
    getSelfWriteHash: (planId) => planBoardManager.getPlan(planId)?.lastSelfWriteHash ?? null,
    onContent: (planId, markdown) => {
      const board = planBoardManager.getPlan(planId);
      if (!board) return;
      const editor = planEditAuthority.lastWriter(board.sourceFile);
      const result = planBoardManager.applyFileChange(planId, markdown, editor);
      if (result.applied || !result.reason || result.reason === 'not-found') return;
      const orchestratorId = board.orchestratorAgentId;
      if (!orchestratorId) return;
      const why: Record<string, string> = {
        'not-orchestrator': 'the edit was made by a non-orchestrator agent; only the orchestrator may edit the plan file',
        'renumber': 'too many task IDs were removed while new ones were added (suspected renumbering); never renumber or reuse task IDs',
        'duplicate-ids': `the file contains duplicate task IDs${result.diff?.duplicateIds.length ? ` (${result.diff.duplicateIds.join(', ')})` : ''}`,
        'parse-error': 'the file could not be parsed into tasks',
      };
      sendFromEH(orchestratorId,
        `Plan file sync rejected for plan "${board.name}" (${board.sourceFile}): ${why[result.reason] ?? result.reason}. ` +
        `Editor: ${editor ?? 'unknown (unattributed edit)'}. The live board was left unchanged; fix the file and save again.`);
    },
    onMissing: (planId) => planBoardManager.markSourceMissing(planId, true),
  });
  const planWriteBack = new PlanWriteBack({
    readFile: (p) => fsp.readFile(p, 'utf8'),
    writeFile: (p, s) => fsp.writeFile(p, s, 'utf8'),
    isLockedByOther: (p) => lockManager.query(p, '__eh_writeback__').allowed === false,
    setSelfWriteHash: (planId, hash) => planBoardManager.setSelfWriteHash(planId, hash),
    log: (msg) => console.warn(`[Event Horizon] ${msg}`),
  });
  lockManager.setOwnershipRule(planEditAuthority.ownershipRuleFor(() => planBoardManager.getAllPlans()));
  {
    const mcp = _getMcpServer();
    if (mcp) {
      const mcpDeps = (mcp as unknown as { deps: Record<string, unknown> }).deps;
      mcpDeps.onPlanLoaded = (planId: string, absPath: string) => {
        if (ownsPort && absPath && absPath !== 'inline') planFileWatcher.watch(planId, absPath);
      };
      mcpDeps.onPlanClosed = (planId: string) => {
        planFileWatcher.unwatch(planId);
        planWriteBack.cancel(planId);
      };
    }
  }
  context.subscriptions.push({
    dispose: () => {
      planFileWatcher.disposeAll();
      planWriteBack.dispose();
      lockManager.setOwnershipRule(null);
    },
  });

  // Restore plans from globalState (survives window reload)
  // Migration: old single-plan 'planBoard' → new multi-plan 'planBoards'
  const savedPlans = context.globalState.get<PlanBoard[]>('planBoards');
  const legacyPlan = context.globalState.get<PlanBoard>('planBoard');
  let migratedLegacyPlan = false;
  if (savedPlans && savedPlans.length > 0) {
    planBoardManager.restore(savedPlans);
  } else if (legacyPlan && legacyPlan.tasks?.length > 0) {
    // Migrate old single plan — add an id if missing
    if (!(legacyPlan as PlanBoard).id) {
      (legacyPlan as PlanBoard).id = 'legacy-plan';
      (legacyPlan as PlanBoard).status = 'active';
    }
    planBoardManager.restore([legacyPlan]);
    migratedLegacyPlan = true;
  }

  // Restore roles and agent profiles from globalState
  const savedRoles = context.globalState.get<ReturnType<typeof roleManager.serialize>>('agentRoles');
  if (savedRoles) roleManager.restore(savedRoles);

  // Restore claimed handles. These lived only in memory, so restarting the
  // extension voided every agent's address at once — and the resulting
  // "no running agent matches" on the sender's side looked like a routing bug
  // rather than "that name no longer exists". Agent session IDs outlive an
  // extension restart, so restoring the map puts each address straight back.
  // Addresses are never re-derived once assigned — that is the whole point, so
  // a peer holding one keeps working. The cost is that an address derived by a
  // buggy rule is preserved just as faithfully: agents persisted before the
  // project name resolved to the workspace folder kept names like
  // `vscode-claude-…` for a repo called event-horizon, forever.
  //
  // The version stamp is the escape hatch. Bump it whenever the derivation
  // rules change; entries written under an older stamp are dropped once and
  // rebuilt under the new rules, and stable from then on.
  const IDENTITY_SCHEMA_VERSION = 2;

  function loadIdentityState<T>(key: string): T[] | undefined {
    const raw = context.globalState.get<{ v?: number; entries?: T[] } | T[]>(key);
    if (!raw) return undefined;
    // A bare array is the original unversioned payload — predates the project
    // fix by definition, so discard it.
    if (Array.isArray(raw)) return undefined;
    if (raw.v !== IDENTITY_SCHEMA_VERSION) return undefined;
    return raw.entries;
  }

  messageQueue.restoreHandles(
    loadIdentityState<{ route: string; agentId: string }>('agentHandles'),
  );
  messageQueue.restoreAliases(
    loadIdentityState<{ agentId: string; alias: string }>('agentAliases'),
  );
  messageQueue.setOnIdentityChanged(() => {
    void context.globalState.update('agentHandles', {
      v: IDENTITY_SCHEMA_VERSION, entries: messageQueue.serializeHandles(),
    });
    void context.globalState.update('agentAliases', {
      v: IDENTITY_SCHEMA_VERSION, entries: messageQueue.serializeAliases(),
    });
  });

  const savedProfiles = context.globalState.get<ReturnType<typeof agentProfiler.serialize>>('agentProfiles');
  if (savedProfiles) {
    // Migrate stale records: fix 'unknown' agent types and -1 costs
    for (const rec of savedProfiles) {
      if (rec.agentType === 'unknown') {
        const id = rec.agentId.toLowerCase();
        if (id.includes('claude')) rec.agentType = 'claude-code';
        else if (id.includes('opencode') || id.includes('crush')) rec.agentType = 'opencode';
        else if (id.includes('copilot')) rec.agentType = 'copilot';
        else if (id.includes('cursor')) rec.agentType = 'cursor';
      }
      if (rec.estimatedCostUsd < 0) rec.estimatedCostUsd = 0;
      if (rec.inputTokens < 0) rec.inputTokens = 0;
      if (rec.outputTokens < 0) rec.outputTokens = 0;
    }
    agentProfiler.restore(savedProfiles);
    // Persist the cleaned-up data
    void context.globalState.update('agentProfiles', agentProfiler.serialize());
  }

  // Restore model tier stats from globalState
  const savedModelTiers = context.globalState.get<ReturnType<typeof modelTierManager.serialize>>('modelTierStats');
  if (savedModelTiers) modelTierManager.restore(savedModelTiers);

  // Shared knowledge lives in SQLite once the DB is up (see KnowledgeStore). The
  // legacy globalState blob is only read before the one-time migration has run, or
  // as the fallback copy when persistence is disabled/unavailable.
  const persistenceEnabled = vscode.workspace.getConfiguration('eventHorizon').get<boolean>('persistence.enabled', true);
  const savedKnowledge = context.globalState.get<ReturnType<typeof sharedKnowledge.serializeWorkspace>>(LEGACY_KNOWLEDGE_KEY);
  const knowledgeMigrated = context.globalState.get<boolean>(KNOWLEDGE_MIGRATED_FLAG) ?? false;
  // While true, knowledge changes are mirrored to globalState (DB disabled, or not yet migrated).
  let knowledgeUsesGlobalState = !persistenceEnabled || !knowledgeMigrated;
  if (savedKnowledge && knowledgeUsesGlobalState) sharedKnowledge.restoreWorkspace(savedKnowledge);
  let scheduleKnowledgeDbSave: (() => void) | null = null;

  // ── Initialize SQLite persistence ──
  if (persistenceEnabled) {
    const dbDir = context.globalStorageUri.fsPath;
    const dbPath = path.join(dbDir, 'event-horizon.db');
    (async () => {
      try {
        await vscode.workspace.fs.createDirectory(context.globalStorageUri);
        // Try loading existing DB from disk
        let dbData: Uint8Array | undefined;
        try {
          dbData = await vscode.workspace.fs.readFile(vscode.Uri.file(dbPath));
        } catch { /* no existing DB — will create new */ }
        ehDatabase = await EventHorizonDB.create(dbData);
        costTracker.ledger.attach(ehDatabase);
        broadcastCostTotals();

        // Prune old events on startup
        const retentionDays = vscode.workspace.getConfiguration('eventHorizon').get<number>('persistence.retentionDays', 30);
        const pruned = ehDatabase.pruneEvents(retentionDays * 24 * 60 * 60 * 1000);
        if (pruned > 0) {
          console.log(`[Event Horizon] Pruned ${pruned} events older than ${retentionDays} days`);
        }

        // Auto-save DB to disk every 60 seconds (if dirty)
        const dbSaveInterval = setInterval(() => {
          if (ehDatabase && ehDatabase.isDirty()) {
            try {
              const data = ehDatabase.save();
              void vscode.workspace.fs.writeFile(vscode.Uri.file(dbPath), data);
            } catch { /* save failed — will retry next interval */ }
          }
        }, 60_000);
        context.subscriptions.push({ dispose: () => clearInterval(dbSaveInterval) });

        // Telemetry gets its own file so its volume never slows main-DB saves
        // (sql.js rewrites the whole file on every save). Lowest priority: drained
        // every 5 s, saved every 2 min, and a failure here never affects the rest.
        const telemetryPath = path.join(dbDir, 'telemetry.sqlite');
        try {
          let telemetryData: Uint8Array | undefined;
          try { telemetryData = await vscode.workspace.fs.readFile(vscode.Uri.file(telemetryPath)); } catch { /* none yet */ }
          const store = await TelemetryStore.create(telemetryData);
          const retentionDays = vscode.workspace.getConfiguration('eventHorizon').get<number>('telemetry.retentionDays', 7);
          store.prune(retentionDays * 24 * 60 * 60 * 1000);
          telemetryStore = store;
          const drainTimer = setInterval(() => { try { store.flush(); } catch { /* drop this batch */ } }, 5_000);
          const saveTimer = setInterval(() => {
            if (!store.isDirty()) return;
            try { void vscode.workspace.fs.writeFile(vscode.Uri.file(telemetryPath), store.save()); } catch { /* retry next interval */ }
          }, 120_000);
          context.subscriptions.push({ dispose: () => {
            clearInterval(drainTimer);
            clearInterval(saveTimer);
            try { store.flush(); if (store.isDirty()) writeFileSync(telemetryPath, store.save()); store.close(); } catch { /* best effort */ }
            telemetryStore = null;
          } });
        } catch { telemetryStore = null; }

        // SQLite becomes the system of record for shared knowledge: import the legacy
        // globalState blob once, then hydrate the in-memory read cache from the DB.
        const knowledgeStore = new KnowledgeStore(ehDatabase);
        const importedKnowledge = migrateLegacyKnowledgeOnce(knowledgeStore, context.globalState);
        if (importedKnowledge) console.log(`[Event Horizon] Migrated ${importedKnowledge} shared knowledge entries to SQLite`);
        knowledgeUsesGlobalState = false;
        // Knowledge writes are rare and must survive a reload, so save shortly after
        // each change instead of waiting for the 60s interval.
        let knowledgeSaveTimer: ReturnType<typeof setTimeout> | null = null;
        scheduleKnowledgeDbSave = () => {
          if (knowledgeSaveTimer) return;
          knowledgeSaveTimer = setTimeout(() => {
            knowledgeSaveTimer = null;
            if (!ehDatabase || !ehDatabase.isDirty()) return;
            try {
              void vscode.workspace.fs.writeFile(vscode.Uri.file(dbPath), ehDatabase.save());
            } catch { /* save failed — the 60s interval will retry */ }
          }, 1_000);
        };
        context.subscriptions.push({ dispose: () => { if (knowledgeSaveTimer) clearTimeout(knowledgeSaveTimer); } });
        sharedKnowledge.attachStore(knowledgeStore);

        // Wire event search engine and project graph lifecycle into MCP server now that DB is ready
        const eventSearchEngine = new EventSearchEngine(ehDatabase);
        setEventSearchEngine(eventSearchEngine);

        // Per-project graph DB lifecycle. Activation does NOT create any
        // files — it only attaches to a pre-existing `<folder>/.eh/graph.db`
        // if one is already on disk (built by a prior `/eh:optimize-context`
        // run). The skill is the sole code path that creates the directory
        // and the DB file.
        const projectGraphLifecycle = new ProjectGraphLifecycle();
        const initialFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (initialFolder) {
          try {
            await projectGraphLifecycle.attachIfExists(initialFolder);
          } catch (err) {
            console.error('[Event Horizon] Failed to attach project graph DB:', err);
          }
        }
        setProjectGraphLifecycle(projectGraphLifecycle);
        context.subscriptions.push({
          dispose: () => {
            // Sync flush first so the dev host can be killed without losing
            // unsaved mutations. closeActive's async writeFile may not get a
            // chance to complete during shutdown.
            projectGraphLifecycle.flush();
            void projectGraphLifecycle.closeActive().then(() => projectGraphLifecycle.dispose());
          },
        });
        context.subscriptions.push(
          vscode.workspace.onDidChangeWorkspaceFolders(async () => {
            const newFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (!newFolder) {
              await projectGraphLifecycle.closeActive();
              return;
            }
            if (projectGraphLifecycle.getActiveWorkspace() === path.resolve(newFolder)) return;
            try {
              await projectGraphLifecycle.attachIfExists(newFolder);
            } catch (err) {
              console.error('[Event Horizon] Failed to attach project graph DB:', err);
            }
          }),
        );

        const getActiveStore = (): import('./projectGraph/index.js').ProjectGraphStore | null =>
          projectGraphLifecycle.getActiveStore();

        setMcpOnEvent(onAgentEvent);

        // Create event bridge and wire into shared knowledge + event server for graph ingestion
        const workspaceFolder = initialFolder ?? process.cwd();
        const eventBridge = new EventBridge(getActiveStore, { workspaceFolder });
        setEventBridgeOnSharedKnowledge(eventBridge);
        setActiveBridge(eventBridge);

        // Create and wire project graph scanner for agents to trigger workspace scans
        const projectGraphScanner = new ProjectGraphScanner(
          getActiveStore,
          { treeSitter: treeSitterExtractor, markdown: extractMarkdown },
          { workspaceFolder, maxFiles: 5000, includeMarkdown: true },
        );
        setProjectGraphScanner(projectGraphScanner);

        // Create and wire project graph query engine for eh_query_graph / eh_curate_context
        const graphQueryEngine = new GraphQueryEngine(getActiveStore);
        setProjectGraphQueryEngine(graphQueryEngine);

        // No Command Palette commands and no UI button for graph builds.
        // The skill `eh:optimize-context` is the only trigger — it calls the
        // `eh_build_graph` MCP tool, which in turn calls
        // `lifecycle.openForBuild()` and runs the scanner. Keeping the trigger
        // surface to a single skill prevents accidental builds from button
        // clicks or palette typos.

        console.log(`[Event Horizon] Persistence initialized at ${dbPath} (${ehDatabase.getEventCount()} stored events)`);
      } catch (err) {
        console.error('[Event Horizon] Failed to initialize persistence:', err);
        if (!sharedKnowledge.hasStore()) {
          // No SQLite — fall back to globalState, keeping anything written since startup.
          knowledgeUsesGlobalState = true;
          if (savedKnowledge && knowledgeMigrated) {
            sharedKnowledge.restoreWorkspace([...savedKnowledge, ...sharedKnowledge.serializeWorkspace()]);
          }
        }
      }
    })();
  }

  // Auto-discover workspace instruction files (CLAUDE.md, AGENTS.md, .cursorrules,
  // copilot-instructions.md, .claude/rules/**/*.md). Scanned on activation, refreshed
  // via FileSystemWatcher on create/change/delete, and re-run on workspace folder changes.
  // Gated by the eventHorizon.knowledge.autoDiscover setting (default true).
  // Uses writeIfNotUserAuthored so user- and agent-authored entries are never overwritten.
  {
    const knowledgeConfig = vscode.workspace.getConfiguration('eventHorizon.knowledge');
    const autoDiscover = knowledgeConfig.get<boolean>('autoDiscover', true);

    if (autoDiscover) {
      void import('./instructionFileScanner').then(async ({
        scanInstructionFiles,
        writeEntriesToStore,
        scanFileUri,
        keyForScannedFile,
        deleteScannedEntry,
        INCLUDE_GLOB,
        EXCLUDE_GLOB,
      }) => {
        const rescanAll = async () => {
          const folders = vscode.workspace.workspaceFolders ?? [];
          const files = await scanInstructionFiles(folders);
          writeEntriesToStore(sharedKnowledge, files);
        };

        await rescanAll();

        // File system watcher — refresh individual entries on file changes.
        const watcher = vscode.workspace.createFileSystemWatcher(INCLUDE_GLOB, false, false, false);

        const refreshFile = async (uri: vscode.Uri) => {
          const folders = vscode.workspace.workspaceFolders ?? [];
          const folderIdx = folders.findIndex((f) => uri.fsPath.startsWith(f.uri.fsPath));
          if (folderIdx === -1) return;
          const file = await scanFileUri(uri, folderIdx, folders[folderIdx].uri.fsPath);
          if (file) {
            writeEntriesToStore(sharedKnowledge, [file]);
          } else {
            // File became empty — remove it like a delete
            const folderRoot = folders[folderIdx].uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
            const rel = uri.fsPath.replace(/\\/g, '/');
            const relLabel = rel.startsWith(folderRoot + '/') ? rel.slice(folderRoot.length + 1) : rel;
            deleteScannedEntry(sharedKnowledge, relLabel);
          }
        };

        const removeFile = (uri: vscode.Uri) => {
          const folders = vscode.workspace.workspaceFolders ?? [];
          const folderIdx = folders.findIndex((f) => uri.fsPath.startsWith(f.uri.fsPath));
          if (folderIdx === -1) return;
          const folderRoot = folders[folderIdx].uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
          const rel = uri.fsPath.replace(/\\/g, '/');
          const relLabel = rel.startsWith(folderRoot + '/') ? rel.slice(folderRoot.length + 1) : rel;
          deleteScannedEntry(sharedKnowledge, relLabel);
        };

        // Debounce the watcher event handlers to at most 1 broadcast per 500ms
        const debouncedRefreshFile = (uri: vscode.Uri) => {
          if (instructionScannerDebounceTimer) clearTimeout(instructionScannerDebounceTimer);
          instructionScannerDebounceTimer = setTimeout(() => {
            void refreshFile(uri);
            instructionScannerDebounceTimer = null;
          }, 500);
        };

        const debouncedRemoveFile = (uri: vscode.Uri) => {
          if (instructionScannerDebounceTimer) clearTimeout(instructionScannerDebounceTimer);
          instructionScannerDebounceTimer = setTimeout(() => {
            removeFile(uri);
            instructionScannerDebounceTimer = null;
          }, 500);
        };

        watcher.onDidCreate(debouncedRefreshFile);
        watcher.onDidChange(debouncedRefreshFile);
        watcher.onDidDelete(debouncedRemoveFile);
        context.subscriptions.push(watcher);

        // Re-scan when workspace folders change (multi-root add/remove).
        context.subscriptions.push(
          vscode.workspace.onDidChangeWorkspaceFolders(() => {
            void rescanAll();
          }),
        );

        // Suppress unused-var warning: EXCLUDE_GLOB is referenced via findFiles inside scanInstructionFiles.
        void EXCLUDE_GLOB;
        // Suppress unused-var warning: keyForScannedFile exported for tests.
        void keyForScannedFile;
      });
    }
  }

  /** Broadcast current knowledge to the webview using the effective plan ID. */
  function broadcastKnowledge(): void {
    if (!webviewRef.current) return;
    const entries = sharedKnowledge.getAllEntries(webviewPlanId());
    webviewRef.current.postMessage({ type: 'knowledge-update', workspace: entries.workspace, plan: entries.plan });
  }

  // Persist shared knowledge on change. SharedKnowledgeStore already wrote through to
  // SQLite when attached; globalState is only the fallback copy.
  sharedKnowledge.onChange(() => {
    if (knowledgeUsesGlobalState) {
      void context.globalState.update(LEGACY_KNOWLEDGE_KEY, sharedKnowledge.serializeWorkspace());
    } else {
      scheduleKnowledgeDbSave?.();
    }
    broadcastKnowledge();
  });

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

  // Track plan statuses so we can detect completion transitions
  const prevPlanStatuses = new Map<string, string>();

  function schedulePlanBoardsPersist(): void {
    if (!ownsPort) return;
    if (planBoardsPersistTimer) clearTimeout(planBoardsPersistTimer);
    planBoardsPersistTimer = setTimeout(() => {
      void context.globalState.update('planBoards', planBoardManager.serialize());
      void context.globalState.update('modelTierStats', modelTierManager?.serialize());
      planBoardsPersistTimer = null;
    }, 1000);
  }
  planBoardsPersistFlush = () => {
    if (planBoardsPersistTimer) {
      clearTimeout(planBoardsPersistTimer);
      planBoardsPersistTimer = null;
      void context.globalState.update('planBoards', planBoardManager.serialize());
      void context.globalState.update('modelTierStats', modelTierManager?.serialize());
    }
  };

  // Forward plan changes to webview + persist to globalState + sync checkboxes to file
  planBoardManager.onChange((_boards, changedPlanId) => {
    // Debounce globalState persistence to 1 s windows (coalesces rapid task updates)
    schedulePlanBoardsPersist();

    // Write back checkbox status for the changed plan (coalesced, lock-aware, self-write hashed)
    if (changedPlanId) {
      const changedBoard = planBoardManager.getPlan(changedPlanId);
      const sync = planBoardManager.getSourceFileSync(changedPlanId);
      if (ownsPort && changedBoard && sync && !changedBoard.sourceMissing && sync.sourceFile && sync.sourceFile !== 'inline') {
        planWriteBack.schedule(changedPlanId, sync.sourceFile, sync.taskStatuses);
      }
    }

    if (!webviewRef.current) return;
    const allPlans = planBoardManager.getAllPlans();
    webviewRef.current.postMessage({
      type: 'plans-update',
      plans: allPlans.map((p) => ({
        id: p.id, name: p.name, status: p.status,
        totalTasks: p.tasks.length,
        doneTasks: p.tasks.filter((t) => t.status === 'done').length,
        lastUpdatedAt: p.lastUpdatedAt,
      })),
      // Send the changed plan in full so the Kanban updates
      activePlan: changedPlanId ? planToView(planBoardManager.getPlan(changedPlanId)!) : undefined,
    });

    // Re-broadcast knowledge when the active/viewed plan changes so the
    // Knowledge tab shows entries scoped to the correct plan.
    broadcastKnowledge();

    // Detect plan completion transition → send synthesis beams
    if (changedPlanId) {
      const board = planBoardManager.getPlan(changedPlanId);
      if (board) {
        const prevStatus = prevPlanStatuses.get(changedPlanId);
        if (board.status === 'completed' && prevStatus !== 'completed' && board.orchestratorAgentId) {
          const workerIds = [...new Set(board.tasks.filter(t => t.assignee && t.assignee !== board.orchestratorAgentId).map(t => t.assignee!))];
          webviewRef.current.postMessage({
            type: 'plan-completed',
            orchestratorAgentId: board.orchestratorAgentId,
            workerAgentIds: workerIds,
          });
        }
        prevPlanStatuses.set(changedPlanId, board.status);

      }
    }

    // Broadcast orchestrator map on ANY plan change (not just completion)
    const orchIds: Record<string, boolean> = {};
    for (const p of allPlans) {
      if (p.orchestratorAgentId && p.status === 'active') {
        orchIds[p.orchestratorAgentId] = true;
      }
    }
    const orchPayload = { orchestratorAgentIds: orchIds, orchestratorMap: planBoardManager.getOrchestratorMap() };
    const orchHash = JSON.stringify(orchPayload);
    if (orchHash !== lastOrchestratorHash) {
      lastOrchestratorHash = orchHash;
      webviewRef.current.postMessage({ type: 'orchestrator-update', ...orchPayload });
    }
  });

  // Record completed tasks for agent profiling
  planBoardManager.onTaskComplete((task, planId) => {
    if (!task.assignee) return;
    const agent = agentStateManager.getAgent(task.assignee);
    const metrics = metricsEngine.getMetrics(task.assignee);

    // Derive agent type: try state manager first, then infer from agent ID pattern
    let agentType = agent?.type ?? 'unknown';
    if (agentType === 'unknown') {
      const id = task.assignee.toLowerCase();
      if (id.includes('claude')) agentType = 'claude-code';
      else if (id.includes('opencode') || id.includes('crush')) agentType = 'opencode';
      else if (id.includes('copilot')) agentType = 'copilot';
      else if (id.includes('cursor')) agentType = 'cursor';
    }

    agentProfiler.recordTask({
      taskId: task.id,
      planId,
      agentId: task.assignee,
      agentType,
      agentName: task.assigneeName ?? task.assignee,
      role: task.role,
      claimedAt: task.claimedAt ?? Date.now(),
      completedAt: Date.now(),
      status: task.status === 'done' ? 'done' : 'failed',
      durationMs: task.claimedAt ? Date.now() - task.claimedAt : 0,
      inputTokens: metrics?.inputTokens ?? 0,
      outputTokens: metrics?.outputTokens ?? 0,
      estimatedCostUsd: metrics?.estimatedCostUsd ?? 0,
      toolCalls: metrics?.toolCalls ?? 0,
      errorCount: metrics?.errorCount ?? 0,
    });
    void context.globalState.update('agentProfiles', agentProfiler.serialize());
  });

  // ── System-notice suppression state ────────────────────────────────────────
  // Event Horizon's own messages share an inbox with real agent-to-agent
  // traffic, so every notice below is deduped at the source. Without this, a
  // peer message ends up buried under hundreds of identical system notices.

  /** agentId → the active-plan set it was last told about. */
  const planNoticeSignatures = new Map<string, string>();
  /** "agentId|taskId" pairs that already received role instructions. */
  const roleNoticesSent = new Set<string>();
  /** Dedupe state for worker-failure escalations (see orchestratorNotifier). */
  const failureNoticeTimes = new Map<string, number>();

  // Send role instructions when a task with a role is claimed.
  // Once per agent+task — a re-claim or reassignment of the same task would
  // otherwise resend the identical instruction block.
  planBoardManager.onTaskClaim((task, _planId) => {
    if (!task.assignee) return;

    // Give orchestrated workers a handle named after the work they took on, so
    // a peer can reach "reviewer-2.1" instead of looking up a session ID.
    if (task.role && !messageQueue.getHandleRoute(task.assignee)) {
      const cwd = agentStateManager.getAgent(task.assignee)?.cwd
        ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      messageQueue.claimHandle(
        task.assignee, cwd, `${task.role}-${task.id}`,
        (holder) => !!agentStateManager.getAgent(holder),
      );
    }

    if (!task.role) return;
    const noticeKey = `${task.assignee}|${task.id}`;
    if (roleNoticesSent.has(noticeKey)) return;
    const instructions = roleManager.getInstructionsForRole(task.role);
    const skills = roleManager.getSkillsForRole(task.role);
    const role = roleManager.getRole(task.role);
    if (!instructions && skills.length === 0) return;
    const parts: string[] = [];
    if (role) parts.push(`**Role assigned: ${role.name}**`);
    if (instructions) parts.push(instructions);
    if (skills.length > 0) parts.push(`Recommended skills: ${skills.map(s => '/' + s.replace('eh-', 'eh:')).join(', ')}`);
    roleNoticesSent.add(noticeKey);
    messageQueue.send('event-horizon', 'Event Horizon', task.assignee, parts.join('\n\n'));
  });

  // Cancel handshake: tell the assignee to stop and confirm with status 'aborted'
  planBoardManager.onTaskCancelling((task, planId) => {
    if (!task.assignee) return;
    const planName = planBoardManager.getPlan(planId)?.name ?? planId;
    sendFromEH(task.assignee,
      `Task ${task.id} in plan ${planName} was cancelled by the orchestrator (${task.cancelReason ?? 'no reason given'}). ` +
      `Stop work, revert uncommitted changes for it, then call eh_update_task(task_id: ${task.id}, status: 'aborted').`);
  });

  // Auto-confirm cancellations whose assignee is gone (heartbeat 'lost')
  // After a window reload the heartbeat map is empty, so every still-live worker
  // reads as 'lost' until it sends its next event. Hold off until workers have
  // had time to check in, or their persisted cancellations get auto-aborted.
  const CANCEL_SWEEP_GRACE_MS = 5 * 60_000;
  const cancelSweepStartedAt = Date.now();
  const cancellingSweepInterval = setInterval(() => {
    if (Date.now() - cancelSweepStartedAt < CANCEL_SWEEP_GRACE_MS) return;
    const lostByAgent = new Map<string, Array<{ planId: string; planName: string; orchestrator: string | null; taskId: string }>>();
    for (const board of planBoardManager.getAllPlans()) {
      for (const t of board.tasks) {
        if (t.status !== 'cancelling' || !t.assignee) continue;
        if (heartbeatManager.getStatus(t.assignee) !== 'lost') continue;
        const list = lostByAgent.get(t.assignee) ?? [];
        list.push({ planId: board.id, planName: board.name, orchestrator: board.orchestratorAgentId, taskId: t.id });
        lostByAgent.set(t.assignee, list);
      }
    }
    for (const [agentId, tasks] of lostByAgent) {
      const removed = new Set(planBoardManager.confirmAbortForLostAgent(agentId));
      for (const t of tasks) {
        if (!removed.has(t.taskId) || !t.orchestrator) continue;
        sendFromEH(t.orchestrator,
          `Task ${t.taskId} in plan ${t.planName} was cancelling, but its assignee ${agentId} is lost (no heartbeat). ` +
          'Event Horizon confirmed the abort and removed the task; check the working tree for leftover changes.');
      }
    }
  }, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(cancellingSweepInterval) });

  // Build a merged agentId→role map from both the spawn registry (spawned agents)
  // and the role manager (hook-connected agents that claimed roles via MCP).
  function buildAgentRoleMap(): Record<string, string> {
    return { ...roleManager.getAgentIdToRoleMap(), ...spawnRegistry.getAgentRoleMap() };
  }

  // Persist role changes
  roleManager.onChange(() => {
    void context.globalState.update('agentRoles', roleManager.serialize());
    // Forward to webview
    if (webviewRef.current) {
      webviewRef.current.postMessage({
        type: 'roles-update',
        roles: roleManager.getAllRoles(),
        assignments: roleManager.getAllAssignments(),
        profiles: agentProfiler.getAllProfiles(),
        agentRoleMap: buildAgentRoleMap(),
      });
    }
  });

  // ── Agent lifecycle ─────────────────────────────────────────────────────────
  // The lifecycle manager is the single authority on agent death. Every death
  // signal (process exit, SessionEnd, OpenCode session.deleted, heartbeat loss,
  // manual purge) goes through registerSignal(); its onTerminate below is the
  // only place an `agent.terminate` event is created.
  const lifecycleManager = new AgentLifecycleManager({
    hasActiveTask: (agentId) => planBoardManager.getAllPlans().some((plan) =>
      plan.tasks.some((t) => t.assignee === agentId && (t.status === 'claimed' || t.status === 'in_progress'))),
    heartbeat: heartbeatManager,
    knownAgentIds: () => agentStateManager.getAllAgents().map((a) => a.id),
    isProcessAlive: (agentId) => spawnRegistry.isProcessAlive(agentId),
    isSpawnedNonInteractive: (agentId) => spawnRegistry.isSpawnedNonInteractive(agentId),
  });
  // Explicit purges (MCP tool and command) include stale-but-not-yet-lost agents.
  const purgeStaleAgents = (): string[] => lifecycleManager.purgeStale({ includeStale: true });
  setMcpPurgeStaleAgents(purgeStaleAgents);

  /**
   * What triggered a pending termination, so the emitted event keeps the
   * original name/type/payload (e.g. a SessionEnd's final token counts).
   * Set just before a registerSignal() call and cleared right after — immediate
   * signals terminate synchronously.
   */
  const terminateOrigins = new Map<string, Pick<AgentEvent, 'agentName' | 'agentType'> & Partial<Pick<AgentEvent, 'timestamp' | 'payload'>>>();

  function signalWithOrigin(
    agentId: string,
    signal: DeathSignal,
    origin: Pick<AgentEvent, 'agentName' | 'agentType'> & Partial<Pick<AgentEvent, 'timestamp' | 'payload'>>,
  ): void {
    terminateOrigins.set(agentId, origin);
    try {
      lifecycleManager.registerSignal(agentId, signal);
    } finally {
      terminateOrigins.delete(agentId);
    }
  }

  lifecycleManager.onTerminate((agentId, reason) => {
    costTracker.evict(agentId);
    lastCostTokens.delete(agentId);
    const origin = terminateOrigins.get(agentId);
    const agent = agentStateManager.getAgent(agentId);
    const payload: Record<string, unknown> = origin?.payload ? { ...origin.payload } : { synthetic: true };
    if (payload.reason === undefined) payload.reason = reason;
    payload.lifecycleReason = reason;
    payload.lifecycle = true;
    onAgentEvent({
      id: `lifecycle-terminate-${agentId}-${Date.now()}`,
      agentId,
      agentName: origin?.agentName ?? agent?.name ?? agentId,
      agentType: (origin?.agentType ?? agent?.type ?? 'unknown') as import('@event-horizon/core').AgentType,
      type: 'agent.terminate',
      timestamp: origin?.timestamp ?? Date.now(),
      payload,
    });
    cleanupTerminatedAgent(agentId);
  });

  // A spawned agent's process exiting or its terminal closing is a hard death
  // signal — AgentStateManager, SQLite, and the webview learn via onTerminate.
  spawnRegistry.onAgentExit((agentId, info, reason) => {
    const agent = agentStateManager.getAgent(agentId);
    signalWithOrigin(agentId, reason, {
      agentName: agent?.name ?? info.terminalName,
      agentType: (agent?.type ?? info.type) as import('@event-horizon/core').AgentType,
    });
  });

  // Rebroadcast role map whenever the spawn registry changes (spawn/stop)
  spawnRegistry.onChange(() => {
    if (webviewRef.current) {
      webviewRef.current.postMessage({
        type: 'roles-update',
        roles: roleManager.getAllRoles(),
        assignments: roleManager.getAllAssignments(),
        profiles: agentProfiler.getAllProfiles(),
        agentRoleMap: buildAgentRoleMap(),
      });
    }
  });

  // Restore session store from globalState
  const savedSessions = context.globalState.get<Record<string, string>>('sessionStore');
  if (savedSessions) sessionStore.restore(savedSessions);

  // Restore budget state from globalState
  const savedBudget = context.globalState.get<ReturnType<typeof budgetManager.serialize>>('budgetState');
  if (savedBudget) budgetManager.restore(savedBudget);

  // Apply budget warning threshold from settings
  const budgetThreshold = vscode.workspace.getConfiguration('eventHorizon').get<number>('budgetWarningThreshold', 0.8);
  budgetManager.setWarningThreshold(budgetThreshold);

  // Set budget limits from plan metadata when plans load
  planBoardManager.onChange((boards) => {
    for (const board of boards.values()) {
      if (board.maxBudgetUsd != null && board.maxBudgetUsd > 0) {
        budgetManager.setLimit(board.id, board.maxBudgetUsd);
      }
    }
    void context.globalState.update('budgetState', budgetManager.serialize());
  });

  // Wire showBudgetRequest callback — will be passed to MCP server via initMcpServer deps
  // The MCP server is already initialized above, so we set the callback on the deps directly
  import('./eventServer.js').then((es) => {
    const mcp = es._getMcpServer();
    if (mcp) {
      const mcpDeps = (mcp as unknown as { deps: Record<string, unknown> }).deps;
      // Share the file-read cache with the MCP server. McpServer declares it
      // optional and reads it lazily (ContextCurator is built at tool-call time),
      // so setting it on deps post-construction is sufficient — the same pattern
      // used for showBudgetRequest below.
      mcpDeps.fileReadCache = fileReadCache;
      mcpDeps.showBudgetRequest = async (planId: string, currentLimit: number, requestedAmount: number, reason: string) => {
        const answer = await vscode.window.showInformationMessage(
          `Budget increase requested for plan "${planId}": $${currentLimit.toFixed(2)} -> $${requestedAmount.toFixed(2)}. Reason: ${reason}`,
          'Yes', 'No',
        );
        return answer === 'Yes';
      };
    }
  }).catch(() => { /* ignore */ });

  // ── Heartbeat checking interval ──────────────────────────────────────────
  const heartbeatCheckInterval = setInterval(() => {
    const allBeats = heartbeatManager.getAll();
    if (allBeats.length === 0) return;

    // Update agent states with heartbeat status
    for (const beat of allBeats) {
      const agent = agentStateManager.getAgent(beat.agentId);
      if (agent) {
        // Directly modify the heartbeatStatus on the agent state
        const current = agentStateManager.getAgent(beat.agentId);
        if (current && current.heartbeatStatus !== beat.status) {
          // Use a lightweight update — set on the object directly
          (current as { heartbeatStatus: string }).heartbeatStatus = beat.status;
        }
      }
    }

    // A 'lost' heartbeat (>5 min silence) is reported to the lifecycle manager,
    // never acted on here. Silence is not evidence an agent is gone — an idle
    // session sends nothing — so the signal only makes the agent a purge
    // candidate. Re-signalling every tick is idempotent.
    for (const beat of allBeats) {
      if (beat.status === 'lost') lifecycleManager.registerSignal(beat.agentId, 'heartbeat-lost');
    }

    // Forward heartbeat statuses to webview
    if (webviewRef.current) {
      const heartbeats: Record<string, string> = {};
      for (const beat of allBeats) {
        heartbeats[beat.agentId] = beat.status;
      }
      const hbHash = JSON.stringify(heartbeats);
      if (hbHash !== lastHeartbeatHash) {
        lastHeartbeatHash = hbHash;
        webviewRef.current.postMessage({ type: 'heartbeat-update', heartbeats });
      }
    }
  }, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(heartbeatCheckInterval) });

  // ── Periodic trace broadcast (every 5s) ────────────────────────────────────
  const traceBroadcastInterval = setInterval(() => {
    if (!webviewRef.current) return;
    if (traceStore.size === 0) return;
    const spans = traceStore.getSpans(undefined, undefined, 100);
    const aggregate = traceStore.getAggregate();
    const trHash = JSON.stringify({ spans, aggregate });
    if (trHash === lastTracesHash) return;
    lastTracesHash = trHash;
    webviewRef.current.postMessage({ type: 'traces-update', spans, aggregate });
  }, 5_000);
  context.subscriptions.push({ dispose: () => clearInterval(traceBroadcastInterval) });

  // ── Status bar — live agent count ──────────────────────────────────────────
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBarItem.command = 'eventHorizon.focusWaitingAgent';
  statusBarItem.tooltip = 'Event Horizon — Open Universe';
  statusBarItem.text = '$(rocket) 0 agents';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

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

  // ── Claude Code transcript watchers (per session) ──────────────────────────
  // Maps session ID → active TranscriptWatcher. Watchers provide richer events
  // than hooks alone (waiting ring, token usage, tool details from JSONL).
  const transcriptWatchers = new Map<string, TranscriptWatcher>();

  // ── OpenCode SSE watchers (per session) ────────────────────────────────────
  // NOTE: SSE watchers are currently disabled - hooks provide subagent events
  // via session.created with parentID. Keeping infrastructure for future use.
  const openCodeSSEWatchers = new Map<string, OpenCodeSSEWatcher>();

  // /** Events from OpenCode SSE watcher bypass hooks — route directly to webview. */
  // function onOpenCodeSSEEvent(event: AgentEvent): void {
  //   metricsEngine.process(event);
  //   agentStateManager.apply(event);
  //   if (webviewRef.current) {
  //     webviewRef.current.postMessage({ type: 'event', payload: event });
  //   }
  //   updateBadge(agentStateManager);
  // }

  // ── Transcript-based smart lock release ────────────────────────────────────
  // Track last locked file per agent for smart release: when an agent writes to
  // a DIFFERENT file, release the previous lock automatically.
  const lastLockedFileByAgent = new Map<string, string>();

  /**
   * Charge a cost change to every active plan the agent works in. Sources report
   * cumulative totals, so this records the delta from CostTracker, never the raw
   * payload value (which re-added the whole session cost on every event).
   */
  function recordBudget(agentId: string, agentName: string, deltaUsd: number, deltaTokens: number): void {
      const activePlans = planBoardManager.getAllPlans().filter((p) => p.status === 'active');
      for (const plan of activePlans) {
        const isAgentInPlan = plan.tasks.some((t) => t.assignee === agentId);
        if (isAgentInPlan) {
          budgetManager.recordCost(plan.id, agentId, deltaUsd, deltaTokens);
          void context.globalState.update('budgetState', budgetManager.serialize());

          // Check budget and halt (hard mode) or warn.
          if (budgetManager.shouldHalt(plan.id)) {
            // Hard enforcement + over budget — actually stop the offending agent,
            // using the same mechanism as eh_stop_agent (spawnRegistry.stop).
            void spawnRegistry.stop(agentId).catch(() => { /* already gone */ });
            // Notify the webview that this agent was paused for budget reasons.
            webviewRef.current?.postMessage({
              type: 'agent-paused',
              agentId: agentId,
              reason: 'budget',
            });
            // Keep the existing budget-exceeded signal for any listeners relying on it.
            webviewRef.current?.postMessage({
              type: 'budget-exceeded',
              planId: plan.id,
              agentId: agentId,
            });
            void vscode.window.showWarningMessage(
              `Agent ${agentName} stopped — plan budget exceeded.`,
            );
          } else if (budgetManager.isExceeded(plan.id)) {
            // Warn mode (or off): budget is over but we do not force-stop agents.
            void vscode.window.showWarningMessage(
              `Budget exceeded for plan "${plan.name}" — consider pausing agents.`,
            );
            webviewRef.current?.postMessage({
              type: 'budget-exceeded',
              planId: plan.id,
              agentId: agentId,
            });
          } else if (budgetManager.isWarning(plan.id)) {
            const summary = budgetManager.getRemaining(plan.id);
            void vscode.window.showWarningMessage(
              `Budget warning for plan "${plan.name}": ${Math.round(summary.percentUsed * 100)}% used ($${summary.spent.toFixed(2)} of $${summary.limit.toFixed(2)}).`,
            );
          }
        }
      }
  }

  /** Last cumulative token count seen per agent, for budget token deltas. */
  const lastCostTokens = new Map<string, number>();

  function broadcastCostTotals(): void {
    webviewRef.current?.postMessage({
      type: 'cost-totals',
      totalUsd: costTracker.grandTotal(),
      byAgent: Object.fromEntries(costTracker.ledger.allTotals()),
    });
  }

  /**
   * The single path for cost: resolve by source precedence, persist to the ledger,
   * show the agent total, and charge only the change to plan budgets.
   */
  function applyCost(event: AgentEvent): void {
    const sample = costSampleFromEvent(event);
    if (sample) applyCostSample(sample, event.agentName);
  }

  /** Same as applyCost, for producers that report cost without an AgentEvent (OTLP, statusLine). */
  function applyCostSample(sample: CostSample, agentName: string): void {
    const agentId = sample.agentId;
    const update = costTracker.record(sample);
    if (!update) return;
    metricsEngine.setResolvedCost(agentId, update.totalUsd, update.estimated);
    // The webview's per-agent cost comes only from here, never from raw payloads.
    webviewRef.current?.postMessage({ type: 'agent-cost', agentId, costUsd: update.totalUsd, estimated: update.estimated });
    const tokens = (sample.tokens?.input ?? 0) + (sample.tokens?.output ?? 0);
    const deltaTokens = Math.max(0, tokens - (lastCostTokens.get(agentId) ?? 0));
    if (tokens > 0) lastCostTokens.set(agentId, Math.max(tokens, lastCostTokens.get(agentId) ?? 0));
    if (update.deltaUsd !== 0) recordBudget(agentId, agentName, update.deltaUsd, deltaTokens);
    broadcastCostTotals();
  }

  /** Events from transcript watcher bypass hooks — route directly to webview. */
  function onTranscriptEvent(event: AgentEvent): void {
    applyLifecycleClassification(lifecycleManager, event);
    // Feed transcript events to TokenAnalyzer — they carry the real per-turn
    // token deltas, so without this the Costs tab stays empty forever for
    // Claude Code sessions (hooks alone only report tokens on Stop).
    tokenAnalyzer.onEvent(event);
    // Persist transcript events too so replay / search work across reloads
    if (ehDatabase) {
      try {
        const workspace = (event.payload?.cwd as string) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        ehDatabase.queueInsert(event, workspace, deriveEventCategory(event.type));
      } catch { /* persistence failure should never block event processing */ }
    }
    metricsEngine.process(event);
    applyCost(event);
    agentStateManager.apply(event);
    broadcastEvent(event);
    updateStatusBar();

    // Smart lock release: agent idle (end_turn) → release all locks
    if (event.type === 'agent.idle') {
      lockManager.releaseAll(event.agentId);
      lastLockedFileByAgent.delete(event.agentId);
    }

    // Smart lock release: agent writes to a different file → release previous lock
    if (event.type === 'tool.call' && event.payload?.filePath) {
      const filePath = event.payload.filePath as string;
      const toolName = event.payload.toolName as string | undefined;
      const isWrite = toolName === 'Write' || toolName === 'WriteFile' || toolName === 'Edit' || toolName === 'MultiEdit';
      if (isWrite) {
        // Attribute the write so the plan watcher knows who edited a plan file
        const cwd = (event.payload?.cwd as string | undefined) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const absWritePath = path.isAbsolute(filePath) || !cwd ? filePath : path.resolve(cwd, filePath);
        planEditAuthority.recordWrite(event.agentId, absWritePath);
        const lastFile = lastLockedFileByAgent.get(event.agentId);
        if (lastFile && lastFile !== filePath) {
          lockManager.release(lastFile, event.agentId);
        }
        lastLockedFileByAgent.set(event.agentId, filePath);
      }
    }
  }

  // ── Copilot subagent session tracking ──────────────────────────────────────
  // Copilot SubagentStart/SubagentStop use the subagent's session_id, not the
  // parent's. We remap subagent events to the parent so they appear as moons
  // on the parent planet instead of spawning a separate planet.
  const subagentToParent = new Map<string, string>();
  let lastRunSubagentParent: string | null = null;

  /**
   * Death signal for an `agent.terminate` that arrived from outside the
   * lifecycle manager (connector SessionEnd / session.deleted, MCP purge).
   */
  function terminateSignalFor(event: AgentEvent): DeathSignal {
    const reason = event.payload?.reason;
    if (reason === 'mcp-purge' || reason === 'manual-purge') return 'user-purge';
    if (event.agentType === 'opencode') return 'opencode-session-deleted';
    return 'session-end';
  }

  function onAgentEvent(event: AgentEvent): void {
    // ── Lifecycle routing ──
    // An incoming agent.terminate is only a signal; the lifecycle manager's
    // onTerminate re-enters here with the one real terminate event.
    if (event.type === 'agent.terminate' && !event.payload?.lifecycle) {
      signalWithOrigin(event.agentId, terminateSignalFor(event), event);
      return;
    }
    if (event.type === 'agent.spawn') {
      // The OpenCode plugin re-sends session.created every 30s. For an agent the
      // lifecycle manager already retired, that must not resurrect the planet.
      if (event.payload?.heartbeat === true && !lifecycleManager.isAlive(event.agentId)) return;
      // A resumed session keeps its id — clear any earlier termination.
      lifecycleManager.revive(event.agentId);
    } else if (event.type !== 'agent.terminate') {
      applyLifecycleClassification(lifecycleManager, event);
    }

    // Feed event to TokenAnalyzer for cost insights
    tokenAnalyzer.onEvent(event);

    // ── Persist event to SQLite (verbatim, MemPalace principle) ──
    if (ehDatabase) {
      try {
        const workspace = (event.payload?.cwd as string)
          ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const category = deriveEventCategory(event.type);
        ehDatabase.queueInsert(event, workspace, category);

        // Track agent sessions
        if (event.type === 'agent.spawn') {
          // Reuse an existing open session if one exists (prevents row explosion
          // when agent.spawn fires multiple times for the same agent, since the
          // primary key is (agent_id, session_start)).
          const openSession = ehDatabase.getOpenSession(event.agentId);
          if (!openSession) {
            ehDatabase.upsertSession({
              agentId: event.agentId,
              agentName: event.agentName,
              agentType: event.agentType,
              sessionStart: event.timestamp,
              cwd: (event.payload?.cwd as string) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
              totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount: 1,
            });
          }
        } else if (event.type === 'agent.terminate' || event.type === 'agent.idle') {
          // Update session end + stats on terminate/idle
          const session = ehDatabase.getOpenSession(event.agentId);
          if (session) {
            ehDatabase.upsertSession({
              ...session,
              sessionEnd: event.type === 'agent.terminate' ? event.timestamp : undefined,
              totalTokensIn: session.totalTokensIn + ((event.payload?.inputTokens as number) ?? 0),
              totalTokensOut: session.totalTokensOut + ((event.payload?.outputTokens as number) ?? 0),
              // Cost is cumulative per session — take the ledger total, don't re-add it.
              totalCostUsd: Math.max(session.totalCostUsd, costTracker.ledger.totalForSession(event.agentId)),
              eventCount: session.eventCount + 1,
            });
          }
        }
      } catch { /* persistence failure should never block event processing */ }
    }

    // Inject workspace cwd if the agent/event doesn't provide a meaningful one.
    // OpenCode's VS Code extension can send cwd="/" when the project path resolves
    // to the filesystem root (e.g. URL pathname from file:///). Treat root-only
    // paths as missing so the workspace folder fallback kicks in.
    const rawCwd = event.payload?.cwd as string | undefined;
    const isMeaninglessCwd = !rawCwd || rawCwd === '/' || /^[A-Z]:\\?$/i.test(rawCwd);
    if (isMeaninglessCwd) {
      const primaryFolder = vscode.workspace.workspaceFolders?.[0];
      if (primaryFolder) {
        event = { ...event, payload: { ...event.payload, cwd: primaryFolder.uri.fsPath } };
      }
    }

    // Give this session a readable, unique address the first time we see it —
    // `event-horizon-claude-143022` rather than a 40-character session ID.
    // Assigned once and kept for the session's entire life, however long it
    // idles; nothing here expires it.
    messageQueue.ensureAlias(
      event.agentId,
      projectRootFor(event.payload?.cwd as string | undefined),
      event.agentType,
      event.timestamp,
    );

    // When a transcript watcher is active for this Claude Code agent, skip hook
    // events that the watcher covers with better accuracy. Hooks still handle:
    // - agent.spawn / agent.terminate (session lifecycle)
    // - Events for non-Claude agents (Copilot, OpenCode)
    // - The initial Stop event that triggers watcher creation
    if (event.agentType === 'claude-code' && !event.payload?.fromTranscript) {
      const hasWatcher = transcriptWatchers.has(event.agentId);
      if (hasWatcher) {
        const hookOnlyTypes: Set<string> = new Set(['agent.spawn', 'agent.terminate']);
        // Let transcript_path-carrying events through (they start the watcher)
        const hasTranscriptPath = !!(event.payload?.transcriptPath);
        if (!hookOnlyTypes.has(event.type) && !hasTranscriptPath) {
          return; // Transcript watcher handles this event type
        }
      }
    }

    // NOTE: SSE watcher filtering disabled - hooks now provide all subagent events
    // via session.created with parentID. Keeping code commented for future use.
    // if (event.agentType === 'opencode' && !event.payload?.fromSSE) {
    //   const sseWatcher = openCodeSSEWatchers.get(event.agentId);
    //   if (sseWatcher?.isConnected()) {
    //     const sseHandledTypes: Set<string> = new Set(['task.start', 'task.complete', 'agent.waiting']);
    //     const hasServerUrl = !!(event.payload?.serverUrl);
    //     if (sseHandledTypes.has(event.type) && event.payload?.isSubagent && !hasServerUrl) {
    //       return; // SSE watcher handles subagent events
    //     }
    //   }
    // }

    // Track parent→subagent relationship for Copilot:
    // 1) PreToolUse with tool_name "runSubagent" = parent is about to spawn
    if (event.type === 'tool.call' && event.payload?.toolName === 'runSubagent') {
      lastRunSubagentParent = event.agentId;
    }
    // 2) SubagentStart: map the subagent session to the parent
    if (event.payload?.isSubagent && event.payload?.subagentSessionId && lastRunSubagentParent) {
      subagentToParent.set(String(event.payload.subagentSessionId), lastRunSubagentParent);
      lastRunSubagentParent = null;
    }

    // Remap subagent events to the parent agent
    const parentId = subagentToParent.get(event.agentId);
    if (parentId) {
      // Subagent permission/waiting events should not affect the parent —
      // the parent's own session fires PermissionRequest when IT needs input.
      if (event.type === 'agent.waiting') return;
      // Clean up mapping when subagent terminates
      if (event.type === 'agent.terminate') {
        subagentToParent.delete(event.agentId);
      }
      event = { ...event, agentId: parentId };
    }

    metricsEngine.process(event);
    applyCost(event);
    agentStateManager.apply(event);
    broadcastEvent(event);
    wsBroadcast(event);
    updateStatusBar();

    // ── Push worker errors to the orchestrator so they can react ──
    notifyOrchestratorsOfFailure(event, planBoardManager.getAllPlans(), messageQueue, {
      recent: failureNoticeTimes,
    });

    // ── Rate extension prompt (one-time, after 2+ agents connect) ──
    if (event.type === 'agent.spawn' && !ratingPromptShown) {
      const agents = agentStateManager.getAllAgents();
      if (agents.length >= 2 && !context.globalState.get<boolean>('ratingPromptShown')) {
        ratingPromptShown = true;
        void context.globalState.update('ratingPromptShown', true);
        void vscode.window.showInformationMessage(
          'Event Horizon: You\'re running multiple agents! If the extension is useful, a rating on the Marketplace helps others find it.',
          'Rate it',
          'Maybe later'
        ).then((choice) => {
          if (choice === 'Rate it') {
            void vscode.env.openExternal(vscode.Uri.parse(
              'https://marketplace.visualstudio.com/items?itemName=HeytalePazguato.event-horizon-vscode&ssr=false#review-details'
            ));
          }
        });
      }
    }

    // ── Trace span tracking ──
    const runId = event.agentId; // session_id for correlation
    if (event.type === 'tool.call') {
      const toolName = (event.payload?.toolName as string) ?? 'unknown';
      traceStore.startSpan('tool_call', toolName, event.agentId, runId, {
        toolName,
        filePath: event.payload?.filePath,
        isSkill: event.payload?.isSkill,
      });
    } else if (event.type === 'tool.result') {
      const toolName = (event.payload?.toolName as string) ?? 'unknown';
      const spanId = traceStore.findInflight(event.agentId, 'tool_call', toolName);
      if (spanId) traceStore.endSpan(spanId, { result: 'completed' });
    } else if (event.type === 'task.start') {
      const taskName = (event.payload?.taskId as string) ?? 'task';
      traceStore.startSpan('task', taskName, event.agentId, runId, {
        isSubagent: event.payload?.isSubagent,
      });
    } else if (event.type === 'task.complete' || event.type === 'task.fail') {
      const taskName = (event.payload?.taskId as string) ?? 'task';
      const spanId = traceStore.findInflight(event.agentId, 'task', taskName);
      if (spanId) traceStore.endSpan(spanId, { status: event.type === 'task.complete' ? 'completed' : 'failed' });
    } else if (event.type === 'agent.spawn') {
      traceStore.startSpan('agent_session', event.agentName, event.agentId, runId, {
        agentType: event.agentType,
        cwd: event.payload?.cwd,
      });
    } else if (event.type === 'agent.idle' || event.type === 'agent.terminate') {
      const spanId = traceStore.findInflight(event.agentId, 'agent_session', event.agentName);
      if (spanId) traceStore.endSpan(spanId, { reason: event.type });
    }

    // ── Compaction event forwarding ──
    if (event.payload?.hookType === 'context_compaction') {
      webviewRef.current?.postMessage({
        type: 'compaction-event',
        agentId: event.agentId,
        preTokens: event.payload.preTokens,
        postTokens: event.payload.postTokens,
        timestamp: event.timestamp,
      });
    }

    // ── MCP server data forwarding (on agent spawn with mcp_servers) ──
    if (event.type === 'agent.spawn' && event.payload?.mcpServers) {
      webviewRef.current?.postMessage({
        type: 'mcp-servers-update',
        agentId: event.agentId,
        servers: event.payload.mcpServers,
      });
    }

    // Focus-on-interaction: auto-focus terminal when agent enters waiting state
    if (event.type === 'agent.waiting') {
      const focusSetting = vscode.workspace.getConfiguration('eventHorizon').get<string>('spawnTerminalFocus', 'focus-on-interaction');
      if (focusSetting === 'focus-on-interaction') {
        const terminal = spawnRegistry.findTerminalForAgent(event.agentId);
        if (terminal) {
          terminal.show(true); // preserveFocus=true to not steal keyboard focus
        }
      }
    }

    // Auto-discovery: notify newly joined agents about active plans.
    //
    // Edge-triggered, not level-triggered. agent.spawn fires far more often
    // than "an agent joined" — session resume, compaction, and every batch-mode
    // re-invocation all emit it — so sending on each one buried real peer
    // messages under hundreds of identical notices. We send only when the set
    // of active plans this agent has been told about actually changes, and skip
    // entirely while an earlier notice is still sitting unread.
    if (event.type === 'agent.spawn') {
      const activePlans = planBoardManager.getAllPlans().filter((p) => p.status === 'active');
      const signature = activePlans.map((p) => p.id).sort().join(',');
      const alreadyTold = planNoticeSignatures.get(event.agentId) === signature;

      if (!alreadyTold && !messageQueue.hasUnreadFrom(event.agentId, 'event-horizon')) {
        let body: string | null = null;
        if (activePlans.length === 1) {
          const plan = activePlans[0];
          const done = plan.tasks.filter((t) => t.status === 'done').length;
          const pending = plan.tasks.filter((t) => t.status === 'pending').length;
          body = `A shared plan "${plan.name}" is active (${done}/${plan.tasks.length} done, ${pending} pending). `
            + 'Use eh_get_plan to see tasks and eh_claim_task to claim work.';
        } else if (activePlans.length > 1) {
          body = `${activePlans.length} active plans available. Use eh_list_plans to see them and eh_get_plan with a plan_id to view tasks.`;
        }
        if (body) {
          messageQueue.send('event-horizon', 'Event Horizon', event.agentId, body);
        }
        // Record even when there was nothing to say, so an agent that joins
        // with no active plans isn't re-evaluated on every later spawn.
        planNoticeSignatures.set(event.agentId, signature);
      }
    }

    // Track file activity for MCP eh_file_activity tool
    if (event.type === 'tool.call' && event.payload?.filePath) {
      const toolName = event.payload.toolName as string | undefined;
      const action: 'read' | 'write' | 'edit' =
        toolName === 'Write' || toolName === 'WriteFile' ? 'write' :
        toolName === 'Edit' || toolName === 'MultiEdit' ? 'edit' : 'read';
      fileActivityTracker.record({
        filePath: event.payload.filePath as string,
        agentId: event.agentId,
        agentName: event.agentName,
        action,
        timestamp: event.timestamp,
      });
    }

    // Populate the shared file-read cache from disk on file-tool events.
    // Read touches load small files into the cache (deduped across agents);
    // write touches invalidate the entry. Everything here is best-effort and
    // must never block event forwarding.
    {
      const toolName = (event.payload?.toolName ?? event.payload?.tool) as string | undefined;
      const isFileTool = event.type === 'tool.call' || event.type === 'tool.result';
      const isReadTouch =
        event.type === 'file.read' ||
        (isFileTool && toolName !== undefined && (toolName === 'Read' || toolName === 'ReadFile'));
      const isWriteTouch =
        event.type === 'file.write' ||
        (isFileTool && toolName !== undefined &&
          (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'WriteFile'));
      if (isReadTouch || isWriteTouch) {
        const rawPath = (event.payload?.filePath ?? event.payload?.file_path ??
          event.payload?.path ?? event.payload?.file) as string | undefined;
        if (rawPath) {
          const baseDir = (event.payload?.cwd as string | undefined) ??
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const abs = path.isAbsolute(rawPath)
            ? rawPath
            : baseDir ? path.resolve(baseDir, rawPath) : path.resolve(rawPath);
          if (isWriteTouch) {
            fileReadCache.invalidate(abs);
          } else {
            const agentId = event.agentId;
            const ts = event.timestamp;
            // Fire-and-forget disk read; try/catch so missing/oversized files never throw.
            void (async () => {
              try {
                const stat = await fsp.stat(abs);
                if (!stat.isFile()) return;
                const existing = fileReadCache.get(abs);
                if (stat.size <= 262144 && (!existing || existing.mtimeMs !== stat.mtimeMs)) {
                  const content = await fsp.readFile(abs, 'utf8');
                  fileReadCache.record(abs, content, stat.mtimeMs, agentId, ts);
                  fileReadCache.prune();
                } else if (existing) {
                  // Already cached (unchanged, or oversized-but-present) — just add this reader.
                  fileReadCache.record(abs, existing.content, existing.mtimeMs, agentId, ts);
                  fileReadCache.prune();
                }
              } catch { /* missing / unreadable / oversized — skip silently */ }
            })();
          }
        }
      }
    }

    // Feed file events to cross-agent correlator for wormhole detection
    if (event.type === 'file.read' || event.type === 'file.write') {
      crossAgentCorrelator.onEvent(event);
    }

    // Record heartbeat on any event (agent is clearly alive if sending events)
    heartbeatManager.beat(event.agentId);


    // Parse Copilot transcript on Stop events for richer metrics (tokens, cost)
    if (event.agentType === 'copilot' && event.type === 'agent.idle') {
      const copilotTranscript = event.payload?.transcriptPath as string | undefined;
      if (copilotTranscript) {
        void fsp.readFile(copilotTranscript, 'utf8').then((raw) => {
          try {
            const data = JSON.parse(raw) as Record<string, unknown>;
            // Extract usage/cost from transcript if available
            const usage = data.usage as Record<string, number> | undefined;
            const turns = (data.turns ?? data.messages) as Array<Record<string, unknown>> | undefined;
            if (usage || turns) {
              let totalInput = usage?.input_tokens ?? 0;
              let totalOutput = usage?.output_tokens ?? 0;
              // Aggregate from turns if top-level usage is missing
              if (!usage && turns) {
                for (const turn of turns) {
                  const u = turn.usage as Record<string, number> | undefined;
                  if (u) {
                    totalInput += u.input_tokens ?? 0;
                    totalOutput += u.output_tokens ?? 0;
                  }
                }
              }
              if (totalInput > 0 || totalOutput > 0) {
                const tokenEvent: AgentEvent = {
                  id: `copilot-tokens-${Date.now()}`,
                  agentId: event.agentId,
                  agentName: event.agentName,
                  agentType: 'copilot',
                  type: 'agent.idle',
                  timestamp: Date.now(),
                  payload: { inputTokens: totalInput, outputTokens: totalOutput, fromTranscript: true },
                };
                metricsEngine.process(tokenEvent);
                broadcastEvent(tokenEvent);
              }
            }
          } catch { /* invalid JSON — skip */ }
        }).catch(() => { /* file not accessible */ });
      }
    }

    // Start transcript watcher for Claude Code agents when we first see a transcript path.
    // The watcher provides richer events (waiting ring, per-turn tokens, tool details)
    // and serves as the primary event source; hooks remain as fallback.
    const transcriptPath = event.payload?.transcriptPath as string | undefined;
    if (transcriptPath && event.agentType === 'claude-code') {
      const sessionId = event.agentId;
      if (!transcriptWatchers.has(sessionId)) {
        const watcher = new TranscriptWatcher(
          transcriptPath,
          event.agentId,
          event.agentName,
          sessionId,
          { onEvent: onTranscriptEvent },
        );
        transcriptWatchers.set(sessionId, watcher);
        watcher.start().catch(() => { /* fallback to hooks */ });
      }
    }

    // ── OpenCode: seed real session spend on first sight ──
    // The connector's accumulator starts at zero and only counts messages that
    // arrive while we're attached, so a session already running (or one that
    // survived a VS Code restart) reported a fraction of what it had spent.
    // The plugin sends its serverUrl, so ask OpenCode for the history once.
    if (event.agentType === 'opencode' && event.payload?.serverUrl) {
      void backfillSessionCost(
        event.agentId,
        event.payload.serverUrl as string,
        event.payload.cwd as string | undefined,
        { log: (message) => console.log(message) },
      ).catch(() => { /* best-effort: never block event processing */ });
    }

    // NOTE: OpenCode SSE watcher is disabled - hooks now provide subagent events
    // via session.created with parentID. Keeping code for potential future use
    // when OpenCode's SSE endpoint becomes more reliable.
    // const serverUrl = event.payload?.serverUrl as string | undefined;
    // if (serverUrl && event.agentType === 'opencode') {
    //   const sessionId = event.agentId;
    //   if (!openCodeSSEWatchers.has(sessionId)) {
    //     const watcher = new OpenCodeSSEWatcher(
    //       serverUrl,
    //       event.agentId,
    //       event.agentName,
    //       event.payload?.cwd as string | undefined,
    //       { onEvent: onOpenCodeSSEEvent },
    //     );
    //     openCodeSSEWatchers.set(sessionId, watcher);
    //     watcher.start().catch(() => { /* fallback to hooks */ });
    //   }
    // }

    // Update sidebar badge with active agent count

  }

  /**
   * Per-agent teardown, run once from lifecycleManager.onTerminate for every
   * termination path (process exit, SessionEnd, session.deleted, purge).
   */
  function cleanupTerminatedAgent(agentId: string): void {
    const watcher = transcriptWatchers.get(agentId);
    if (watcher) {
      watcher.destroy();
      transcriptWatchers.delete(agentId);
    }

    // Release any file locks held by the terminated agent
    releaseAgentLocks(agentId);
    lastLockedFileByAgent.delete(agentId);

    // Allow a re-backfill if this session id reconnects later.
    forgetBackfill(agentId);

    // Forget the plan notice we sent this session. A replacement session gets
    // a fresh ID and should be told about active plans once, on its own.
    planNoticeSignatures.delete(agentId);

    // Addresses are deliberately NOT released here. An agent that idles for
    // a day, or that a watchdog wrongly declares stale, must still be
    // reachable at the address a peer was given. A stopped agent's handle is
    // taken over by its replacement at claim time, which needs no cleanup.

    // Also clean up OpenCode SSE watcher
    const sseWatcher = openCodeSSEWatchers.get(agentId);
    if (sseWatcher) {
      sseWatcher.destroy();
      openCodeSSEWatchers.delete(agentId);
    }

    heartbeatManager.remove(agentId);
  }

  const unsubscribeEventBus = eventBus.on(onAgentEvent);

  // ── Worker silence watchdog ──
  const watchdogTimeoutMin = vscode.workspace.getConfiguration('eventHorizon').get<number>('watchdog.timeoutMinutes', 10);
  const watchdog = new Watchdog({
    spawnRegistry,
    planBoardManager,
    timeoutMs: watchdogTimeoutMin * 60_000,
    emitTaskFail: (agentId, taskId, reason) => {
      const agent = agentStateManager.getAgent(agentId);
      const event: AgentEvent = {
        id: `watchdog-${agentId}-${Date.now()}`,
        timestamp: Date.now(),
        agentId,
        agentName: agent?.name ?? agentId,
        agentType: (agent?.type ?? 'unknown') as AgentEvent['agentType'],
        type: 'task.fail',
        payload: { taskId, reason, source: 'watchdog' },
      };
      eventBus.emit(event);
    },
    reportSilence: (agentId) => lifecycleManager.registerSignal(agentId, 'heartbeat-lost'),
  });
  // Record activity on every event so the watchdog knows the worker is alive
  const unsubscribeWatchdog = eventBus.on((event) => watchdog.onActivity(event.agentId));
  watchdog.start();

  // Forward cost insights to webview every 30 seconds
  // Read context window size from settings
  const contextWindowSetting = vscode.workspace.getConfiguration('eventHorizon').get<number>('contextGauge.windowSize', 200000);
  tokenAnalyzer.setContextWindowSize(contextWindowSetting);

  const costInsightsInterval = setInterval(() => {
    const insights = tokenAnalyzer.getInsights();
    const recommendations = tokenAnalyzer.getRecommendations();
    const contextLayers = tokenAnalyzer.getContextLayers();
    const ciHash = JSON.stringify({ insights, recommendations, contextLayers });
    if (ciHash !== lastCostInsightsHash) {
      lastCostInsightsHash = ciHash;
      webviewRef.current?.postMessage({ type: 'cost-insights-update', insights, recommendations, contextLayers });
    }

    // Log duplicate read warnings
    for (const dup of insights.duplicateReads) {
      if (dup.agents.length > 2) {
        console.log(`[Event Horizon] ${dup.agents.length} agents read ${dup.file} — consider adding to shared knowledge`);
      }
    }
  }, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(costInsightsInterval) });

  // Broadcast wormhole connections every 15 seconds (cross-agent correlation)
  const wormholeInterval = setInterval(() => {
    crossAgentCorrelator.prune();
    const activeWormholes = crossAgentCorrelator.getActiveWormholes();
    const whHash = JSON.stringify(activeWormholes);
    if (whHash !== lastWormholesHash) {
      lastWormholesHash = whHash;
      webviewRef.current?.postMessage({ type: 'wormhole-update', data: { wormholes: activeWormholes } });
    }
  }, 15_000);
  context.subscriptions.push({ dispose: () => clearInterval(wormholeInterval) });

  const ehConfig = vscode.workspace.getConfiguration('eventHorizon');
  // The port setting no longer exists. Remove a saved value without reading it.
  // VS Code allows removing an unregistered key; a rejection (for example unsaved
  // settings) is not worth an error.
  if (ehConfig.inspect('port')?.globalValue !== undefined) {
    ehConfig.update('port', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => {});
  }
  setFileLockingEnabled(ehConfig.get<boolean>('fileLockingEnabled', false));
  setReadInterception(ehConfig.get<boolean>('knowledge.interceptReads', true));

  // Set default worktree isolation from config
  spawnRegistry.setDefaultIsolation(ehConfig.get<boolean>('worktreeIsolation', false) ? 'worktree' : 'none');

  // Re-read settings when changed
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('eventHorizon.fileLockingEnabled')) {
        setFileLockingEnabled(
          vscode.workspace.getConfiguration('eventHorizon').get<boolean>('fileLockingEnabled', false),
        );
      }
      if (e.affectsConfiguration('eventHorizon.knowledge.interceptReads')) {
        setReadInterception(vscode.workspace.getConfiguration('eventHorizon').get<boolean>('knowledge.interceptReads', true));
      }
      if (e.affectsConfiguration('eventHorizon.worktreeIsolation')) {
        const enabled = vscode.workspace.getConfiguration('eventHorizon').get<boolean>('worktreeIsolation', false);
        spawnRegistry.setDefaultIsolation(enabled ? 'worktree' : 'none');
      }
      if (e.affectsConfiguration('eventHorizon.budgetWarningThreshold')) {
        budgetManager.setWarningThreshold(
          vscode.workspace.getConfiguration('eventHorizon').get<number>('budgetWarningThreshold', 0.8),
        );
      }
      if (e.affectsConfiguration('eventHorizon.watchdog.timeoutMinutes')) {
        const minutes = vscode.workspace.getConfiguration('eventHorizon').get<number>('watchdog.timeoutMinutes', 10);
        watchdog.setTimeoutMs(minutes * 60_000);
        if (minutes > 0) watchdog.start();
      }
    }),
  );

  // Restore auth token from globalState so hooks/MCP configs stay valid across restarts
  const savedToken = context.globalState.get<string>('eventServerToken');
  if (savedToken) {
    setAuthToken(savedToken);
  }

  // ── OTLP telemetry from Claude Code ───────────────────────────────────────
  // Exports default to delta temporality; the accumulator turns them into the
  // cumulative per-session total every cost source reports. It is never
  // cleared on eviction: a late export would otherwise restart the total at 0.
  const otlpCost = new OtlpCostAccumulator();

  // Re-exports to the collector the user had before Event Horizon took the OTel
  // endpoint (recorded in the telemetry env backup). Loaded on first use.
  const otlpForwarder = new OtlpForwarder(undefined, (message) => { void vscode.window.showWarningMessage(message); });
  let forwardTargetsLoaded: Promise<void> | null = null;
  function forwardOtlp(signal: 'metrics' | 'logs', rawBody: string, contentType: string): void {
    forwardTargetsLoaded ??= readTelemetryBackup().then((b) => otlpForwarder.setTargets(b?.forward)).catch(() => {});
    void forwardTargetsLoaded.then(() => otlpForwarder.forward(signal, rawBody, contentType));
  }

  function onOtlpMetrics(samples: OtlpMetricSample[]): void {
    telemetryStore?.enqueueMetrics(samples);
    for (const sessionId of otlpCost.ingest(samples)) {
      const t = otlpCost.sessionTokens(sessionId);
      applyCostSample({
        agentId: sessionId,
        sessionId,
        source: 'otel',
        costUsd: otlpCost.sessionCost(sessionId),
        model: otlpCost.sessionModel(sessionId),
        tokens: { input: t.input + t.cacheRead + t.cacheCreation, output: t.output, cacheRead: t.cacheRead, cacheCreation: t.cacheCreation },
        timestamp: Date.now(),
      }, agentStateManager.getAgent(sessionId)?.name ?? 'Claude Code');
    }
  }

  /** Claude Code's own cost and measured cache/context figures, via the statusLine bridge. */
  function onStatusLine(snapshot: StatusLineSnapshot): void {
    if (snapshot.costUsd !== undefined) {
      applyCostSample({
        agentId: snapshot.sessionId,
        sessionId: snapshot.sessionId,
        source: 'statusline',
        costUsd: snapshot.costUsd,
        model: snapshot.model,
        tokens: { input: snapshot.totalInputTokens, output: snapshot.totalOutputTokens },
        timestamp: Date.now(),
      }, agentStateManager.getAgent(snapshot.sessionId)?.name ?? 'Claude Code');
    }
    tokenAnalyzer.recordMeasuredCache(snapshot.sessionId, {
      hitRatio: snapshot.cacheHitRatio,
      missCauses: snapshot.cacheMissCauses,
      contextUsedPercentage: snapshot.contextUsedPercentage,
      contextWindowSize: snapshot.contextWindowSize,
    });
  }

  function onOtlpLogs(records: OtlpLogRecord[]): void {
    telemetryStore?.enqueueLogs(records);
    for (const record of records) {
      const event = otlpLogToEvent(record);
      // Telemetry enriches agents the hooks already reported; it never creates one.
      if (event && agentStateManager.getAgent(event.agentId)) eventBus.emit(event);
    }
  }

  startEventServer({
    onEvent: (event) => eventBus.emit(event),
    onOtlpMetrics: (samples, rawBody, contentType) => { forwardOtlp('metrics', rawBody, contentType); onOtlpMetrics(samples); },
    onOtlpLogs: (records, rawBody, contentType) => { forwardOtlp('logs', rawBody, contentType); onOtlpLogs(records); },
    onStatusLine: (snapshot) => onStatusLine(snapshot),
  })
    .then(async () => {
      ownsPort = true;
      // Persist the auth token (may be restored or newly generated)
      void context.globalState.update('eventServerToken', getAuthToken());
      if (migratedLegacyPlan) {
        await context.globalState.update('planBoards', planBoardManager.serialize());
        await context.globalState.update('planBoard', undefined); // clean up old key
      }
      // Resume watching the source files of every restored, still-open plan
      for (const board of planBoardManager.getAllPlans()) {
        if (board.status === 'archived' || !board.sourceFile || board.sourceFile === 'inline') continue;
        planFileWatcher.watch(board.id, board.sourceFile);
      }
      // Always regenerate lock scripts with the current session token
      await ensureLockScripts();

      // Auto-update all installed hooks/plugins/MCP configs on every activation.
      // Token is now stable (persisted in globalState), so this just ensures
      // hooks stay current when the extension upgrades or new features are added.
      const [hasClaude, hasOpenCode, hasCopilot, hasCursor] = await Promise.all([
        isClaudeCodeHooksInstalled(),
        isOpenCodeHooksInstalled(),
        isCopilotHooksInstalled(),
        isCursorHooksInstalled(),
      ]);
      if (hasClaude) { await setupClaudeCodeHooks(); await registerMcpServer(); }
      if (hasOpenCode) { await setupOpenCodeHooks(); await registerOpenCodeMcpServer(); }
      if (hasCopilot) { await setupCopilotHooks(); await registerCopilotMcpServer(); }
      if (hasCursor) { await setupCursorHooks(); await registerCursorMcpServer(); }

      // ── Agent CLI auto-detection ──
      // Scan PATH for installed agent CLIs without configured hooks and offer one-click setup.
      const autoDetectEnabled = vscode.workspace.getConfiguration('eventHorizon').get<boolean>('autoDetect.enabled', true);
      if (autoDetectEnabled) {
        const { AgentDetector } = await import('./agentDetector.js');
        const detector = new AgentDetector({
          isClaudeCodeHooksInstalled,
          isOpenCodeHooksInstalled,
          isCopilotHooksInstalled,
          isCursorHooksInstalled,
          copilotExtensionInstalled: !!vscode.extensions.getExtension('GitHub.copilot'),
        });
        const unconfigured = await detector.detectUnconfigured();
        if (unconfigured.length > 0) {
          const names = unconfigured.map((a) => a.name).join(', ');
          void vscode.window.showInformationMessage(
            `Event Horizon detected ${names} ${unconfigured.length === 1 ? 'is' : 'are'} installed but ${unconfigured.length === 1 ? 'has' : 'have'} no EH hooks configured. Set up hooks to start visualizing?`,
            'Configure',
            'Dismiss',
          ).then(async (choice) => {
            if (choice !== 'Configure') return;
            const picks = await vscode.window.showQuickPick(
              unconfigured.map((a) => ({ label: a.name, picked: true, agent: a })),
              { canPickMany: true, placeHolder: 'Select agents to configure hooks for' },
            );
            if (!picks || picks.length === 0) return;
            for (const pick of picks) {
              try {
                if (pick.agent.type === 'claude-code') { await setupClaudeCodeHooks(); await registerMcpServer(); }
                else if (pick.agent.type === 'opencode') { await setupOpenCodeHooks(); await registerOpenCodeMcpServer(); }
                else if (pick.agent.type === 'cursor') { await setupCursorHooks(); await registerCursorMcpServer(); }
                else if (pick.agent.type === 'copilot') { await setupCopilotHooks(); await registerCopilotMcpServer(); }
              } catch (err) {
                void vscode.window.showWarningMessage(`Event Horizon: failed to configure ${pick.agent.name} — ${String(err)}`);
              }
            }
            void vscode.window.showInformationMessage(`Event Horizon: configured ${picks.length} agent(s).`);
          });
        }
      }

      // Write bundled skills to ~/.claude/skills/
      await ensureBundledSkills();

      // Nudge running agents to announce themselves by touching their config
      // files. This triggers ConfigChange hooks so each running session sends
      // its real session ID, cwd, and name to our HTTP server.
      // For OpenCode, the plugin sends heartbeat session.created events for
      // the first 2 minutes after startup, so agents will be discovered if
      // Event Horizon starts within that window.
      void nudgeRunningAgents();
    }, (err: NodeJS.ErrnoException) => {
      void vscode.window.showErrorMessage(err.code === 'EADDRINUSE'
        ? `Event Horizon: port ${EH_PORT} is used by another window or program. This window does not receive agent events.`
        : `Event Horizon: could not start the server on port ${EH_PORT}. ${err.message}`);
    })
    .catch((err: unknown) => {
      console.warn('[Event Horizon] Set-up after the server start failed:', err);
    });
  const copilotDisposable = setupCopilotOutputChannel((event) => eventBus.emit(event));
  context.subscriptions.push(copilotDisposable);

  // ── Skill scanner ─────────────────────────────────────────────────────────
  const workspaceFolderPaths = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  void getInstalledSkills(workspaceFolderPaths).then((skills) => {
    cachedSkills = skills;
    // Send to webview — if it's not open yet, hydration will pick it up from cachedSkills
    webviewRef.current?.postMessage({ type: 'skills-update', skills });
  });
  const skillWatcherDisposable = createSkillWatcher((skills) => {
    cachedSkills = skills;
    webviewRef.current?.postMessage({ type: 'skills-update', skills });
  });
  context.subscriptions.push(skillWatcherDisposable);

  const rescanSkills = async () => {
    const skills = await getInstalledSkills(workspaceFolderPaths);
    cachedSkills = skills;
    return skills;
  };
  // ── Context optimization trigger ──────────────────────────────────────────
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

  // ── Main universe panel (editor area) ──────────────────────────────────────
  const openUniverse = () => openUniversePanel(
    context, webviewRef, agentStateManager, metricsEngine, () => cachedSkills, rescanSkills,
    () => ({ totalUsd: costTracker.grandTotal(), byAgent: Object.fromEntries(costTracker.ledger.allTotals()) }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.open', openUniverse)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.setupClaudeCode', runSetupClaudeCodeHooks)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.toggleView', () => {
      webviewRef.current?.postMessage({ type: 'toggle-view' });
    })
  );

  // ── Export data command ──────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.exportData', async () => {
      if (!ehDatabase) {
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
        const since = range.ms > 0 ? Date.now() - range.ms : undefined;
        let content: string;
        if (format.id === 'sessions-json') {
          const sessions = ehDatabase.getSessions(since);
          content = JSON.stringify(sessions, null, 2);
        } else {
          const events = ehDatabase.queryEvents({ since, limit: 100_000 });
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
    })
  );

  // ── Focus waiting agent terminal ──────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.focusWaitingAgent', async () => {
      const agents = agentStateManager.getAllAgents();
      const waitingAgents = agents.filter((a) => a.state === 'waiting');

      if (waitingAgents.length === 0) {
        // No waiting agents — open Universe panel
        void vscode.commands.executeCommand('eventHorizon.open');
        return;
      }

      if (waitingAgents.length === 1) {
        const terminal = spawnRegistry.findTerminalForAgent(waitingAgents[0].id);
        if (terminal) {
          terminal.show();
        } else {
          void vscode.commands.executeCommand('eventHorizon.open');
        }
        return;
      }

      // Multiple waiting agents — show QuickPick
      const items = waitingAgents.map((a) => ({
        label: a.name ?? a.id,
        description: `${a.type} — ${a.state}`,
        agentId: a.id,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a waiting agent to focus',
      });
      if (picked) {
        const terminal = spawnRegistry.findTerminalForAgent(picked.agentId);
        if (terminal) {
          terminal.show();
        } else {
          void vscode.commands.executeCommand('eventHorizon.open');
        }
      }
    })
  );

  // Focus-on-interaction is handled in onAgentEvent when agent enters waiting state.

  // ── Purge stale agents ──────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('eventHorizon.purgeTelemetry', () => {
      if (!telemetryStore) {
        void vscode.window.showInformationMessage('Event Horizon: no telemetry is stored (persistence is off or telemetry has not started).');
        return;
      }
      telemetryStore.purge();
      void vscode.window.showInformationMessage('Event Horizon: stored Claude Code telemetry was deleted.');
    }),
    vscode.commands.registerCommand('eventHorizon.purgeStaleAgents', () => {
      const purged = purgeStaleAgents().length;
      if (purged > 0) {
        vscode.window.showInformationMessage(`Event Horizon: purged ${purged} stale agent(s).`);
      } else {
        vscode.window.showInformationMessage('Event Horizon: no stale agents to purge.');
      }
    })
  );

  // Show one-time welcome notification on first install
  const hasShownWelcome = context.globalState.get<boolean>('welcomeShown');
  if (!hasShownWelcome) {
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

  // ── Cooperation ship spawner ──────────────────────────────────────────────
  // Ship frequency adapts to agent activity:
  //   Idle:   heartbeat — one ship every 15–25 seconds
  //   Active: burst — 1–3 ships every 2–5 seconds
  const ACTIVE_STATES = new Set(['thinking', 'error']);
  let cooperationTimer: ReturnType<typeof setTimeout> | null = null;

  function emitCoopShip(fromId: string, toId: string) {
    const fromAgent = agentStateManager.getAgent(fromId);
    const coopEvent: AgentEvent = {
      id: `coop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      agentId: fromId,
      agentName: fromAgent?.name ?? fromId,
      agentType: (fromAgent?.type ?? 'unknown') as AgentEvent['agentType'],
      type: 'data.transfer',
      timestamp: Date.now(),
      payload: { toAgentId: toId, payloadSize: 1, cooperation: true },
    };
    broadcastEvent(coopEvent);
  }

  function scheduleCoopShip() {
    // Base tick — check state and decide delay
    cooperationTimer = setTimeout(() => {
      cooperationTimer = null;
      if (!webviewRef.current) { scheduleCoopShip(); return; }

      const agents = agentStateManager.getAllAgents();
      const agentsWithCwd = agents.filter((a) => a.cwd);
      if (agentsWithCwd.length < 2) {
        // No pairs possible — slow poll
        cooperationTimer = setTimeout(scheduleCoopShip, 5_000);
        return;
      }

      // Find cooperating pairs
      const pairs: Array<[string, string]> = [];
      for (let i = 0; i < agentsWithCwd.length; i++) {
        for (let j = i + 1; j < agentsWithCwd.length; j++) {
          if (areAgentsCooperating(agentsWithCwd[i].cwd!, agentsWithCwd[j].cwd!)) {
            pairs.push([agentsWithCwd[i].id, agentsWithCwd[j].id]);
          }
        }
      }
      if (pairs.length === 0) {
        cooperationTimer = setTimeout(scheduleCoopShip, 5_000);
        return;
      }

      // Determine if any agent in any pair is active
      const anyActive = pairs.some(([a, b]) => {
        const sa = agentStateManager.getAgent(a);
        const sb = agentStateManager.getAgent(b);
        return (sa && ACTIVE_STATES.has(sa.state)) || (sb && ACTIVE_STATES.has(sb.state));
      });

      // Pick a random pair and direction
      const [pairA, pairB] = pairs[Math.floor(Math.random() * pairs.length)];
      const [from, to] = Math.random() < 0.5 ? [pairA, pairB] : [pairB, pairA];

      // Scale delays by number of pairs to prevent ship blizzard with many agents
      // (5 agents = 10 pairs, so we slow down proportionally)
      const pairScale = Math.max(1, pairs.length / 2);

      if (anyActive) {
        // Active burst: single ship (convoys removed — the pair cap keeps it clean)
        emitCoopShip(from, to);
        // Next check in (2–5s) × pairScale
        cooperationTimer = setTimeout(scheduleCoopShip, (2_000 + Math.random() * 3_000) * pairScale);
      } else {
        // Idle heartbeat: single ship, next check in (15–25s) × pairScale
        emitCoopShip(from, to);
        cooperationTimer = setTimeout(scheduleCoopShip, (15_000 + Math.random() * 10_000) * pairScale);
      }
    }, 1_000); // initial 1s tick to be responsive
  }
  scheduleCoopShip();

  // Persist session store on plan changes (tasks with session info)
  planBoardManager.onTaskComplete((_task, _planId) => {
    void context.globalState.update('sessionStore', sessionStore.serialize());
  });

  context.subscriptions.push({
    dispose: () => {
      if (cooperationTimer) clearTimeout(cooperationTimer);
      if (statusBarBlinkTimer) clearInterval(statusBarBlinkTimer);
      unsubscribeEventBus();
      unsubscribeWatchdog();
      watchdog.stop();
      lifecycleManager.dispose();
      stopEventServer();
      // Clean up all transcript watchers
      for (const w of transcriptWatchers.values()) w.destroy();
      transcriptWatchers.clear();
      // Clean up all OpenCode SSE watchers
      for (const w of openCodeSSEWatchers.values()) w.destroy();
      openCodeSSEWatchers.clear();
      // Clean up spawn registry
      spawnRegistry.dispose();
      // Close persistence DB (save handled by deactivate). Flush any queued
      // inserts first so bursty events at shutdown aren't lost.
      if (ehDatabase) {
        try { ehDatabase.flushSync(); ehDatabase.close(); ehDatabase = null; } catch { /* best effort */ }
      }
      webviewRef.current = null;
    },
  });
}

export function deactivate(): void {
  // Flush any queued broadcast events before shutdown so they aren't lost.
  flushEventBatch();
  // Clear instruction scanner debounce timer
  if (instructionScannerDebounceTimer) {
    clearTimeout(instructionScannerDebounceTimer);
    instructionScannerDebounceTimer = null;
  }
  // Flush any pending planBoards globalState write so no data is lost on shutdown
  if (planBoardsPersistFlush) { planBoardsPersistFlush(); planBoardsPersistFlush = null; }
  // Close persistence DB — interval saves already persisted data to disk.
  // Flush queued inserts first so shutdown doesn't drop pending events.
  if (ehDatabase) {
    try { ehDatabase.flushSync(); ehDatabase.close(); ehDatabase = null; } catch { /* best effort */ }
  }
  stopEventServer();
  webviewRef.current = null;
}
