/**
 * Everything that runs only in the window that holds the port: processing of
 * agent events, the databases, timers, file watchers and hook files. Another
 * window never starts these services, so it never writes shared data.
 *
 * Start and stop can alternate. What belongs to the time between them is kept
 * in a HostRun and ends with it. The managers live as long as the window and
 * cannot remove a listener, so their listeners are registered once, in
 * `createHostServices`, and do nothing while the services are stopped.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getTokenTotals, seedTokenAccumulator } from '@event-horizon/connectors';
import { deriveEventCategory } from '@event-horizon/core';
import type { AgentEvent, AgentType } from '@event-horizon/core';
import { AgentDetector, type DetectedAgent, type DetectedAgentType } from './agentDetector';
import { AgentLifecycleManager, type DeathSignal } from './agentLifecycle';
import { ensureBundledSkills } from './bundledSkills';
import { costSampleFromEvent, type CostSample } from './costTracker';
import { COST_SOURCE_PRECEDENCE } from './costResolver';
import { RefusedFileError } from './boundedFile';
import { CrossAgentCorrelator } from './crossAgentCorrelator';
import { DatabaseFile } from './databaseFile';
import { EventSearchEngine } from './eventSearch';
import type { EventServerCallbacks } from './eventServer';
import type { FileReadCache } from './fileReadCache';
import { importInstructionFiles } from './instructionFileScanner';
import { KnowledgeStore, type StoredKnowledgeEntry } from './knowledgeStore';
import { applyLifecycleClassification } from './lifecycleSignals';
import { backfillSessionCost, forgetBackfill } from './openCodeCostBackfill';
import { notifyOrchestratorsOfFailure } from './orchestratorNotifier';
import { OtlpForwarder } from './otlp/otlpForwarder';
import { OtlpCostAccumulator, otlpLogToEvent } from './otlp/otlpReceiver';
import { TelemetryStore } from './otlp/telemetryStore';
import { EventHorizonDB } from './persistence';
import { PlanEditAuthority } from './planEditAuthority';
import { PlanFileWatcher, type WatchFactory } from './planFileWatcher';
import { readPlanFile, writePlanFile } from './planPathResolver';
import { PlanWriteBack } from './planWriteBack';
import { pathKey, resolveFormerRoot, resolveProjectRoot, sameRoot } from './projectRoot';
import { ProjectEventBridge, syncKnowledge, type GraphSink } from './projectGraph/eventBridge';
import { ProjectGraphLifecycle } from './projectGraph/lifecycle';
import { extractMarkdown } from './projectGraph/markdownExtractor';
import { ProjectGraphScanner } from './projectGraph/scanner';
import type { ProjectGraphStore } from './projectGraph/store';
import { treeSitterExtractor } from './projectGraph/treeSitterExtractor';
import { readEntries, type EventJournal, type JournalEntry } from './session/eventJournal';
import { agentTypeFromId } from './session/legacyState';
import type { SharedManagers } from './session/slices';
import { DATABASE_FILE, readIfPresent, removeQuietly, TELEMETRY_FILE, UNSAVED_FILE, writeGuardedSync } from './session/stateStore';
import type { SharedMessage, WebviewBus } from './session/webviewBus';
import { WindowRegistry } from './session/windowRegistry';
import type { AccessReason } from './agentAccess';
import { setupClaudeCodeHooks, isClaudeCodeHooksInstalled, registerMcpServer, ensureLockScripts } from './setupHooks';
import { setupCopilotHooks, isCopilotHooksInstalled, registerCopilotMcpServer } from './setupCopilotHooks';
import { setupCursorHooks, isCursorHooksInstalled, registerCursorMcpServer } from './setupCursorHooks';
import { setupOpenCodeHooks, isOpenCodeHooksInstalled, registerOpenCodeMcpServer } from './setupOpenCodeHooks';
import type { TelemetryBackup } from './setupTelemetryEnv';
import type { KnowledgeEntry } from './sharedKnowledge';
import type { SpawnedAgentInfo } from './spawnRegistry';
import { TranscriptWatcher } from './transcriptWatcher';
import { Watchdog } from './watchdog';

// ── Interface ───────────────────────────────────────────────────────────────

/** The managers that the services use. An object with all shared managers fits too. */
export type HostManagers = Omit<SharedManagers, 'worktrees' | 'signingToken'>;

/** What the agent server and its tools get from the services. */
export interface HostServer {
  /** Tells WebSocket clients about a processed event. */
  broadcast(event: AgentEvent): void;
  setEventSearch(search: EventSearchEngine | undefined): void;
  setProjectGraph(lifecycle: ProjectGraphLifecycle, scanner: ProjectGraphScanner): void;
  setGraphBridge(bridge: GraphSink | undefined): void;
}

export interface HookSetup {
  agents: Array<{ type: DetectedAgentType; isInstalled(): Promise<boolean>; install(reason: AccessReason): Promise<void> }>;
  writeLockScripts(): Promise<void>;
  writeSkills(): Promise<void>;
  /** Agents on this computer that have no Event Horizon hooks yet. */
  findUnconfigured(): Promise<DetectedAgent[]>;
  /** Makes running agents report themselves. */
  nudgeAgents(): Promise<void>;
}

export interface HostServiceDeps {
  managers: HostManagers;
  /** Only for what this editor remembers for itself. */
  globalState: Pick<vscode.Memento, 'get' | 'update'>;
  /** Asked directly before a shared file is replaced. */
  isHost(): boolean;
  /** Events that the saved database does not contain yet. */
  journal: EventJournal;
  /** Open project folders of all windows. */
  folders(): string[];
  /** Which folders belong to one window. Absent where there is only one window. */
  windows?: Pick<WindowRegistry, 'all' | 'sameWorkspace' | 'onChange'>;
  /** The tabs of all windows. */
  bus: Pick<WebviewBus, 'isOpen' | 'publish' | 'sendEvent'>;
  server: HostServer;
  fileReadCache: FileReadCache;
  hooks: HookSetup;
  watchPlanFile: WatchFactory;
  /** Names the collector that the user had before Event Horizon received the telemetry. */
  readTelemetryBackup(): Promise<Pick<TelemetryBackup, 'forward'> | null>;
}

export interface HostStartOptions {
  /** Folder of the databases. */
  dir: string;
  /** The session continues from another window, so nothing is checked or offered again. */
  takeover?: boolean;
}

export interface HostServices extends Required<Pick<EventServerCallbacks, 'onOtlpMetrics' | 'onOtlpLogs' | 'onStatusLine'>> {
  /** Resolves when the databases are open. Events are processed from the call on. */
  start(options: HostStartOptions): Promise<void>;
  /**
   * Ends all activity, saves what the next start needs and closes the databases.
   * All of that is done before this returns its promise, which waits for work
   * that cannot be ended. The caller saves the shared state.
   */
  stop(): Promise<void>;
  /** Saves the databases to another folder from now on. It already holds a copy of them. */
  moveTo(dir: string): void;
  /** The one entry for every event. Never throws; does nothing while stopped. */
  onAgentEvent(event: AgentEvent): void;
  onPlanLoaded(planId: string, sourceFile: string): void;
  onPlanClosed(planId: string): void;
  /** Ends agents that no longer respond, all or those of `among`, and returns their IDs. */
  /** The open folder that contains `cwd`, else `cwd` itself. */
  projectRootFor(cwd: string | undefined): string | undefined;
  purgeStaleAgents(among?: string[]): string[];
  /** The updates that are otherwise sent at intervals, for a tab that opens. Tabs that are open get what has changed. */
  periodicUpdates(): SharedMessage[];
  /** The graphs of all projects. They open only while the services run with persistence. */
  readonly graphs: ProjectGraphLifecycle;
  /** The project that the tab of a window shows: that of its first folder. */
  projectOfWindow(windowId: string): Promise<string | null>;
  /** The projects of the folders of all windows, each once. */
  openProjects(): Promise<string[]>;
  /** Reports that windows have other folders, or that graphs can be opened now. */
  onProjectsChange(listener: () => void): void;
  /** Null while stopped, until it is open, and without persistence. */
  readonly database: EventHorizonDB | null;
  readonly telemetry: TelemetryStore | null;
  /** Why `database` is null, in words for the user. */
  readonly databaseProblem: string | null;
}

function setting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('eventHorizon').get<T>(key, fallback);
}

// ── Databases ───────────────────────────────────────────────────────────────

/** SharedKnowledgeStore cannot let go of its store, so this one lets go of the database instead. */
class ClosableKnowledgeStore extends KnowledgeStore {
  private closed = false;

  close(): void {
    this.closed = true;
  }

  override upsert(entry: KnowledgeEntry, planId?: string): void {
    if (!this.closed) super.upsert(entry, planId);
  }

  override delete(...args: Parameters<KnowledgeStore['delete']>): void {
    if (!this.closed) super.delete(...args);
  }

  override load(options?: Parameters<KnowledgeStore['load']>[0]): StoredKnowledgeEntry[] {
    return this.closed ? [] : super.load(options);
  }
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/** Touching a config file makes a running agent report its session, name and folder. */
async function nudgeRunningAgents(): Promise<void> {
  const home = os.homedir();
  const files = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.config', 'opencode', 'plugins', 'event-horizon.ts'),
  ];
  for (const file of files) {
    try {
      const content = await fs.promises.readFile(file, 'utf8');
      await fs.promises.writeFile(file, content, 'utf8');
    } catch { /* missing or read-only */ }
  }
}

/** The hooks in the user's home folder. */
export function userHookSetup(): HookSetup {
  return {
    agents: [
      { type: 'claude-code', isInstalled: isClaudeCodeHooksInstalled, install: async (reason) => { await setupClaudeCodeHooks(); await registerMcpServer(reason); } },
      { type: 'opencode', isInstalled: isOpenCodeHooksInstalled, install: async (reason) => { await setupOpenCodeHooks(); await registerOpenCodeMcpServer(reason); } },
      { type: 'copilot', isInstalled: isCopilotHooksInstalled, install: async (reason) => { await setupCopilotHooks(); await registerCopilotMcpServer(reason); } },
      { type: 'cursor', isInstalled: isCursorHooksInstalled, install: async (reason) => { await setupCursorHooks(); await registerCursorMcpServer(reason); } },
    ],
    writeLockScripts: ensureLockScripts,
    writeSkills: ensureBundledSkills,
    findUnconfigured: () => new AgentDetector({
      isClaudeCodeHooksInstalled,
      isOpenCodeHooksInstalled,
      isCopilotHooksInstalled,
      isCursorHooksInstalled,
      copilotExtensionInstalled: !!vscode.extensions.getExtension('GitHub.copilot'),
    }).detectUnconfigured(),
    nudgeAgents: nudgeRunningAgents,
  };
}

// ── Services ────────────────────────────────────────────────────────────────

/** The time between one start and its stop. */
interface HostRun {
  dir: string;
  takeover: boolean;
  /** The journal contains the events of UNSAVED_FILE. */
  hasReadUnsaved: boolean;
  /** The user lets Event Horizon keep a history. */
  storesEvents: boolean;
  stopping: boolean;
  /** Settles when nothing is being opened any more; `isOpening` tells it at once. */
  opening: Promise<void>;
  isOpening: boolean;
  started: Promise<void>;
  /** Ends timers, watchers and listeners. */
  cleanups: Array<() => void>;
  database: EventHorizonDB | null;
  databaseFile: DatabaseFile | null;
  telemetry: TelemetryStore | null;
  telemetryFile: DatabaseFile | null;
  knowledgeStore: ClosableKnowledgeStore | null;
  planFiles: PlanFileWatcher;
  planWriteBack: PlanWriteBack;
  watchdog: Watchdog;
}

type TerminateOrigin = Pick<AgentEvent, 'agentName' | 'agentType'> & Partial<Pick<AgentEvent, 'timestamp' | 'payload'>>;

const SAVE_INTERVAL_MS = 60_000;
/** Every window holds the unsaved events in memory, so many of them are saved earlier. */
const MAX_UNSAVED_SIZE = 8 * 1024 * 1024;
/**
 * What may be written on close besides the state and the latest events: changed
 * graphs and telemetry, together. Even a slow disk takes this well under a
 * second. Of a larger file, only the changes since its last save are lost.
 */
const MAX_CLOSING_BYTES = 8 * 1024 * 1024;
const PRUNE_DELAY_MS = 60_000;
const TELEMETRY_DRAIN_INTERVAL_MS = 5_000;
const TELEMETRY_SAVE_INTERVAL_MS = 120_000;
/** In a large history, 200 entries take half a second, in which no agent would get an answer. */
const ENTRIES_PER_SEARCH = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/** After a restart, workers need time to report before they count as lost. */
const CANCEL_SWEEP_GRACE_MS = 5 * 60_000;
const MAX_CACHED_FILE_BYTES = 262_144;
const WRITE_TOOLS = new Set(['Write', 'WriteFile', 'Edit', 'MultiEdit']);
const READ_TOOLS = new Set(['Read', 'ReadFile']);

/** True for the folder itself as well. */
function isInside(folder: string, target: string): boolean {
  const normalize = (p: string): string => p.split('\\').join('/').toLowerCase();
  const root = normalize(folder);
  const inner = normalize(target);
  return inner === root || inner.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** The folders of this editor window, as the only window. */
function editorWindow(folders: () => string[]): Pick<WindowRegistry, 'sameWorkspace' | 'onChange'> {
  return {
    sameWorkspace: (a, b) => {
      const registry = new WindowRegistry();
      registry.set({ windowId: '', editorName: '', extensionVersion: '', folders: folders() });
      return registry.sameWorkspace(a, b);
    },
    onChange: (listener) => {
      const subscription = vscode.workspace.onDidChangeWorkspaceFolders(listener);
      return () => subscription.dispose();
    },
  };
}

/** One failing step must not keep the others from running. */
/** OpenCode runs on this computer. Any other address in a report is not used. */
function isLoopbackUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return (protocol === 'http:' || protocol === 'https:')
    && (hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d+){3}$/.test(hostname));
}

function attempt(what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    console.warn(`[Event Horizon] Could not ${what}:`, err);
  }
}

export function createHostServices(deps: HostServiceDeps): HostServices {
  const { globalState, bus, server, fileReadCache, hooks, journal, isHost } = deps;
  const {
    agents, metrics, plans, messages, locks, roles, profiles, knowledge, heartbeats,
    budgets, traces, tokens, costs, workers, fileActivity, hostMemory: memory,
  } = deps.managers;

  /** Null while stopped. */
  let current: HostRun | null = null;
  let stopping: Promise<void> | null = null;
  /** Work that a stop must wait for, mostly writes. */
  const pending = new Set<Promise<void>>();
  let hooksOffered = false;
  let ratingPromptShown = globalState.get<boolean>('ratingPromptShown') ?? false;

  const crossAgentCorrelator = new CrossAgentCorrelator();
  const planEditAuthority = new PlanEditAuthority((p) => locks.normalizePath(p));
  // For the life of the window, because open tabs listen to it. Stop() saves after `current` is gone.
  const graphs = new ProjectGraphLifecycle({
    mayOpen: () => current?.storesEvents ?? false,
    mayWrite: isHost,
    onOpen: (root, store) => showKnowledge(root, store),
  });
  const graphScanner = new ProjectGraphScanner(
    { treeSitter: treeSitterExtractor, markdown: extractMarkdown },
    { maxFiles: 5000, includeMarkdown: true },
  );

  const windows = deps.windows ?? editorWindow(deps.folders);
  /** The folder of an agent that reports none, unless it could be in one of several projects. */
  const onlyFolder = (): string | undefined => {
    const folders = deps.folders();
    return folders.length === 1 ? folders[0] : undefined;
  };
  const cwdOf = (event: AgentEvent): string | undefined =>
    (event.payload?.cwd as string | undefined) ?? agents.getAgent(event.agentId)?.cwd ?? onlyFolder();

  function track<T>(work: Promise<T>): Promise<T> {
    const settled: Promise<void> = work.then(() => {}, () => {}).then(() => { pending.delete(settled); });
    pending.add(settled);
    return work;
  }

  function sendFromEH(toAgentId: string, text: string): void {
    try { messages.send('event-horizon', 'Event Horizon', toAgentId, text); } catch { /* best effort */ }
  }

  /** Runs `end` when the services stop, or now if they already have. */
  function onStop(run: HostRun, end: () => void): void {
    if (run.stopping) end();
    else run.cleanups.push(end);
  }

  function every(run: HostRun, ms: number, work: () => void): void {
    const timer = setInterval(work, ms);
    onStop(run, () => clearInterval(timer));
  }

  function after(run: HostRun, ms: number, work: () => void): void {
    const timer = setTimeout(work, ms);
    onStop(run, () => clearTimeout(timer));
  }

  // ── Periodic updates of the tabs ──

  /** Last update per message type, to leave out repeats. */
  const lastUpdates = new Map<string, { text: string; message: SharedMessage }>();

  function postIfChanged(message: SharedMessage): void {
    const text = JSON.stringify(message);
    const changed = lastUpdates.get(message.type)?.text !== text;
    lastUpdates.set(message.type, { text, message });
    if (changed) bus.publish(message);
  }

  function periodicUpdates(): SharedMessage[] {
    postTraces();
    postCostInsights();
    postWormholes();
    postHeartbeats();
    return [...lastUpdates.values()].map(({ message }) => message);
  }

  function postTraces(): void {
    postIfChanged({ type: 'traces-update', spans: traces.getSpans(undefined, undefined, 100), aggregate: traces.getAggregate() });
  }

  function postCostInsights(): void {
    const insights = tokens.getInsights();
    postIfChanged({
      type: 'cost-insights-update',
      insights,
      recommendations: tokens.getRecommendations(),
      contextLayers: tokens.getContextLayers(),
    });
    for (const dup of insights.duplicateReads) {
      if (dup.agents.length > 2) {
        console.log(`[Event Horizon] ${dup.agents.length} agents read ${dup.file} — consider adding to shared knowledge`);
      }
    }
  }

  function postWormholes(): void {
    crossAgentCorrelator.prune();
    postIfChanged({ type: 'wormhole-update', data: { wormholes: crossAgentCorrelator.getActiveWormholes() } });
  }

  function checkHeartbeats(): void {
    const beats = heartbeats.getAll();
    if (beats.length === 0) return;
    for (const beat of beats) {
      const agent = agents.getAgent(beat.agentId);
      if (agent) agent.heartbeatStatus = beat.status;
      // Silence does not prove that an agent is gone: an idle session sends
      // nothing. The signal only makes it a candidate for a purge.
      if (beat.status === 'lost') lifecycle.registerSignal(beat.agentId, 'heartbeat-lost');
    }
    if (bus.isOpen) postHeartbeats();
  }

  function postHeartbeats(): void {
    postIfChanged({ type: 'heartbeat-update', heartbeats: Object.fromEntries(heartbeats.getAll().map((b) => [b.agentId, b.status])) });
  }

  // ── Cooperation ships ──

  /** Sends a ship between two cooperating agents. Returns how long to pause before the next check. */
  async function sendShip(run: HostRun): Promise<number> {
    if (!bus.isOpen) return 0;
    const folders = deps.folders();
    const located = await Promise.all(agents.getAllAgents().filter((a) => a.cwd).map(async (agent) => ({
      agent,
      project: (await resolveProjectRoot(agent.cwd!, folders)) ?? agent.cwd!,
    })));
    if (run.stopping) return 0;
    const pairs = located.flatMap((a, i) => located.slice(i + 1)
      .filter((b) => windows.sameWorkspace(a.project, b.project))
      .map((b) => [a.agent, b.agent] as const));
    if (pairs.length === 0) return 5_000;

    const [a, b] = pairs[Math.floor(Math.random() * pairs.length)];
    const [from, to] = Math.random() < 0.5 ? [a, b] : [b, a];
    bus.sendEvent({
      id: `coop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      agentId: from.id,
      agentName: from.name ?? from.id,
      agentType: from.type as AgentType,
      type: 'data.transfer',
      timestamp: Date.now(),
      payload: { toAgentId: to.id, payloadSize: 1, cooperation: true },
    });

    // Many agents make many pairs; slow down so the ships do not fill the screen.
    const scale = Math.max(1, pairs.length / 2);
    const active = pairs.flat().some((agent) => agent.state === 'thinking' || agent.state === 'error');
    return (active ? 2_000 + Math.random() * 3_000 : 15_000 + Math.random() * 10_000) * scale;
  }

  function startShips(run: HostRun): void {
    let timer: NodeJS.Timeout | undefined;
    const schedule = (pause: number): void => {
      timer = setTimeout(() => {
        void sendShip(run)
          .catch((err: unknown) => {
            console.warn('[Event Horizon] Could not send a cooperation ship:', err);
            return 5_000;
          })
          .then((next) => { if (!run.stopping) schedule(next); });
      }, 1_000 + pause);
    };
    schedule(0);
    onStop(run, () => clearTimeout(timer));
  }

  // ── Agent lifecycle ──
  // The lifecycle manager alone decides that an agent is gone. Every sign of it
  // goes through registerSignal(), and only onTerminate creates `agent.terminate`.

  const lifecycle = new AgentLifecycleManager({
    hasActiveTask: (agentId) => plans.getAllPlans().some((plan) =>
      plan.tasks.some((t) => t.assignee === agentId && (t.status === 'claimed' || t.status === 'in_progress'))),
    heartbeat: heartbeats,
    knownAgentIds: () => agents.getAllAgents().map((a) => a.id),
    isProcessAlive: (agentId) => workers.isProcessAlive(agentId),
    isSpawnedNonInteractive: (agentId) => workers.isSpawnedNonInteractive(agentId),
    terminated: {
      has: (agentId) => memory.terminated.has(agentId),
      add: (agentId) => memory.terminated.set(agentId, true),
      delete: (agentId) => memory.terminated.delete(agentId),
    },
  });

  /** What caused a termination, so that its event keeps the original name and payload. Set only during registerSignal. */
  const terminateOrigins = new Map<string, TerminateOrigin>();

  function signalWithOrigin(agentId: string, signal: DeathSignal, origin: TerminateOrigin): void {
    terminateOrigins.set(agentId, origin);
    try {
      lifecycle.registerSignal(agentId, signal);
    } finally {
      terminateOrigins.delete(agentId);
    }
  }

  /** The signal of an `agent.terminate` that came from outside the lifecycle manager. */
  function terminateSignalFor(event: AgentEvent): DeathSignal {
    const reason = event.payload?.reason;
    if (reason === 'mcp-purge' || reason === 'manual-purge') return 'user-purge';
    return event.agentType === 'opencode' ? 'opencode-session-deleted' : 'session-end';
  }

  lifecycle.onTerminate((agentId, reason) => {
    costs.evict(agentId);
    lastCostTokens.delete(agentId);
    const origin = terminateOrigins.get(agentId);
    const agent = agents.getAgent(agentId);
    const payload: Record<string, unknown> = origin?.payload ?? { synthetic: true };
    processEvent({
      id: `lifecycle-terminate-${agentId}-${Date.now()}`,
      agentId,
      agentName: origin?.agentName ?? agent?.name ?? agentId,
      agentType: (origin?.agentType ?? agent?.type ?? 'unknown') as AgentType,
      type: 'agent.terminate',
      timestamp: origin?.timestamp ?? Date.now(),
      payload: { ...payload, reason: payload.reason ?? reason, lifecycleReason: reason, lifecycle: true },
    });
    forgetAgent(agentId);
  });

  workers.onAgentExit((agentId, info, reason, sessions) => {
    if (!current) return;
    const ids = [agentId, ...sessions];
    // First, while the plans still name the worker.
    if (reason === 'window-closed') releaseTasks(ids, info);
    for (const id of ids) {
      const agent = agents.getAgent(id);
      signalWithOrigin(id, reason === 'window-closed' ? 'terminal-closed' : reason, {
        agentName: agent?.name ?? info.terminalName,
        agentType: (agent?.type ?? info.type) as AgentType,
      });
    }
  });

  /** Gives back the tasks of a worker that ended with its window, and tells the orchestrators of the plans. */
  function releaseTasks(ids: string[], { terminalName, planId }: SpawnedAgentInfo): void {
    const unfinished = plans.getAllPlans().flatMap((plan) => plan.tasks
      .filter((t) => t.assignee && ids.includes(t.assignee))
      .map((task) => ({ plan, task })));
    for (const id of ids) plans.releaseTasksOf(id, `Released by Event Horizon: the window of its worker ${terminalName} was closed.`);
    const tasksByPlan = new Map<string, string[]>(planId ? [[planId, []]] : []);
    for (const { plan, task } of unfinished) {
      if (task.assignee === null) tasksByPlan.set(plan.id, [...(tasksByPlan.get(plan.id) ?? []), task.id]);
    }
    for (const [id, tasks] of tasksByPlan) {
      const plan = plans.getPlan(id);
      if (!plan?.orchestratorAgentId || plan.status !== 'active' || ids.includes(plan.orchestratorAgentId)) continue;
      sendFromEH(plan.orchestratorAgentId,
        `The worker "${terminalName}" (${ids.join(', ')}) of plan ${plan.name} has ended, because its editor window was closed. `
        + (tasks.length > 0
          ? `Its unfinished tasks can be claimed again: ${tasks.join(', ')}. Start another worker for them, and check the working tree for leftover changes.`
          : 'It held no unfinished task.'));
    }
  }

  /** Runs once for every terminated agent. Its address stays, because an agent that was wrongly purged must remain reachable. */
  function forgetAgent(agentId: string): void {
    transcripts.get(agentId)?.destroy();
    transcripts.delete(agentId);
    locks.releaseAll(agentId);
    lastLockedFile.delete(agentId);
    forgetBackfill(agentId);
    memory.planNotices.delete(agentId);
    heartbeats.remove(agentId);
  }

  // ── Costs ──

  /** Last cumulative token count per agent, for the token changes of budgets. */
  const lastCostTokens = new Map<string, number>();

  function postCostTotals(): void {
    bus.publish({
      type: 'cost-totals',
      totalUsd: costs.grandTotal(),
      byAgent: Object.fromEntries(costs.ledger.allTotals()),
    });
  }

  function applyCost(event: AgentEvent): void {
    const sample = costSampleFromEvent(event);
    if (sample) applyCostSample(sample, event.agentName);
  }

  /** The latest count, or what an earlier host has stored. */
  function countedTokens(agentId: string): number {
    const stored = COST_SOURCE_PRECEDENCE.map((source) => costs.ledger.row(agentId, agentId, source)?.tokens);
    return lastCostTokens.get(agentId) ?? Math.max(...stored.map((t) => (t?.input ?? 0) + (t?.output ?? 0)));
  }

  /** The single path for costs: store the sample, show the agent's total and charge only the change to budgets. */
  function applyCostSample(sample: CostSample, agentName: string): void {
    const { agentId } = sample;
    const before = countedTokens(agentId);
    const update = costs.record(sample);
    if (!update) return;
    metrics.setResolvedCost(agentId, update.totalUsd, update.estimated);
    // The cost per agent in the tab comes only from here, never from raw payloads.
    bus.publish({ type: 'agent-cost', agentId, costUsd: update.totalUsd, estimated: update.estimated });
    const total = (sample.tokens?.input ?? 0) + (sample.tokens?.output ?? 0);
    if (total > 0) lastCostTokens.set(agentId, Math.max(total, before));
    if (update.deltaUsd !== 0) recordBudget(agentId, agentName, update.deltaUsd, Math.max(0, total - before));
    postCostTotals();
  }

  /** Charges a change in cost to every active plan the agent works in. */
  function recordBudget(agentId: string, agentName: string, deltaUsd: number, deltaTokens: number): void {
    for (const plan of plans.getAllPlans()) {
      if (plan.status !== 'active' || !plan.tasks.some((t) => t.assignee === agentId)) continue;
      budgets.recordCost(plan.id, agentId, deltaUsd, deltaTokens);

      if (budgets.shouldHalt(plan.id)) {
        void workers.stop(agentId).catch(() => { /* already gone */ });
        bus.publish({ type: 'agent-paused', agentId, reason: 'budget' });
        bus.publish({ type: 'budget-exceeded', planId: plan.id, agentId });
        void vscode.window.showWarningMessage(`Agent ${agentName} stopped — plan budget exceeded.`);
      } else if (budgets.isExceeded(plan.id)) {
        void vscode.window.showWarningMessage(`Budget exceeded for plan "${plan.name}" — consider pausing agents.`);
        bus.publish({ type: 'budget-exceeded', planId: plan.id, agentId });
      } else if (budgets.isWarning(plan.id)) {
        const summary = budgets.getRemaining(plan.id);
        void vscode.window.showWarningMessage(
          `Budget warning for plan "${plan.name}": ${Math.round(summary.percentUsed * 100)}% used ($${summary.spent.toFixed(2)} of $${summary.limit.toFixed(2)}).`,
        );
      }
    }
  }

  // ── Telemetry of Claude Code ──

  // Exports contain changes; the accumulator adds them up to the total per session
  // that every cost source reports. What an earlier host has added up is in the ledger.
  const otlpCost = new OtlpCostAccumulator((sessionId) => {
    const row = costs.ledger.row(sessionId, sessionId, 'otel');
    if (!row) return undefined;
    const { input = 0, output = 0, cacheRead = 0, cacheCreation = 0 } = row.tokens ?? {};
    return { costUsd: row.costUsd, input: input - cacheRead - cacheCreation, output, cacheRead, cacheCreation };
  });
  const otlpForwarder = new OtlpForwarder(undefined, (message) => { void vscode.window.showWarningMessage(message); });
  let forwardTargets: Promise<void> | null = null;

  function forwardOtlp(signal: 'metrics' | 'logs', rawBody: string, contentType: string): void {
    forwardTargets ??= deps.readTelemetryBackup().then((backup) => otlpForwarder.setTargets(backup?.forward)).catch(() => {});
    void forwardTargets.then(() => otlpForwarder.forward(signal, rawBody, contentType));
  }

  const claudeName = (sessionId: string): string => agents.getAgent(sessionId)?.name ?? 'Claude Code';

  const onOtlpMetrics: HostServices['onOtlpMetrics'] = (samples, rawBody, contentType) => {
    if (!current) return;
    forwardOtlp('metrics', rawBody, contentType);
    current.telemetry?.enqueueMetrics(samples);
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
      }, claudeName(sessionId));
    }
  };

  const onOtlpLogs: HostServices['onOtlpLogs'] = (records, rawBody, contentType) => {
    if (!current) return;
    forwardOtlp('logs', rawBody, contentType);
    current.telemetry?.enqueueLogs(records);
    for (const record of records) {
      const event = otlpLogToEvent(record);
      // Telemetry adds to agents the hooks already reported; it never creates one.
      if (event && agents.getAgent(event.agentId)) onAgentEvent(event);
    }
  };

  const onStatusLine: HostServices['onStatusLine'] = (snapshot) => {
    if (!current) return;
    if (snapshot.costUsd !== undefined) {
      applyCostSample({
        agentId: snapshot.sessionId,
        sessionId: snapshot.sessionId,
        source: 'statusline',
        costUsd: snapshot.costUsd,
        model: snapshot.model,
        tokens: { input: snapshot.totalInputTokens, output: snapshot.totalOutputTokens },
        timestamp: Date.now(),
      }, claudeName(snapshot.sessionId));
    }
    tokens.recordMeasuredCache(snapshot.sessionId, {
      hitRatio: snapshot.cacheHitRatio,
      missCauses: snapshot.cacheMissCauses,
      contextUsedPercentage: snapshot.contextUsedPercentage,
      contextWindowSize: snapshot.contextWindowSize,
    });
  };

  // ── Changes of the managers ──

  plans.onChange((boards, changedPlanId) => {
    const run = current;
    if (!run) return;
    if (changedPlanId) writeCheckboxes(run, changedPlanId);
    for (const plan of boards.values()) {
      if (plan.maxBudgetUsd != null && plan.maxBudgetUsd > 0) budgets.setLimit(plan.id, plan.maxBudgetUsd);
    }
  });

  plans.onTaskComplete((task, planId) => {
    if (!current || !task.assignee) return;
    const knownType = agents.getAgent(task.assignee)?.type ?? 'unknown';
    const used = metrics.getMetrics(task.assignee);
    profiles.recordTask({
      taskId: task.id,
      planId,
      agentId: task.assignee,
      agentType: knownType === 'unknown' ? agentTypeFromId(task.assignee) : knownType,
      agentName: task.assigneeName ?? task.assignee,
      role: task.role,
      claimedAt: task.claimedAt ?? Date.now(),
      completedAt: Date.now(),
      status: task.status === 'done' ? 'done' : 'failed',
      durationMs: task.claimedAt ? Date.now() - task.claimedAt : 0,
      inputTokens: used?.inputTokens ?? 0,
      outputTokens: used?.outputTokens ?? 0,
      estimatedCostUsd: used?.estimatedCostUsd ?? 0,
      toolCalls: used?.toolCalls ?? 0,
      errorCount: used?.errorCount ?? 0,
    });
  });

  plans.onTaskClaim((task) => {
    if (!current || !task.assignee || !task.role) return;

    // A handle named after the work lets a peer write to "reviewer-2.1" without
    // looking up a session ID.
    if (!messages.getHandleRoute(task.assignee)) {
      messages.claimHandle(
        task.assignee, agents.getAgent(task.assignee)?.cwd ?? onlyFolder(), `${task.role}-${task.id}`,
        (holder) => !!agents.getAgent(holder),
      );
    }

    // Once per agent and task; a repeated claim would send the same text again.
    const noticeKey = `${task.assignee}|${task.id}`;
    if (memory.roleNotices.has(noticeKey)) return;
    const instructions = roles.getInstructionsForRole(task.role);
    const skills = roles.getSkillsForRole(task.role);
    const role = roles.getRole(task.role);
    if (!instructions && skills.length === 0) return;
    const parts: string[] = [];
    if (role) parts.push(`**Role assigned: ${role.name}**`);
    if (instructions) parts.push(instructions);
    if (skills.length > 0) parts.push(`Recommended skills: ${skills.map((s) => '/' + s.replace('eh-', 'eh:')).join(', ')}`);
    memory.roleNotices.set(noticeKey, true);
    messages.send('event-horizon', 'Event Horizon', task.assignee, parts.join('\n\n'));
  });

  plans.onTaskCancelling((task, planId) => {
    if (!current || !task.assignee) return;
    sendFromEH(task.assignee,
      `Task ${task.id} in plan ${plans.getPlan(planId)?.name ?? planId} was cancelled by the orchestrator (${task.cancelReason ?? 'no reason given'}). ` +
      `Stop work, revert uncommitted changes for it, then call eh_update_task(task_id: ${task.id}, status: 'aborted').`);
  });

  /** Confirms cancellations whose agent can no longer do so. */
  function sweepCancelledTasks(): void {
    const lostByAgent = new Map<string, Array<{ planName: string; orchestrator: string | null; taskId: string }>>();
    for (const board of plans.getAllPlans()) {
      for (const t of board.tasks) {
        if (t.status !== 'cancelling' || !t.assignee || heartbeats.getStatus(t.assignee) !== 'lost') continue;
        const list = lostByAgent.get(t.assignee) ?? [];
        list.push({ planName: board.name, orchestrator: board.orchestratorAgentId, taskId: t.id });
        lostByAgent.set(t.assignee, list);
      }
    }
    for (const [agentId, tasks] of lostByAgent) {
      const removed = new Set(plans.confirmAbortForLostAgent(agentId));
      for (const t of tasks) {
        if (!removed.has(t.taskId) || !t.orchestrator) continue;
        sendFromEH(t.orchestrator,
          `Task ${t.taskId} in plan ${t.planName} was cancelling, but its assignee ${agentId} is lost (no heartbeat). ` +
          'Event Horizon confirmed the abort and removed the task; check the working tree for leftover changes.');
      }
    }
  }

  // ── Events ──

  /** Transcripts of Claude Code sessions. They tell more than the hooks: questions, tokens per turn, tools. */
  const transcripts = new Map<string, TranscriptWatcher>();
  /** When an agent writes another file, its lock on the previous one is released. */
  const lastLockedFile = new Map<string, string>();
  const failureNotices = new Map<string, number>();

  function onAgentEvent(event: AgentEvent): void {
    const run = current;
    if (!run) return;
    try {
      processEvent(event);
    } catch (err) {
      console.warn('[Event Horizon] Could not process an event:', err);
    }
    run.watchdog.onActivity(event.agentId);
  }

  function processEvent(event: AgentEvent): void {
    // An incoming agent.terminate is only a signal. The lifecycle manager comes
    // back here with the one real event.
    if (event.type === 'agent.terminate' && !event.payload?.lifecycle) {
      signalWithOrigin(event.agentId, terminateSignalFor(event), event);
      return;
    }
    if (event.type === 'agent.spawn') {
      // The OpenCode plugin repeats session.created every 30 seconds, which must not bring back a terminated agent.
      if (event.payload?.heartbeat === true && !lifecycle.isAlive(event.agentId)) return;
      // A resumed session keeps its ID.
      lifecycle.revive(event.agentId);
    } else if (event.type !== 'agent.terminate') {
      applyLifecycleClassification(lifecycle, event);
    }

    // `claude --resume` loads its instructions under a session ID that it drops
    // when the user picks a session. Real sessions report more than messages.
    if (event.agentType === 'claude-code' && event.type === 'message.receive' && !agents.getAgent(event.agentId)) return;

    tokens.onEvent(event);
    storeEvent(event, true);

    // OpenCode can send the root of the file system when it does not know the project.
    const cwd = event.payload?.cwd as string | undefined;
    if (!cwd || cwd === '/' || /^[A-Z]:\\?$/i.test(cwd)) {
      const folder = onlyFolder();
      if (folder || cwd) event = { ...event, payload: { ...event.payload, cwd: folder } };
    }

    // A readable address, assigned once and kept for the life of the session.
    messages.ensureAlias(event.agentId, projectRootFor(event.payload?.cwd as string | undefined), event.agentType, event.timestamp);

    if (isCoveredByTranscript(event)) return;
    const remapped = remapSubagent(event);
    if (!remapped) return;
    event = remapped;

    metrics.process(event);
    applyCost(event);
    agents.apply(event);
    bus.sendEvent(forTabs(event));
    server.broadcast(event);

    notifyOrchestratorsOfFailure(event, plans.getAllPlans(), messages, { recent: failureNotices });
    if (event.type === 'agent.spawn') askForRating();
    recordSpan(event);
    postEventDetails(event);
    if (event.type === 'agent.waiting') focusTerminal(event.agentId);
    if (event.type === 'agent.spawn') announcePlans(event.agentId);
    recordFileActivity(event);
    updateFileReadCache(event);
    crossAgentCorrelator.onEvent(event);
    heartbeats.beat(event.agentId);

    if (event.agentType === 'copilot' && event.type === 'agent.idle') readCopilotTokens(event);
    if (event.agentType === 'claude-code') watchTranscript(event);
    // Subagents of OpenCode come from its plugin; OpenCodeSSEWatcher is not connected.
    if (event.agentType === 'opencode' && isLoopbackUrl(event.payload?.serverUrl)) {
      // The connector counts only what arrives while it is connected; OpenCode knows the whole session.
      void backfillSessionCost(
        event.agentId,
        event.payload.serverUrl,
        event.payload.cwd as string | undefined,
        { log: (message) => console.log(message) },
      ).catch(() => { /* best effort */ });
    }
  }

  /** Events from a transcript take a shorter way than those from the hooks. */
  function onTranscriptEvent(event: AgentEvent): void {
    applyLifecycleClassification(lifecycle, event);
    tokens.onEvent(event);
    storeEvent(event);
    metrics.process(event);
    applyCost(event);
    agents.apply(event);
    bus.sendEvent(forTabs(event));

    if (event.type === 'agent.idle') {
      locks.releaseAll(event.agentId);
      lastLockedFile.delete(event.agentId);
    }
    const filePath = event.payload?.filePath as string | undefined;
    if (event.type === 'tool.call' && filePath && WRITE_TOOLS.has(event.payload?.toolName as string)) {
      // Tells the plan watcher who changed a plan file.
      const cwd = cwdOf(event);
      planEditAuthority.recordWrite(event.agentId, path.isAbsolute(filePath) || !cwd ? filePath : path.resolve(cwd, filePath));
      const last = lastLockedFile.get(event.agentId);
      if (last && last !== filePath) locks.release(last, event.agentId);
      lastLockedFile.set(event.agentId, filePath);
    }
  }

  /** `session` tells whether the event counts in the stored session of its agent. */
  function storeEvent(event: AgentEvent, session = false): void {
    const run = current;
    if (!run?.storesEvents) return;
    const entry: JournalEntry = {
      event, workspace: cwdOf(event), ...(session && { session, costUsd: costs.ledger.totalForSession(event.agentId) }),
    };
    journal.add(entry);
    // Until the database is open, the journal keeps the event for it.
    if (!run.database) return;
    try {
      run.database.queueInsert(event, entry.workspace, deriveEventCategory(event.type));
      if (session) storeSession(run.database, entry);
    } catch { /* a failing database must not stop event processing */ }
    if (journal.size > MAX_UNSAVED_SIZE) run.databaseFile?.save();
  }

  /**
   * Adds the events that the database does not have. Their IDs tell which ones.
   * The journal can hold those of an earlier host after newer ones, but the
   * sessions need them in order.
   */
  function addMissing(db: EventHorizonDB, entries: JournalEntry[]): void {
    db.flushSync();
    db.atomically(() => {
      for (const entry of [...entries].sort((a, b) => a.event.timestamp - b.event.timestamp)) {
        // An event that cannot be stored must not keep the history closed at every start.
        attempt('add an event of an earlier host', () => {
          const isNew = db.insertEvent(entry.event, entry.workspace, deriveEventCategory(entry.event.type));
          if (isNew && entry.session) storeSession(db, entry);
        });
      }
    });
  }

  journal.onAdopt((entries) => {
    const db = current?.database;
    if (db) attempt('add events of an earlier host', () => addMissing(db, entries));
  });

  function storeSession(db: EventHorizonDB, { event, workspace, costUsd = 0 }: JournalEntry): void {
    if (event.type === 'agent.spawn') {
      // An agent can report the start of one session several times.
      if (db.getOpenSession(event.agentId)) return;
      db.upsertSession({
        agentId: event.agentId,
        agentName: event.agentName,
        agentType: event.agentType,
        sessionStart: event.timestamp,
        cwd: workspace,
        totalTokensIn: 0, totalTokensOut: 0, totalCostUsd: 0, eventCount: 1,
      });
    } else if (event.type === 'agent.terminate' || event.type === 'agent.idle') {
      const session = db.getOpenSession(event.agentId);
      if (!session) return;
      db.upsertSession({
        ...session,
        sessionEnd: event.type === 'agent.terminate' ? event.timestamp : undefined,
        totalTokensIn: session.totalTokensIn + ((event.payload?.inputTokens as number) ?? 0),
        totalTokensOut: session.totalTokensOut + ((event.payload?.outputTokens as number) ?? 0),
        // The ledger already holds the total of the session, so do not add to it.
        totalCostUsd: Math.max(session.totalCostUsd, costUsd),
        eventCount: session.eventCount + 1,
      });
    }
  }

  /**
   * The open folder that contains a working directory, or the directory itself.
   * Addresses contain the name of the project, so all agents of a repository must
   * get the same one wherever they work in it. The deepest folder wins.
   */
  /** The tabs name an agent after its folder. That is its project, also while it works in a subfolder. */
  function forTabs(event: AgentEvent): AgentEvent {
    const cwd = event.payload?.cwd as string | undefined;
    const project = projectRootFor(cwd);
    return project === cwd ? event : { ...event, payload: { ...event.payload, cwd: project } };
  }

  function projectRootFor(cwd: string | undefined): string | undefined {
    if (!cwd) return cwd;
    let best: string | undefined;
    for (const folder of deps.folders()) {
      if (isInside(folder, cwd) && (!best || folder.length > best.length)) best = folder;
    }
    return best ?? cwd;
  }

  /** Start and end of a session, and events that can start the watcher, still come from the hooks. */
  function isCoveredByTranscript(event: AgentEvent): boolean {
    return event.agentType === 'claude-code'
      && !event.payload?.fromTranscript
      && !event.payload?.transcriptPath
      && event.type !== 'agent.spawn'
      && event.type !== 'agent.terminate'
      && transcripts.has(event.agentId);
  }

  /** Gives events of a Copilot subagent, which have their own session ID, to its parent. Null for an event that does not concern the parent. */
  function remapSubagent(event: AgentEvent): AgentEvent | null {
    if (event.type === 'tool.call' && event.payload?.toolName === 'runSubagent') {
      memory.facts.set('runSubagentParent', event.agentId);
    }
    const parent = memory.facts.get('runSubagentParent');
    if (event.payload?.isSubagent && event.payload?.subagentSessionId && parent) {
      memory.subagentParents.set(String(event.payload.subagentSessionId), parent);
      memory.facts.delete('runSubagentParent');
    }
    const parentId = memory.subagentParents.get(event.agentId);
    if (!parentId) return event;
    // The parent reports itself when it needs input.
    if (event.type === 'agent.waiting') return null;
    if (event.type === 'agent.terminate') memory.subagentParents.delete(event.agentId);
    return { ...event, agentId: parentId };
  }

  /** Once, when a second agent connects. */
  function askForRating(): void {
    if (ratingPromptShown || agents.getAllAgents().length < 2 || globalState.get<boolean>('ratingPromptShown')) return;
    ratingPromptShown = true;
    void track(Promise.resolve(globalState.update('ratingPromptShown', true))).catch(() => { /* asked again next time */ });
    void vscode.window.showInformationMessage(
      'Event Horizon: You\'re running multiple agents! If the extension is useful, a rating on the Marketplace helps others find it.',
      'Rate it',
      'Maybe later',
    ).then((choice) => {
      if (choice !== 'Rate it') return;
      void vscode.env.openExternal(vscode.Uri.parse(
        'https://marketplace.visualstudio.com/items?itemName=HeytalePazguato.event-horizon-vscode&ssr=false#review-details',
      ));
    });
  }

  function recordSpan(event: AgentEvent): void {
    const { agentId, type, payload } = event;
    const end = (kind: 'tool_call' | 'task' | 'agent_session', name: string, result: Record<string, unknown>): void => {
      const spanId = traces.findInflight(agentId, kind, name);
      if (spanId) traces.endSpan(spanId, result);
    };
    const toolName = (payload?.toolName as string) ?? 'unknown';
    const taskName = (payload?.taskId as string) ?? 'task';
    // The folder tells later to which project a span belongs.
    const cwd = cwdOf(event);
    if (type === 'tool.call') {
      traces.startSpan('tool_call', toolName, agentId, agentId, { toolName, filePath: payload?.filePath, isSkill: payload?.isSkill, cwd });
    } else if (type === 'tool.result') {
      end('tool_call', toolName, { result: 'completed' });
    } else if (type === 'task.start') {
      traces.startSpan('task', taskName, agentId, agentId, { isSubagent: payload?.isSubagent, cwd });
    } else if (type === 'task.complete' || type === 'task.fail') {
      end('task', taskName, { status: type === 'task.complete' ? 'completed' : 'failed' });
    } else if (type === 'agent.spawn') {
      traces.startSpan('agent_session', event.agentName, agentId, agentId, { agentType: event.agentType, cwd });
    } else if (type === 'agent.idle' || type === 'agent.terminate') {
      end('agent_session', event.agentName, { reason: type });
    }
  }

  function postEventDetails(event: AgentEvent): void {
    const { agentId, payload } = event;
    if (payload?.hookType === 'context_compaction') {
      bus.publish({ type: 'compaction-event', agentId, preTokens: payload.preTokens, postTokens: payload.postTokens, timestamp: event.timestamp });
    }
    if (event.type === 'agent.spawn' && payload?.mcpServers) {
      bus.publish({ type: 'mcp-servers-update', agentId, servers: payload.mcpServers });
    }
  }

  function focusTerminal(agentId: string): void {
    if (setting('spawnTerminalFocus', 'focus-on-interaction') !== 'focus-on-interaction') return;
    void workers.showTerminal(agentId, true).catch(() => { /* its window has just closed */ }); // leaves the keyboard focus where it is
  }

  /**
   * Tells an agent about the active plans. Agents report a start also when they
   * resume or compact, so this is sent only when the plans have changed since the
   * last notice and the agent has read that one. It would bury peer messages otherwise.
   */
  function announcePlans(agentId: string): void {
    const active = plans.getAllPlans().filter((p) => p.status === 'active');
    const signature = active.map((p) => p.id).sort().join(',');
    if (memory.planNotices.get(agentId) === signature || messages.hasUnreadFrom(agentId, 'event-horizon')) return;
    if (active.length === 1) {
      const [plan] = active;
      const count = (status: string): number => plan.tasks.filter((t) => t.status === status).length;
      messages.send('event-horizon', 'Event Horizon', agentId,
        `A shared plan "${plan.name}" is active (${count('done')}/${plan.tasks.length} done, ${count('pending')} pending). `
        + 'Use eh_get_plan to see tasks and eh_claim_task to claim work.');
    } else if (active.length > 1) {
      messages.send('event-horizon', 'Event Horizon', agentId,
        `${active.length} active plans available. Use eh_list_plans to see them and eh_get_plan with a plan_id to view tasks.`);
    }
    memory.planNotices.set(agentId, signature);
  }

  function recordFileActivity(event: AgentEvent): void {
    const filePath = event.payload?.filePath as string | undefined;
    if (event.type !== 'tool.call' || !filePath) return;
    const toolName = event.payload?.toolName as string;
    const cwd = cwdOf(event);
    fileActivity.record({
      filePath: path.isAbsolute(filePath) || !cwd ? filePath : path.resolve(cwd, filePath),
      ...(cwd && { cwd }),
      agentId: event.agentId,
      agentName: event.agentName,
      action: !WRITE_TOOLS.has(toolName) ? 'read' : toolName.startsWith('Write') ? 'write' : 'edit',
      timestamp: event.timestamp,
    });
  }

  /** Keeps files that agents read in memory, and drops them when an agent writes them. */
  function updateFileReadCache(event: AgentEvent): void {
    const { payload } = event;
    const toolName = (payload?.toolName ?? payload?.tool) as string;
    const isTool = event.type === 'tool.call' || event.type === 'tool.result';
    const reads = event.type === 'file.read' || (isTool && READ_TOOLS.has(toolName));
    const writes = event.type === 'file.write' || (isTool && WRITE_TOOLS.has(toolName));
    const filePath = (payload?.filePath ?? payload?.file_path ?? payload?.path ?? payload?.file) as string | undefined;
    if (!filePath || !(reads || writes)) return;
    const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(cwdOf(event) ?? '', filePath);
    if (writes) {
      fileReadCache.invalidate(absolute);
      return;
    }
    void (async () => {
      try {
        const stat = await fs.promises.stat(absolute);
        if (!stat.isFile()) return;
        const existing = fileReadCache.get(absolute);
        if (stat.size <= MAX_CACHED_FILE_BYTES && existing?.mtimeMs !== stat.mtimeMs) {
          const content = await fs.promises.readFile(absolute, 'utf8');
          fileReadCache.record(absolute, content, stat.mtimeMs, event.agentId, event.timestamp);
          fileReadCache.prune();
        } else if (existing) {
          fileReadCache.record(absolute, existing.content, existing.mtimeMs, event.agentId, event.timestamp);
          fileReadCache.prune();
        }
      } catch { /* missing or unreadable */ }
    })();
  }

  /** Copilot's hooks report no tokens, but its transcript can contain them. */
  function readCopilotTokens(event: AgentEvent): void {
    const transcript = event.payload?.transcriptPath as string | undefined;
    const run = current;
    if (!transcript) return;
    void fs.promises.readFile(transcript, 'utf8').then((raw) => {
      if (current !== run) return;
      type Usage = Record<string, number> | undefined;
      const data = JSON.parse(raw) as { usage?: Usage; turns?: Array<{ usage?: Usage }>; messages?: Array<{ usage?: Usage }> };
      const usages = data.usage ? [data.usage] : (data.turns ?? data.messages ?? []).map((turn) => turn.usage);
      const sum = (field: string): number => usages.reduce((total, usage) => total + (usage?.[field] ?? 0), 0);
      const inputTokens = sum('input_tokens');
      const outputTokens = sum('output_tokens');
      if (inputTokens <= 0 && outputTokens <= 0) return;
      const tokenEvent: AgentEvent = {
        id: `copilot-tokens-${Date.now()}`,
        agentId: event.agentId,
        agentName: event.agentName,
        agentType: 'copilot',
        type: 'agent.idle',
        timestamp: Date.now(),
        payload: { inputTokens, outputTokens, fromTranscript: true },
      };
      metrics.process(tokenEvent);
      bus.sendEvent(tokenEvent);
    }).catch(() => { /* not accessible or not JSON */ });
  }

  function watchTranscript(event: AgentEvent): void {
    const { agentId } = event;
    const transcriptPath = event.payload?.transcriptPath as string | undefined;
    if (!transcriptPath || transcripts.has(agentId)) return;
    const watcher: TranscriptWatcher = new TranscriptWatcher(transcriptPath, agentId, event.agentName, agentId, {
      // A destroyed watcher can still be reading.
      onEvent: (e) => { if (transcripts.get(agentId) === watcher) onTranscriptEvent(e); },
      onPosition: (bytes) => { if (transcripts.get(agentId) === watcher) memory.transcripts.set(agentId, { path: transcriptPath, bytes }); },
    });
    transcripts.set(agentId, watcher);
    const processed = memory.transcripts.get(agentId);
    void track(watcher.start(processed?.path === transcriptPath ? processed.bytes : 0).then(() => {
      // It opens its file watch after the first read, even when it was destroyed meanwhile.
      if (transcripts.get(agentId) !== watcher) watcher.destroy();
    }));
  }

  // ── Plan files ──

  function createPlanFileWatcher(): PlanFileWatcher {
    return new PlanFileWatcher({
      factory: deps.watchPlanFile,
      readFile: readPlanFile,
      getSelfWriteHash: (planId) => {
        const plan = plans.getPlan(planId);
        // A file that was missing is read even if nothing in it has changed: that ends the mark.
        return plan && !plan.sourceMissing ? plan.lastSelfWriteHash ?? null : null;
      },
      onContent: applyPlanFile,
      onMissing: (planId) => plans.markSourceMissing(planId, true),
    });
  }

  /** Marks the plans of a file that is gone or is not the same file any more. */
  async function reportMissing<T>(file: string, work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (err) {
      if (current && err instanceof RefusedFileError) {
        for (const plan of plans.getAllPlans()) if (plan.sourceFile === file) plans.markSourceMissing(plan.id, true);
      }
      throw err;
    }
  }

  function createPlanWriteBack(): PlanWriteBack {
    return new PlanWriteBack({
      readFile: (p) => track(reportMissing(p, readPlanFile(p))),
      writeFile: (p, s) => track(reportMissing(p, writePlanFile(p, s))),
      isLockedByOther: (p) => locks.query(p, '__eh_writeback__').allowed === false,
      setSelfWriteHash: (planId, hash) => plans.setSelfWriteHash(planId, hash),
      onSettled: (planId) => memory.unwrittenPlans.delete(planId),
      log: (msg) => console.warn(`[Event Horizon] ${msg}`),
    });
  }

  function writeCheckboxes(run: HostRun, planId: string): void {
    const board = plans.getPlan(planId);
    const sync = board ? plans.getSourceFileSync(board.id) : null;
    if (!board || board.sourceMissing || !sync?.sourceFile || sync.sourceFile === 'inline') return;
    memory.unwrittenPlans.set(planId, true);
    run.planWriteBack.schedule(planId, sync.sourceFile, sync.taskStatuses);
  }

  function onPlanLoaded(planId: string, sourceFile: string): void {
    if (sourceFile && sourceFile !== 'inline') current?.planFiles.watch(planId, sourceFile);
  }

  function onPlanClosed(planId: string): void {
    current?.planFiles.unwatch(planId);
    current?.planWriteBack.cancel(planId);
  }

  function applyPlanFile(planId: string, markdown: string): void {
    const board = plans.getPlan(planId);
    if (!board) return;
    const editor = planEditAuthority.lastWriter(board.sourceFile);
    const result = plans.applyFileChange(planId, markdown, editor);
    if (result.applied || !result.reason || result.reason === 'not-found' || !board.orchestratorAgentId) return;
    const duplicates = result.diff?.duplicateIds ?? [];
    const why: Record<string, string> = {
      'not-orchestrator': 'the edit was made by a non-orchestrator agent; only the orchestrator may edit the plan file',
      'renumber': 'too many task IDs were removed while new ones were added (suspected renumbering); never renumber or reuse task IDs',
      'duplicate-ids': `the file contains duplicate task IDs${duplicates.length ? ` (${duplicates.join(', ')})` : ''}`,
      'parse-error': 'the file could not be parsed into tasks',
    };
    sendFromEH(board.orchestratorAgentId,
      `Plan file sync rejected for plan "${board.name}" (${board.sourceFile}): ${why[result.reason] ?? result.reason}. ` +
      `Editor: ${editor ?? 'unknown (unattributed edit)'}. The live board was left unchanged; fix the file and save again.`);
  }

  // ── Start ──

  function start(options: HostStartOptions): Promise<void> {
    if (current) return current.started;
    const run: HostRun = {
      dir: options.dir,
      takeover: options.takeover ?? false,
      hasReadUnsaved: false,
      storesEvents: setting('persistence.enabled', true),
      stopping: false,
      opening: Promise.resolve(),
      isOpening: true,
      started: Promise.resolve(),
      cleanups: [],
      database: null,
      databaseFile: null,
      telemetry: null,
      telemetryFile: null,
      knowledgeStore: null,
      planFiles: createPlanFileWatcher(),
      planWriteBack: createPlanWriteBack(),
      watchdog: createWatchdog(),
    };
    current = run;
    run.opening = (stopping ? stopping.then(() => open(run)) : open(run)).finally(() => { run.isOpening = false; });
    run.started = run.opening.catch(async (err: unknown) => {
      await (current === run ? stop() : stopping);
      throw err;
    });
    return run.started;
  }

  async function open(run: HostRun): Promise<void> {
    if (run.stopping) return;
    run.watchdog.start();
    startTimers(run);
    seedOpenCodeTotals();
    locks.setOwnershipRule(planEditAuthority.ownershipRuleFor(() => plans.getAllPlans()));
    onStop(run, () => locks.setOwnershipRule(null));
    for (const board of plans.getAllPlans()) {
      if (board.status !== 'archived') onPlanLoaded(board.id, board.sourceFile);
    }
    for (const planId of memory.unwrittenPlans.keys()) writeCheckboxes(run, planId);

    // No event needs the hook files to be up to date, so only stop() waits for them.
    track(refreshHooks(run)).catch((err: unknown) => console.warn('[Event Horizon] Could not update the hooks:', err));
    if (run.storesEvents) await openPersistence(run);
    assignOldKnowledge();
    if (!run.stopping && setting('knowledge.autoDiscover', true)) attempt('import instruction files', () => startInstructionImport(run));
  }

  /** The connector adds up the messages it sees, and would start at zero in a new host. */
  function seedOpenCodeTotals(): void {
    for (const { id, type } of agents.getAllAgents()) {
      const row = type === 'opencode' && !getTokenTotals(id) ? costs.ledger.row(id, id, 'agent-reported') : undefined;
      if (row) seedTokenAccumulator(id, { inputTokens: row.tokens?.input ?? 0, outputTokens: row.tokens?.output ?? 0, costUsd: row.costUsd });
    }
  }

  function createWatchdog(): Watchdog {
    const watchdog = new Watchdog({
      spawnRegistry: workers,
      planBoardManager: plans,
      timeoutMs: setting('watchdog.timeoutMinutes', 10) * 60_000,
      emitTaskFail: (agentId, taskId, reason) => {
        const agent = agents.getAgent(agentId);
        onAgentEvent({
          id: `watchdog-${agentId}-${Date.now()}`,
          timestamp: Date.now(),
          agentId,
          agentName: agent?.name ?? agentId,
          agentType: (agent?.type ?? 'unknown') as AgentType,
          type: 'task.fail',
          payload: { taskId, reason, source: 'watchdog' },
        });
      },
      reportSilence: (agentId) => lifecycle.registerSignal(agentId, 'heartbeat-lost'),
    });
    // A worker that already runs would otherwise count as silent since it was started, and be stopped.
    for (const agentId of workers.getSpawnedAgents().keys()) watchdog.onActivity(agentId);
    return watchdog;
  }

  function startTimers(run: HostRun): void {
    const startedAt = Date.now();
    every(run, 30_000, () => {
      if (Date.now() - startedAt >= CANCEL_SWEEP_GRACE_MS) sweepCancelledTasks();
    });
    every(run, 30_000, checkHeartbeats);
    // The saved state can name agents that ended while no window was open.
    if (!run.takeover) after(run, CANCEL_SWEEP_GRACE_MS, () => { checkHeartbeats(); lifecycle.purgeStale(); });
    every(run, 5_000, () => { if (bus.isOpen && traces.size > 0) postTraces(); });
    every(run, 30_000, postCostInsights);
    every(run, 15_000, postWormholes);
    startShips(run);
    const settings = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('eventHorizon.watchdog.timeoutMinutes')) return;
      run.watchdog.setTimeoutMs(setting('watchdog.timeoutMinutes', 10) * 60_000);
      run.watchdog.start();
    });
    onStop(run, () => settings.dispose());
  }

  async function refreshHooks(run: HostRun): Promise<void> {
    await hooks.writeLockScripts();
    const installed = await Promise.all(hooks.agents.map((agent) => agent.isInstalled()));
    for (const [i, agent] of hooks.agents.entries()) {
      if (run.stopping) return;
      if (!installed[i]) continue;
      // A settings file with an error must not keep the other agents from their update.
      await agent.install('refresh').catch((err: unknown) => console.warn(`[Event Horizon] Could not update the setup of ${agent.type}:`, err));
    }
    if (run.stopping) return;
    // The search blocks the editor while it runs programs, and one offer per window is enough.
    if (!run.takeover && !hooksOffered && setting('autoDetect.enabled', true)) {
      hooksOffered = true;
      offerHooks(await hooks.findUnconfigured());
      if (run.stopping) return;
    }
    await hooks.writeSkills();
    if (!run.stopping) await hooks.nudgeAgents();
  }

  function offerHooks(found: DetectedAgent[]): void {
    if (found.length === 0) return;
    const one = found.length === 1;
    void vscode.window.showInformationMessage(
      `Event Horizon detected ${found.map((a) => a.name).join(', ')} ${one ? 'is' : 'are'} installed but ${one ? 'has' : 'have'} no EH hooks configured. Set up hooks to start visualizing?`,
      'Configure',
      'Dismiss',
    ).then(async (choice) => {
      if (choice !== 'Configure') return;
      const picks = await vscode.window.showQuickPick(
        found.map((a) => ({ label: a.name, picked: true, agent: a })),
        { canPickMany: true, placeHolder: 'Select agents to configure hooks for' },
      );
      if (!picks || picks.length === 0) return;
      for (const { agent } of picks) {
        try {
          await hooks.agents.find((a) => a.type === agent.type)?.install('connect');
        } catch (err) {
          void vscode.window.showWarningMessage(`Event Horizon: failed to configure ${agent.name} — ${String(err)}`);
        }
      }
      void vscode.window.showInformationMessage(`Event Horizon: configured ${picks.length} agent(s).`);
    });
  }

  async function openPersistence(run: HostRun): Promise<void> {
    attempt('start the project graphs', () => startProjectGraphs(run));
    await openHistory(run);
    if (!run.stopping) await openTelemetry(run);
  }

  /** The databases are replaced only as a whole, so a takeover need not check them again. */
  const databaseOptions = (run: HostRun) => ({ verify: !run.takeover });

  /**
   * A file that cannot be read stays as it is: nothing is saved over it, and
   * the unsaved events stay in the journal.
   */
  async function openHistory(run: HostRun): Promise<void> {
    const file = path.join(run.dir, DATABASE_FILE);
    let db: EventHorizonDB | null = null;
    try {
      // First, so that they are safe in the journal whatever happens to the database.
      const unsaved = await readIfPresent(path.join(run.dir, UNSAVED_FILE));
      if (run.stopping) return;
      journal.adopt(parseUnsavedEvents(unsaved));
      run.hasReadUnsaved = true;
      const data = await readIfPresent(file);
      if (run.stopping) return;
      db = await EventHorizonDB.create(data ?? undefined, databaseOptions(run));
      if (run.stopping) {
        db.close();
        return;
      }
      addMissing(db, journal.entries());
      connectDatabase(run, db, file);
      console.log(`[Event Horizon] Opened ${file}`);
    } catch (err) {
      console.error('[Event Horizon] Could not open the saved history:', err);
      disconnectDatabase(run);
      if (db) attempt('close the database', () => db!.close());
      void vscode.window.showErrorMessage(`Event Horizon: the saved history could not be read and is not updated. ${file}`);
    }
  }

  function parseUnsavedEvents(data: Buffer | null): JournalEntry[] {
    try {
      return data ? readEntries(JSON.parse(data.toString('utf8'))) : [];
    } catch {
      return []; // damaged
    }
  }

  function saveUnsavedEvents(run: HostRun): boolean {
    const file = path.join(run.dir, UNSAVED_FILE);
    if (!run.hasReadUnsaved && fs.existsSync(file)) journal.adopt(parseUnsavedEvents(fs.readFileSync(file)));
    return writeGuardedSync(file, JSON.stringify(journal.entries()), isHost);
  }

  function connectDatabase(run: HostRun, db: EventHorizonDB, file: string): void {
    openKnowledge(run, db);
    costs.ledger.attach(db);
    const handle = {
      flush: () => db.flushSync(), isDirty: () => db.isDirty(), save: () => db.save(), sizeBytes: () => db.getDbSizeBytes(),
    };
    const databaseFile = new DatabaseFile(file, handle, isHost, () => {
      const { last } = journal;
      return () => {
        journal.markSaved(last);
        // At once: a later removal could hit the file that the next close writes.
        removeQuietly(path.join(run.dir, UNSAVED_FILE));
      };
    });
    run.database = db;
    run.databaseFile = databaseFile;
    server.setEventSearch(new EventSearchEngine(db));
    postCostTotals();
    every(run, SAVE_INTERVAL_MS, () => databaseFile.save());

    const prune = (): void => attempt('remove old events', () => {
      const days = setting('persistence.retentionDays', 30);
      const pruned = db.pruneEvents(days * DAY_MS);
      if (pruned > 0) console.log(`[Event Horizon] Pruned ${pruned} events older than ${days} days`);
    });
    // Later at a takeover, when agents are waiting for answers.
    if (run.takeover) after(run, PRUNE_DELAY_MS, prune);
    else prune();
  }

  function disconnectDatabase(run: HostRun): void {
    server.setEventSearch(undefined);
    costs.ledger.detach();
    run.knowledgeStore?.close();
    run.knowledgeStore = null;
    run.database = null;
    run.databaseFile = null;
  }

  /**
   * Telemetry has its own file, because sql.js writes a whole database on every
   * save. A failure here affects nothing else.
   */
  async function openTelemetry(run: HostRun): Promise<void> {
    const file = path.join(run.dir, TELEMETRY_FILE);
    try {
      const data = await readIfPresent(file);
      const store = await TelemetryStore.create(data ?? undefined, databaseOptions(run));
      if (run.stopping) {
        store.close();
        return;
      }
      const handle = {
        flush: () => { store.flush(); }, isDirty: () => store.isDirty(), save: () => store.save(), sizeBytes: () => store.sizeBytes(),
      };
      const telemetryFile = new DatabaseFile(file, handle, isHost);
      store.prune(setting('telemetry.retentionDays', 7) * DAY_MS);
      run.telemetry = store;
      run.telemetryFile = telemetryFile;
      every(run, TELEMETRY_DRAIN_INTERVAL_MS, () => { store.flush(); });
      every(run, TELEMETRY_SAVE_INTERVAL_MS, () => telemetryFile.save());
    } catch (err) {
      console.warn('[Event Horizon] Telemetry is not stored:', err);
    }
  }

  function openKnowledge(run: HostRun, db: EventHorizonDB): void {
    const store = new ClosableKnowledgeStore(db);
    // attachStore reads every row again. Once the shared state has held all
    // entries, a row that it lacks was deleted after the last save, and one of
    // the same age can only have been assigned since.
    if (memory.facts.has('knowledgeComplete')) {
      const { workspace, plans: ofPlans } = knowledge.serialize();
      const held = new Map(workspace.map((e) => [KnowledgeStore.rowId(e), e]));
      for (const [planId, entries] of ofPlans) {
        for (const e of entries) held.set(KnowledgeStore.rowId(e, planId), e);
      }
      for (const { entry, planId } of store.load({ includeExpired: true })) {
        const own = held.get(KnowledgeStore.rowId(entry, planId));
        if (!own) store.delete(entry, planId);
        else if (own.updatedAt === entry.updatedAt && own.assignment !== entry.assignment) store.upsert(own, planId);
      }
    }
    run.knowledgeStore = store;
    knowledge.attachStore(store);
    memory.facts.set('knowledgeComplete', 'yes');
  }

  // ── Knowledge of versions that stored no project ──

  let assigning: Promise<void> = Promise.resolve();

  /**
   * Finds the projects of such entries in the background, after the start and
   * after each merge of an editor's old data. Does nothing when there are none.
   */
  function assignOldKnowledge(): void {
    assigning = track(assigning.then(async () => {
      const run = current;
      // Only the saved events tell where most authors worked. Without them the entries wait.
      if (!run || (run.storesEvents && !run.database)) return;
      const old = knowledge.oldEntries().filter((entry) => entry.source !== 'auto' && entry.authorId !== 'user');
      const saved: Array<string | null> = [];
      while (run.database && saved.length < old.length) {
        const some = old.slice(saved.length, saved.length + ENTRIES_PER_SEARCH);
        saved.push(...run.database.findAgentFolders(some.map(({ authorId, updatedAt }) => ({ agentId: authorId, at: updatedAt }))));
        await new Promise((resolve) => setImmediate(resolve));
        if (run.stopping) return;
      }
      const folders = deps.folders();
      const roots = new Map<string, Promise<string | null>>();
      const rootOf = (folder: string | null | undefined): Promise<string | null> => {
        if (!folder) return Promise.resolve(null);
        const root = roots.get(folder) ?? resolveFormerRoot(folder, folders);
        roots.set(folder, root);
        return root;
      };
      const projects = new Map(await Promise.all(old.map(async (entry, i) =>
        [entry, (await rootOf(saved[i])) ?? (await rootOf(agents.getAgent(entry.authorId)?.cwd))] as const)));
      if (run.stopping) return;
      // An entry that came meanwhile waits for the next call.
      knowledge.assignOldEntries((entry) => (entry.authorId === 'user' ? null : projects.get(entry)));
      for (const root of graphs.openRoots()) {
        const store = graphs.getStore(root);
        if (store) showKnowledge(root, store);
      }
    })).catch((err: unknown) => console.warn('[Event Horizon] Could not assign the knowledge of older versions to projects:', err));
  }

  // ── Project graphs ──

  /** Lets a graph that was opened or built contain the entries of its project, and no others. */
  function showKnowledge(root: string, store: ProjectGraphStore): void {
    // Until then, entries can be missing because the database was not read yet.
    if (!memory.facts.has('knowledgeComplete')) return;
    const { workspace, plans: ofPlans } = knowledge.serialize();
    const entries = [
      ...workspace.map((entry) => ({ entry, project: entry.projectRoot })),
      // Versions before 3.5.0 did not store the project with the entry.
      ...ofPlans.flatMap(([planId, notes]) =>
        notes.map((entry) => ({ entry, project: entry.projectRoot ?? plans.getPlan(planId)?.projectRoot }))),
    ];
    attempt('update the knowledge in a project graph', () =>
      syncKnowledge(store, root, entries.flatMap(({ entry, project }) => (project && sameRoot(project, root) ? [entry] : []))));
  }

  /** Project roots by folder, because finding one reads the disk. */
  const projectRoots = new Map<string, Promise<string | null>>();
  const projectListeners: Array<() => void> = [];

  function projectOf(folder: string): Promise<string | null> {
    let root = projectRoots.get(folder);
    if (!root) {
      root = resolveProjectRoot(folder, deps.folders());
      projectRoots.set(folder, root);
    }
    return root;
  }

  async function firstProject(folders: Array<string | undefined>): Promise<string | null> {
    for (const folder of folders) {
      const root = folder ? await projectOf(folder) : null;
      if (root) return root;
    }
    return null;
  }

  async function projectOfWindow(windowId: string): Promise<string | null> {
    const folders = deps.windows ? deps.windows.all().find((w) => w.windowId === windowId)?.folders : deps.folders();
    return firstProject([folders?.[0]]);
  }

  async function openProjects(): Promise<string[]> {
    const folders = deps.windows ? deps.windows.all().flatMap((w) => w.folders) : deps.folders();
    const roots = await Promise.all(folders.map(projectOf));
    return [...new Map(roots.flatMap((root) => (root ? [[pathKey(root), root] as const] : []))).values()];
  }

  function projectsChanged(): void {
    projectRoots.clear();
    for (const listener of projectListeners) listener();
  }

  const graphBridge = new ProjectEventBridge({
    graphs,
    // A folder that cannot be a project, such as the root of the disk, tells nothing.
    projectOfEvent: (event) => firstProject([event.payload?.cwd as string | undefined, agents.getAgent(event.agentId)?.cwd, onlyFolder()]),
    projectOfEntry: async (entry) => entry.projectRoot ?? null,
  });

  /** Lets graphs be opened when they are needed. Only the tool `eh_build_graph` creates one. */
  function startProjectGraphs(run: HostRun): void {
    server.setProjectGraph(graphs, graphScanner);
    server.setGraphBridge(graphBridge);
    knowledge.setEventBridge(graphBridge);
    every(run, SAVE_INTERVAL_MS, () => {
      projectRoots.clear();
      graphs.save();
      graphs.closeIdle();
    });
    onStop(run, windows.onChange(projectsChanged));
    projectsChanged();
  }

  /** Imports instruction files such as CLAUDE.md as knowledge and follows their changes. */
  function startInstructionImport(run: HostRun): void {
    onStop(run, importInstructionFiles(knowledge, {
      folders: deps.folders,
      onChange: (listener) => windows.onChange(listener),
    }));
  }

  // ── Stop ──

  function stop(): Promise<void> {
    const run = current;
    if (!run) return stopping ?? Promise.resolve();
    current = null;
    run.stopping = true;
    const done: Promise<void> = close(run).finally(() => {
      if (stopping === done) stopping = null;
    });
    stopping = done;
    return done;
  }

  async function close(run: HostRun): Promise<void> {
    for (const end of run.cleanups) attempt('end a service', end);
    lifecycle.dispose();
    run.watchdog.stop();
    attempt('end the watchers of plan files', () => run.planFiles.disposeAll());
    run.planWriteBack.dispose();
    for (const watcher of transcripts.values()) watcher.destroy();
    transcripts.clear();

    // No await before the last save: the editor may end the process without
    // waiting for a promise, and nothing may be written once the port is free.
    closeDatabase(run);
    knowledge.setEventBridge(undefined);
    server.setGraphBridge(undefined);
    let left = MAX_CLOSING_BYTES;
    const isSmall = (file: DatabaseFile): boolean => {
      const bytes = file.unsavedBytes();
      if (bytes > left) return false;
      left -= bytes;
      return true;
    };
    graphs.closeAll(isSmall);
    closeTelemetry(run, isSmall);

    await run.opening.catch(() => { /* reported by start */ });

    // A finished write can lead to the next one.
    while (pending.size > 0) await Promise.all(pending);
  }

  /**
   * Nothing may use the database after this: each store that holds it lets go of it, so the next start can attach another.
   *
   * The database itself is not written, because that can take longer than the
   * editor or the next host waits. The events that it lacks go to a small file,
   * and the next start adds them. The shared state has the costs and the knowledge.
   */
  function closeDatabase(run: HostRun): void {
    const { database, databaseFile } = run;
    let isSaved = !run.storesEvents || journal.entries().length === 0;
    if (!isSaved) attempt('save the latest events', () => { isSaved = saveUnsavedEvents(run); });
    if (!database) return;
    attempt('save the database', () => databaseFile?.close(!isSaved || !journal.isComplete));
    disconnectDatabase(run);
    attempt('close the database', () => database.close());
  }

  function closeTelemetry(run: HostRun, maySave: (file: DatabaseFile) => boolean): void {
    const { telemetry, telemetryFile } = run;
    if (!telemetry) return;
    attempt('save the telemetry', () => telemetryFile?.close(maySave(telemetryFile)));
    attempt('close the telemetry', () => telemetry.close());
    run.telemetry = null;
  }

  function moveTo(dir: string): void {
    if (!current) return;
    current.dir = dir;
    current.databaseFile?.moveTo(dir);
    current.telemetryFile?.moveTo(dir);
    // The data of an editor was added before.
    assignOldKnowledge();
  }

  return {
    start,
    stop,
    moveTo,
    onAgentEvent,
    onOtlpMetrics,
    onOtlpLogs,
    onStatusLine,
    onPlanLoaded,
    onPlanClosed,
    projectRootFor,
    purgeStaleAgents: (among) => (current ? lifecycle.purgeStale({ includeStale: true, among }) : []),
    periodicUpdates,
    graphs,
    projectOfWindow,
    openProjects,
    onProjectsChange: (listener) => { projectListeners.push(listener); },
    get database() { return current?.database ?? null; },
    get telemetry() { return current?.telemetry ?? null; },
    get databaseProblem() {
      if (current?.database) return null;
      if (!setting('persistence.enabled', true)) return 'Persistence is disabled. Enable eventHorizon.persistence.enabled to keep a history.';
      return current?.isOpening ? 'The saved history is still being opened. Try again in a moment.' : 'The saved history is not available.';
    },
  };
}
