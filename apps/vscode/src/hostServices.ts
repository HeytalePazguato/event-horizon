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
import { deriveEventCategory } from '@event-horizon/core';
import type { AgentEvent, AgentType } from '@event-horizon/core';
import { AgentDetector, type DetectedAgent, type DetectedAgentType } from './agentDetector';
import { AgentLifecycleManager, type DeathSignal } from './agentLifecycle';
import { ensureBundledSkills } from './bundledSkills';
import { costSampleFromEvent, type CostSample } from './costTracker';
import { CrossAgentCorrelator } from './crossAgentCorrelator';
import { EventSearchEngine } from './eventSearch';
import type { EventServerCallbacks } from './eventServer';
import type { FileReadCache } from './fileReadCache';
import { INCLUDE_GLOB, deleteScannedEntry, scanFileUri, scanInstructionFiles, writeEntriesToStore } from './instructionFileScanner';
import { KNOWLEDGE_MIGRATED_FLAG, KnowledgeStore, LEGACY_KNOWLEDGE_KEY, migrateLegacyKnowledgeOnce, type StoredKnowledgeEntry } from './knowledgeStore';
import { applyLifecycleClassification } from './lifecycleSignals';
import { backfillSessionCost, forgetBackfill } from './openCodeCostBackfill';
import { notifyOrchestratorsOfFailure } from './orchestratorNotifier';
import { OtlpForwarder } from './otlp/otlpForwarder';
import { OtlpCostAccumulator, otlpLogToEvent } from './otlp/otlpReceiver';
import { TelemetryStore } from './otlp/telemetryStore';
import { EventHorizonDB } from './persistence';
import type { PlanBoard } from './planBoard';
import { PlanEditAuthority } from './planEditAuthority';
import { PlanFileWatcher, type WatchFactory } from './planFileWatcher';
import { PlanWriteBack } from './planWriteBack';
import { EventBridge } from './projectGraph/eventBridge';
import { ProjectGraphLifecycle } from './projectGraph/lifecycle';
import { extractMarkdown } from './projectGraph/markdownExtractor';
import { GraphQueryEngine } from './projectGraph/queryEngine';
import { ProjectGraphScanner } from './projectGraph/scanner';
import { treeSitterExtractor } from './projectGraph/treeSitterExtractor';
import type { SharedManagers } from './session/slices';
import { readMedals, type SharedMessage, type WebviewBus } from './session/webviewBus';
import { setupClaudeCodeHooks, isClaudeCodeHooksInstalled, registerMcpServer, ensureLockScripts } from './setupHooks';
import { setupCopilotHooks, isCopilotHooksInstalled, registerCopilotMcpServer } from './setupCopilotHooks';
import { setupCursorHooks, isCursorHooksInstalled, registerCursorMcpServer } from './setupCursorHooks';
import { setupOpenCodeHooks, isOpenCodeHooksInstalled, registerOpenCodeMcpServer } from './setupOpenCodeHooks';
import type { TelemetryBackup } from './setupTelemetryEnv';
import type { KnowledgeEntry } from './sharedKnowledge';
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
  setProjectGraph(lifecycle: ProjectGraphLifecycle, scanner: ProjectGraphScanner, queries: GraphQueryEngine): void;
  setGraphBridge(bridge: EventBridge | undefined): void;
}

export interface HookSetup {
  agents: Array<{ type: DetectedAgentType; isInstalled(): Promise<boolean>; install(): Promise<void> }>;
  writeLockScripts(): Promise<void>;
  writeSkills(): Promise<void>;
  /** Agents on this computer that have no Event Horizon hooks yet. */
  findUnconfigured(): Promise<DetectedAgent[]>;
  /** Makes running agents report themselves. */
  nudgeAgents(): Promise<void>;
}

export interface HostServiceDeps {
  managers: HostManagers;
  globalState: Pick<vscode.Memento, 'get' | 'update'>;
  /** Folder of the databases. */
  storageDir: string;
  /** Open project folders; the first one is used for agents that report none. */
  folders(): string[];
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
  /** The managers hold the state of a running session, so it wins over the databases. */
  takeover?: boolean;
}

export interface HostServices extends Required<Pick<EventServerCallbacks, 'onOtlpMetrics' | 'onOtlpLogs' | 'onStatusLine'>> {
  /** Resolves when the databases are open. Events are processed from the call on. */
  start(options?: HostStartOptions): Promise<void>;
  /**
   * Ends all activity, then saves and closes the databases. If none is being
   * opened or saved, that is done before this returns its promise.
   */
  stop(): Promise<void>;
  /** The one entry for every event. Never throws; does nothing while stopped. */
  onAgentEvent(event: AgentEvent): void;
  onPlanLoaded(planId: string, sourceFile: string): void;
  onPlanClosed(planId: string): void;
  /** Ends agents that no longer respond and returns their IDs. */
  purgeStaleAgents(): string[];
  /** The updates that are otherwise sent at intervals, for a tab that opens. Tabs that are open get what has changed. */
  periodicUpdates(): SharedMessage[];
  /** Null while stopped, until it is open, and without persistence. */
  readonly database: EventHorizonDB | null;
  readonly telemetry: TelemetryStore | null;
}

function setting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('eventHorizon').get<T>(key, fallback);
}

// ── Saved state ─────────────────────────────────────────────────────────────

/**
 * Addresses are never derived again once assigned, so a peer that holds one can
 * keep using it. Raise this number when the rules for deriving them change:
 * entries of an older version are then dropped once and built anew.
 */
const IDENTITY_SCHEMA_VERSION = 2;

/** The only plan of versions that could hold just one, while it is not converted. */
function legacyPlan(globalState: HostServiceDeps['globalState']): PlanBoard | null {
  if (globalState.get<PlanBoard[]>('planBoards')?.length) return null;
  const plan = globalState.get<PlanBoard>('planBoard');
  return plan && plan.tasks?.length > 0 ? plan : null;
}

/** True without a database, and until its entries have been imported into one. */
function isKnowledgeInGlobalState(globalState: HostServiceDeps['globalState']): boolean {
  return !setting('persistence.enabled', true) || !globalState.get<boolean>(KNOWLEDGE_MIGRATED_FLAG);
}

function agentTypeFromId(agentId: string): AgentType {
  const id = agentId.toLowerCase();
  if (id.includes('claude')) return 'claude-code';
  if (id.includes('opencode') || id.includes('crush')) return 'opencode';
  if (id.includes('copilot')) return 'copilot';
  if (id.includes('cursor')) return 'cursor';
  return 'unknown';
}

/**
 * Puts the values saved in globalState into the managers. Call it once when the
 * window opens: every window shows them, also one that never starts the services.
 */
export function restoreSavedState(globalState: HostServiceDeps['globalState'], managers: HostManagers): void {
  const plans = globalState.get<PlanBoard[]>('planBoards');
  const legacy = legacyPlan(globalState);
  if (plans?.length) managers.plans.restore(plans);
  else if (legacy) managers.plans.restore([legacy.id ? legacy : { ...legacy, id: 'legacy-plan', status: 'active' }]);

  const roles = globalState.get<ReturnType<HostManagers['roles']['serialize']>>('agentRoles');
  if (roles) managers.roles.restore(roles);

  // Agents keep their session ID when the extension restarts, so a saved address
  // still leads to the same agent.
  const identity = <T>(key: string): T[] | undefined => {
    const saved = globalState.get<{ v?: number; entries?: T[] } | T[]>(key);
    // An array is the first format, which had no version.
    return saved && !Array.isArray(saved) && saved.v === IDENTITY_SCHEMA_VERSION ? saved.entries : undefined;
  };
  managers.messages.restoreHandles(identity<{ route: string; agentId: string }>('agentHandles'));
  managers.messages.restoreAliases(identity<{ agentId: string; alias: string }>('agentAliases'));

  const profiles = globalState.get<ReturnType<HostManagers['profiles']['serialize']>>('agentProfiles');
  if (profiles) {
    // Earlier versions saved unknown agent types and negative values.
    managers.profiles.restore(profiles.map((rec) => ({
      ...rec,
      agentType: rec.agentType === 'unknown' ? agentTypeFromId(rec.agentId) : rec.agentType,
      estimatedCostUsd: rec.estimatedCostUsd < 0 ? 0 : rec.estimatedCostUsd,
      inputTokens: rec.inputTokens < 0 ? 0 : rec.inputTokens,
      outputTokens: rec.outputTokens < 0 ? 0 : rec.outputTokens,
    })));
  }

  const modelTiers = globalState.get<ReturnType<HostManagers['modelTiers']['serialize']>>('modelTierStats');
  if (modelTiers) managers.modelTiers.restore(modelTiers);

  const knowledge = globalState.get<KnowledgeEntry[]>(LEGACY_KNOWLEDGE_KEY);
  if (knowledge && isKnowledgeInGlobalState(globalState)) managers.knowledge.restoreWorkspace(knowledge);

  const sessions = globalState.get<Record<string, string>>('sessionStore');
  if (sessions) managers.sessions.restore(sessions);

  const budget = globalState.get<ReturnType<HostManagers['budgets']['serialize']>>('budgetState');
  if (budget) managers.budgets.restore(budget);

  managers.medals.restore(readMedals(globalState.get('medals')));
  managers.singularity.restore(globalState.get<Record<string, unknown>>('singularityStats'));
}

// ── Databases ───────────────────────────────────────────────────────────────

/** The file of one sql.js database, which every save writes as a whole. */
class DatabaseFile {
  private running: Promise<void> | null = null;
  private again = false;
  private closed = false;
  /** An export clears the dirty mark of the database, even when writing it then fails. */
  private failed = false;

  constructor(private readonly file: string, private readonly db: Pick<EventHorizonDB, 'isDirty' | 'save'>) {}

  /** Saves one after another, so an older copy never replaces a newer one. */
  save(): void {
    if (this.closed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (!this.needsSave()) return;
    this.running = this.write().then(() => {
      this.running = null;
      if (!this.again) return;
      this.again = false;
      this.save();
    });
  }

  /** Ends saving in the background. Returns the save that still runs, if there is one. */
  close(): Promise<void> | null {
    this.closed = true;
    return this.running;
  }

  saveSync(): void {
    if (this.needsSave()) fs.writeFileSync(this.file, this.db.save());
  }

  private needsSave(): boolean {
    return this.failed || this.db.isDirty();
  }

  private async write(): Promise<void> {
    try {
      await fs.promises.writeFile(this.file, this.db.save());
      this.failed = false;
    } catch {
      this.failed = true; // the next save tries again
    }
  }
}

function readIfPresent(file: string): Promise<Uint8Array | undefined> {
  return fs.promises.readFile(file).catch(() => undefined);
}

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
      { type: 'claude-code', isInstalled: isClaudeCodeHooksInstalled, install: async () => { await setupClaudeCodeHooks(); await registerMcpServer(); } },
      { type: 'opencode', isInstalled: isOpenCodeHooksInstalled, install: async () => { await setupOpenCodeHooks(); await registerOpenCodeMcpServer(); } },
      { type: 'copilot', isInstalled: isCopilotHooksInstalled, install: async () => { await setupCopilotHooks(); await registerCopilotMcpServer(); } },
      { type: 'cursor', isInstalled: isCursorHooksInstalled, install: async () => { await setupCursorHooks(); await registerCursorMcpServer(); } },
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
  takeover: boolean;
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
  knowledgeInGlobalState: boolean;
  knowledgeTimer: NodeJS.Timeout | null;
  plansTimer: NodeJS.Timeout | null;
  planFiles: PlanFileWatcher;
  planWriteBack: PlanWriteBack;
  watchdog: Watchdog;
}

type TerminateOrigin = Pick<AgentEvent, 'agentName' | 'agentType'> & Partial<Pick<AgentEvent, 'timestamp' | 'payload'>>;

const SAVE_INTERVAL_MS = 60_000;
const TELEMETRY_DRAIN_INTERVAL_MS = 5_000;
const TELEMETRY_SAVE_INTERVAL_MS = 120_000;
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

/** One failing step must not keep the others from running. */
function attempt(what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    console.warn(`[Event Horizon] Could not ${what}:`, err);
  }
}

export function createHostServices(deps: HostServiceDeps): HostServices {
  const { globalState, bus, server, fileReadCache, hooks } = deps;
  const {
    agents, metrics, plans, messages, locks, roles, profiles, knowledge, sessions, heartbeats,
    budgets, modelTiers, traces, tokens, costs, workers, fileActivity, medals, singularity,
  } = deps.managers;

  /** Null while stopped. */
  let current: HostRun | null = null;
  let stopping: Promise<void> | null = null;
  /** Work that a stop must wait for, mostly writes. */
  const pending = new Set<Promise<void>>();
  /** This window has loaded the knowledge database, so entries missing in memory were deleted. */
  let knowledgeIsComplete = false;
  let hooksOffered = false;
  let ratingPromptShown = globalState.get<boolean>('ratingPromptShown') ?? false;

  const crossAgentCorrelator = new CrossAgentCorrelator();
  const planEditAuthority = new PlanEditAuthority((p) => locks.normalizePath(p));
  // One object for the life of the window, because open tabs listen to it.
  const graph = new ProjectGraphLifecycle();
  let graphWork: Promise<void> = Promise.resolve();

  const primaryFolder = (): string | undefined => deps.folders()[0];
  const cwdOf = (event: AgentEvent): string | undefined => (event.payload?.cwd as string | undefined) ?? primaryFolder();

  function track<T>(work: Promise<T>): Promise<T> {
    const settled: Promise<void> = work.then(() => {}, () => {}).then(() => { pending.delete(settled); });
    pending.add(settled);
    return work;
  }

  function saveValue(key: string, value: unknown): void {
    track(Promise.resolve(globalState.update(key, value)))
      .catch((err: unknown) => console.warn(`[Event Horizon] Could not save ${key}:`, err));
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

  /** Same folder, one inside the other, or both inside one open folder. */
  function areAgentsCooperating(cwdA: string, cwdB: string): boolean {
    return isInside(cwdA, cwdB) || isInside(cwdB, cwdA)
      || deps.folders().some((folder) => isInside(folder, cwdA) && isInside(folder, cwdB));
  }

  /** Sends a ship between two cooperating agents. Returns how long to pause before the next check. */
  function sendShip(): number {
    if (!bus.isOpen) return 0;
    const located = agents.getAllAgents().filter((a) => a.cwd);
    const pairs = located.flatMap((a, i) => located.slice(i + 1)
      .filter((b) => areAgentsCooperating(a.cwd!, b.cwd!))
      .map((b) => [a, b] as const));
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
      timer = setTimeout(() => schedule(sendShip()), 1_000 + pause);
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

  workers.onAgentExit((agentId, info, reason) => {
    if (!current) return;
    const agent = agents.getAgent(agentId);
    signalWithOrigin(agentId, reason, {
      agentName: agent?.name ?? info.terminalName,
      agentType: (agent?.type ?? info.type) as AgentType,
    });
  });

  /** Runs once for every terminated agent. Its address stays, because an agent that was wrongly purged must remain reachable. */
  function forgetAgent(agentId: string): void {
    transcripts.get(agentId)?.destroy();
    transcripts.delete(agentId);
    locks.releaseAll(agentId);
    lastLockedFile.delete(agentId);
    forgetBackfill(agentId);
    planNotices.delete(agentId);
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

  /** The single path for costs: store the sample, show the agent's total and charge only the change to budgets. */
  function applyCostSample(sample: CostSample, agentName: string): void {
    const { agentId } = sample;
    const update = costs.record(sample);
    if (!update) return;
    metrics.setResolvedCost(agentId, update.totalUsd, update.estimated);
    // The cost per agent in the tab comes only from here, never from raw payloads.
    bus.publish({ type: 'agent-cost', agentId, costUsd: update.totalUsd, estimated: update.estimated });
    const total = (sample.tokens?.input ?? 0) + (sample.tokens?.output ?? 0);
    const before = lastCostTokens.get(agentId) ?? 0;
    if (total > 0) lastCostTokens.set(agentId, Math.max(total, before));
    if (update.deltaUsd !== 0) recordBudget(agentId, agentName, update.deltaUsd, Math.max(0, total - before));
    postCostTotals();
  }

  /** Charges a change in cost to every active plan the agent works in. */
  function recordBudget(agentId: string, agentName: string, deltaUsd: number, deltaTokens: number): void {
    for (const plan of plans.getAllPlans()) {
      if (plan.status !== 'active' || !plan.tasks.some((t) => t.assignee === agentId)) continue;
      budgets.recordCost(plan.id, agentId, deltaUsd, deltaTokens);
      saveValue('budgetState', budgets.serialize());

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
  // that every cost source reports. It is never cleared: a late export would
  // otherwise start again at zero.
  const otlpCost = new OtlpCostAccumulator();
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

  /** Agent and task pairs that already received role instructions. */
  const roleNotices = new Set<string>();

  function savePlans(): void {
    saveValue('planBoards', plans.serialize());
    saveValue('modelTierStats', modelTiers.serialize());
  }

  plans.onChange((boards, changedPlanId) => {
    const run = current;
    if (!run) return;
    if (run.plansTimer) clearTimeout(run.plansTimer);
    run.plansTimer = setTimeout(() => {
      run.plansTimer = null;
      savePlans();
    }, 1_000);

    const board = changedPlanId ? plans.getPlan(changedPlanId) : null;
    const sync = board ? plans.getSourceFileSync(board.id) : null;
    if (board && !board.sourceMissing && sync?.sourceFile && sync.sourceFile !== 'inline') {
      run.planWriteBack.schedule(board.id, sync.sourceFile, sync.taskStatuses);
    }

    for (const plan of boards.values()) {
      if (plan.maxBudgetUsd != null && plan.maxBudgetUsd > 0) budgets.setLimit(plan.id, plan.maxBudgetUsd);
    }
    saveValue('budgetState', budgets.serialize());
  });

  plans.onTaskComplete((task, planId) => {
    if (!current) return;
    saveValue('sessionStore', sessions.serialize());
    if (!task.assignee) return;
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
    saveValue('agentProfiles', profiles.serialize());
  });

  plans.onTaskClaim((task) => {
    if (!current || !task.assignee || !task.role) return;

    // A handle named after the work lets a peer write to "reviewer-2.1" without
    // looking up a session ID.
    if (!messages.getHandleRoute(task.assignee)) {
      messages.claimHandle(
        task.assignee, agents.getAgent(task.assignee)?.cwd ?? primaryFolder(), `${task.role}-${task.id}`,
        (holder) => !!agents.getAgent(holder),
      );
    }

    // Once per agent and task; a repeated claim would send the same text again.
    const noticeKey = `${task.assignee}|${task.id}`;
    if (roleNotices.has(noticeKey)) return;
    const instructions = roles.getInstructionsForRole(task.role);
    const skills = roles.getSkillsForRole(task.role);
    const role = roles.getRole(task.role);
    if (!instructions && skills.length === 0) return;
    const parts: string[] = [];
    if (role) parts.push(`**Role assigned: ${role.name}**`);
    if (instructions) parts.push(instructions);
    if (skills.length > 0) parts.push(`Recommended skills: ${skills.map((s) => '/' + s.replace('eh-', 'eh:')).join(', ')}`);
    roleNotices.add(noticeKey);
    messages.send('event-horizon', 'Event Horizon', task.assignee, parts.join('\n\n'));
  });

  plans.onTaskCancelling((task, planId) => {
    if (!current || !task.assignee) return;
    sendFromEH(task.assignee,
      `Task ${task.id} in plan ${plans.getPlan(planId)?.name ?? planId} was cancelled by the orchestrator (${task.cancelReason ?? 'no reason given'}). ` +
      `Stop work, revert uncommitted changes for it, then call eh_update_task(task_id: ${task.id}, status: 'aborted').`);
  });

  roles.onChange(() => {
    if (current) saveValue('agentRoles', roles.serialize());
  });

  medals.onChange(() => {
    if (current) saveValue('medals', medals.serialize());
  });
  singularity.onChange(() => {
    if (current) saveValue('singularityStats', singularity.serialize());
  });

  messages.setOnIdentityChanged(() => {
    if (!current) return;
    saveValue('agentHandles', { v: IDENTITY_SCHEMA_VERSION, entries: messages.serializeHandles() });
    saveValue('agentAliases', { v: IDENTITY_SCHEMA_VERSION, entries: messages.serializeAliases() });
  });

  knowledge.onChange(() => {
    const run = current;
    if (!run) return;
    if (run.knowledgeInGlobalState) {
      saveValue(LEGACY_KNOWLEDGE_KEY, knowledge.serializeWorkspace());
    } else if (run.knowledgeStore && !run.knowledgeTimer) {
      // Knowledge changes rarely and must survive a restart, so do not wait for the next interval.
      run.knowledgeTimer = setTimeout(() => {
        run.knowledgeTimer = null;
        run.databaseFile?.save();
      }, 1_000);
    }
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
  /** Copilot reports subagents under their own session ID; they are shown with their parent. */
  const subagentToParent = new Map<string, string>();
  let lastRunSubagentParent: string | null = null;
  /** The active plans each agent was last told about. */
  const planNotices = new Map<string, string>();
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

    tokens.onEvent(event);
    storeEvent(event);
    storeSession(event);

    // OpenCode can send the root of the file system when it does not know the project.
    const cwd = event.payload?.cwd as string | undefined;
    const folder = primaryFolder();
    if (folder && (!cwd || cwd === '/' || /^[A-Z]:\\?$/i.test(cwd))) {
      event = { ...event, payload: { ...event.payload, cwd: folder } };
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
    bus.sendEvent(event);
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
    if (event.agentType === 'opencode' && event.payload?.serverUrl) {
      // The connector counts only what arrives while it is connected; OpenCode knows the whole session.
      void backfillSessionCost(
        event.agentId,
        event.payload.serverUrl as string,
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
    bus.sendEvent(event);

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

  function storeEvent(event: AgentEvent): void {
    try {
      current?.database?.queueInsert(event, cwdOf(event), deriveEventCategory(event.type));
    } catch { /* a failing database must not stop event processing */ }
  }

  function storeSession(event: AgentEvent): void {
    const db = current?.database;
    if (!db) return;
    try {
      if (event.type === 'agent.spawn') {
        // An agent can report the start of one session several times.
        if (db.getOpenSession(event.agentId)) return;
        db.upsertSession({
          agentId: event.agentId,
          agentName: event.agentName,
          agentType: event.agentType,
          sessionStart: event.timestamp,
          cwd: cwdOf(event),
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
          totalCostUsd: Math.max(session.totalCostUsd, costs.ledger.totalForSession(event.agentId)),
          eventCount: session.eventCount + 1,
        });
      }
    } catch { /* a failing database must not stop event processing */ }
  }

  /**
   * The open folder that contains a working directory, or the directory itself.
   * Addresses contain the name of the project, so all agents of a repository must
   * get the same one wherever they work in it. The deepest folder wins.
   */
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

  /** Gives events of a Copilot subagent to its parent. Null for an event that does not concern the parent. */
  function remapSubagent(event: AgentEvent): AgentEvent | null {
    if (event.type === 'tool.call' && event.payload?.toolName === 'runSubagent') {
      lastRunSubagentParent = event.agentId;
    }
    if (event.payload?.isSubagent && event.payload?.subagentSessionId && lastRunSubagentParent) {
      subagentToParent.set(String(event.payload.subagentSessionId), lastRunSubagentParent);
      lastRunSubagentParent = null;
    }
    const parentId = subagentToParent.get(event.agentId);
    if (!parentId) return event;
    // The parent reports itself when it needs input.
    if (event.type === 'agent.waiting') return null;
    if (event.type === 'agent.terminate') subagentToParent.delete(event.agentId);
    return { ...event, agentId: parentId };
  }

  /** Once, when a second agent connects. */
  function askForRating(): void {
    if (ratingPromptShown || agents.getAllAgents().length < 2 || globalState.get<boolean>('ratingPromptShown')) return;
    ratingPromptShown = true;
    saveValue('ratingPromptShown', true);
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
    if (type === 'tool.call') {
      traces.startSpan('tool_call', toolName, agentId, agentId, { toolName, filePath: payload?.filePath, isSkill: payload?.isSkill });
    } else if (type === 'tool.result') {
      end('tool_call', toolName, { result: 'completed' });
    } else if (type === 'task.start') {
      traces.startSpan('task', taskName, agentId, agentId, { isSubagent: payload?.isSubagent });
    } else if (type === 'task.complete' || type === 'task.fail') {
      end('task', taskName, { status: type === 'task.complete' ? 'completed' : 'failed' });
    } else if (type === 'agent.spawn') {
      traces.startSpan('agent_session', event.agentName, agentId, agentId, { agentType: event.agentType, cwd: payload?.cwd });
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
    workers.findTerminalForAgent(agentId)?.show(true); // leaves the keyboard focus where it is
  }

  /**
   * Tells an agent about the active plans. Agents report a start also when they
   * resume or compact, so this is sent only when the plans have changed since the
   * last notice and the agent has read that one. It would bury peer messages otherwise.
   */
  function announcePlans(agentId: string): void {
    const active = plans.getAllPlans().filter((p) => p.status === 'active');
    const signature = active.map((p) => p.id).sort().join(',');
    if (planNotices.get(agentId) === signature || messages.hasUnreadFrom(agentId, 'event-horizon')) return;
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
    planNotices.set(agentId, signature);
  }

  function recordFileActivity(event: AgentEvent): void {
    const filePath = event.payload?.filePath as string | undefined;
    if (event.type !== 'tool.call' || !filePath) return;
    const toolName = event.payload?.toolName as string;
    fileActivity.record({
      filePath,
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
    });
    transcripts.set(agentId, watcher);
    void track(watcher.start().then(() => {
      // It opens its file watch after the first read, even when it was destroyed meanwhile.
      if (transcripts.get(agentId) !== watcher) watcher.destroy();
    }));
  }

  // ── Plan files ──

  function createPlanFileWatcher(): PlanFileWatcher {
    return new PlanFileWatcher({
      factory: deps.watchPlanFile,
      readFile: (p) => fs.promises.readFile(p, 'utf8'),
      getSelfWriteHash: (planId) => plans.getPlan(planId)?.lastSelfWriteHash ?? null,
      onContent: applyPlanFile,
      onMissing: (planId) => plans.markSourceMissing(planId, true),
    });
  }

  function createPlanWriteBack(): PlanWriteBack {
    return new PlanWriteBack({
      readFile: (p) => track(fs.promises.readFile(p, 'utf8')),
      writeFile: (p, s) => track(fs.promises.writeFile(p, s, 'utf8')),
      isLockedByOther: (p) => locks.query(p, '__eh_writeback__').allowed === false,
      setSelfWriteHash: (planId, hash) => plans.setSelfWriteHash(planId, hash),
      log: (msg) => console.warn(`[Event Horizon] ${msg}`),
    });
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

  function start(options: HostStartOptions = {}): Promise<void> {
    if (current) return current.started;
    const run: HostRun = {
      takeover: options.takeover ?? false,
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
      knowledgeInGlobalState: isKnowledgeInGlobalState(globalState),
      knowledgeTimer: null,
      plansTimer: null,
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
    convertSavedState();
    locks.setOwnershipRule(planEditAuthority.ownershipRuleFor(() => plans.getAllPlans()));
    onStop(run, () => locks.setOwnershipRule(null));
    for (const board of plans.getAllPlans()) {
      if (board.status !== 'archived') onPlanLoaded(board.id, board.sourceFile);
    }

    // No event needs the hook files to be up to date, so only stop() waits for them.
    track(refreshHooks(run)).catch((err: unknown) => console.warn('[Event Horizon] Could not update the hooks:', err));
    if (setting('persistence.enabled', true)) await openPersistence(run);
    if (setting('knowledge.autoDiscover', true)) startInstructionImport(run);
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

  /** Saves what restoreSavedState converted. */
  function convertSavedState(): void {
    if (legacyPlan(globalState)) {
      const saved = Promise.resolve(globalState.update('planBoards', plans.serialize()));
      track(saved.then(() => globalState.update('planBoard', undefined)))
        .catch((err: unknown) => console.warn('[Event Horizon] Could not convert the saved plan:', err));
    }
    if (globalState.get('agentProfiles')) saveValue('agentProfiles', profiles.serialize());
  }

  async function refreshHooks(run: HostRun): Promise<void> {
    await hooks.writeLockScripts();
    const installed = await Promise.all(hooks.agents.map((agent) => agent.isInstalled()));
    for (const [i, agent] of hooks.agents.entries()) {
      if (run.stopping) return;
      if (installed[i]) await agent.install();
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
          await hooks.agents.find((a) => a.type === agent.type)?.install();
        } catch (err) {
          void vscode.window.showWarningMessage(`Event Horizon: failed to configure ${agent.name} — ${String(err)}`);
        }
      }
      void vscode.window.showInformationMessage(`Event Horizon: configured ${picks.length} agent(s).`);
    });
  }

  async function openPersistence(run: HostRun): Promise<void> {
    const file = path.join(deps.storageDir, 'event-horizon.db');
    try {
      await fs.promises.mkdir(deps.storageDir, { recursive: true });
      const db = await EventHorizonDB.create(await readIfPresent(file));
      const databaseFile = new DatabaseFile(file, db);
      run.database = db;
      run.databaseFile = databaseFile;
      costs.ledger.attach(db);
      postCostTotals();

      const retentionDays = setting('persistence.retentionDays', 30);
      const pruned = db.pruneEvents(retentionDays * DAY_MS);
      if (pruned > 0) console.log(`[Event Horizon] Pruned ${pruned} events older than ${retentionDays} days`);
      every(run, SAVE_INTERVAL_MS, () => databaseFile.save());

      await openTelemetry(run);
      openKnowledge(run, db);
      server.setEventSearch(new EventSearchEngine(db));
      await openProjectGraph(run);
      console.log(`[Event Horizon] Persistence initialized at ${file} (${db.getEventCount()} stored events)`);
    } catch (err) {
      console.error('[Event Horizon] Failed to initialize persistence:', err);
      if (!run.knowledgeStore) useSavedKnowledge(run);
    }
  }

  /**
   * Telemetry has its own file, because sql.js writes a whole database on every
   * save. A failure here affects nothing else.
   */
  async function openTelemetry(run: HostRun): Promise<void> {
    const file = path.join(deps.storageDir, 'telemetry.sqlite');
    try {
      const store = await TelemetryStore.create(await readIfPresent(file));
      const telemetryFile = new DatabaseFile(file, store);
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
    // attachStore reads every row again. Without this, entries that were deleted
    // after the last save would come back.
    if (run.takeover || knowledgeIsComplete) {
      const held = knowledge.serialize();
      const ids = new Set(held.workspace.map((e) => KnowledgeStore.rowId('workspace', e.key)));
      for (const [planId, entries] of held.plans) {
        for (const e of entries) ids.add(KnowledgeStore.rowId('plan', e.key, planId));
      }
      for (const { entry, planId } of store.load({ includeExpired: true })) {
        if (!ids.has(KnowledgeStore.rowId(entry.scope, entry.key, planId))) store.delete(entry.scope, entry.key, planId);
      }
    }
    const imported = migrateLegacyKnowledgeOnce(store, globalState);
    if (imported) console.log(`[Event Horizon] Migrated ${imported} shared knowledge entries to SQLite`);
    run.knowledgeInGlobalState = false;
    run.knowledgeStore = store;
    knowledge.attachStore(store);
    knowledgeIsComplete = true;
  }

  /** Without a database, globalState holds the knowledge. Entries written since the start win. */
  function useSavedKnowledge(run: HostRun): void {
    const saved = globalState.get<KnowledgeEntry[]>(LEGACY_KNOWLEDGE_KEY);
    // Otherwise restoreSavedState has restored them.
    const isNew = !run.knowledgeInGlobalState;
    run.knowledgeInGlobalState = true;
    if (saved && isNew && !run.takeover && !knowledgeIsComplete) {
      knowledge.restoreWorkspace([...saved, ...knowledge.serializeWorkspace()]);
    }
  }

  /**
   * Opens the graph of the first folder if there is one. Only the skill
   * `eh:optimize-context` creates a graph, through the tool `eh_build_graph`.
   */
  async function openProjectGraph(run: HostRun): Promise<void> {
    await attachGraph(run);
    const store = () => graph.getActiveStore();
    const workspaceFolder = primaryFolder() ?? process.cwd();
    const bridge = new EventBridge(store, { workspaceFolder });
    knowledge.setEventBridge(bridge);
    server.setGraphBridge(bridge);
    server.setProjectGraph(
      graph,
      new ProjectGraphScanner(
        store,
        { treeSitter: treeSitterExtractor, markdown: extractMarkdown },
        { workspaceFolder, maxFiles: 5000, includeMarkdown: true },
      ),
      new GraphQueryEngine(store),
    );
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => { void attachGraph(run); });
    onStop(run, () => folders.dispose());
  }

  /** One after another, because opening and closing a graph take several steps. */
  function attachGraph(run: HostRun): Promise<void> {
    graphWork = graphWork.then(async () => {
      if (run.stopping) return;
      const folder = primaryFolder();
      try {
        await (folder ? graph.attachIfExists(folder) : graph.closeActive());
      } catch (err) {
        console.error('[Event Horizon] Failed to attach project graph DB:', err);
      }
    });
    return graphWork;
  }

  /** Imports instruction files such as CLAUDE.md as knowledge and follows their changes. */
  function startInstructionImport(run: HostRun): void {
    const importAll = (): void => {
      void scanInstructionFiles(vscode.workspace.workspaceFolders ?? []).then((files) => {
        if (!run.stopping) writeEntriesToStore(knowledge, files);
      }).catch((err: unknown) => console.warn('[Event Horizon] Could not import the instruction files:', err));
    };

    const update = async (uri: vscode.Uri, deleted: boolean): Promise<void> => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const index = folders.findIndex((f) => uri.fsPath.startsWith(f.uri.fsPath));
      if (index === -1) return;
      const root = folders[index].uri.fsPath;
      const file = deleted ? null : await scanFileUri(uri, index, root);
      if (run.stopping) return;
      if (file) {
        writeEntriesToStore(knowledge, [file]);
        return;
      }
      // Deleted, or empty now.
      const folder = root.replace(/\\/g, '/').replace(/\/+$/, '');
      const label = uri.fsPath.replace(/\\/g, '/');
      deleteScannedEntry(knowledge, label.startsWith(`${folder}/`) ? label.slice(folder.length + 1) : label);
    };
    let timer: NodeJS.Timeout | undefined;
    const schedule = (deleted: boolean) => (uri: vscode.Uri): void => {
      clearTimeout(timer);
      timer = setTimeout(() => void update(uri, deleted), 500);
    };

    const watcher = vscode.workspace.createFileSystemWatcher(INCLUDE_GLOB, false, false, false);
    watcher.onDidCreate(schedule(false));
    watcher.onDidChange(schedule(false));
    watcher.onDidDelete(schedule(true));
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(importAll);
    onStop(run, () => {
      watcher.dispose();
      folders.dispose();
      clearTimeout(timer);
    });
    importAll();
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
    if (run.knowledgeTimer) clearTimeout(run.knowledgeTimer);
    if (run.plansTimer) {
      clearTimeout(run.plansTimer);
      savePlans();
    }

    // The editor may end the process without waiting for a promise, so there is
    // no await before the last save unless something still runs.
    if (run.isOpening) await run.opening.catch(() => { /* reported by start */ });
    const saves = [run.databaseFile?.close(), run.telemetryFile?.close()].filter((save) => !!save);
    if (saves.length > 0) await Promise.all(saves);
    closeDatabases(run);

    knowledge.setEventBridge(undefined);
    server.setGraphBridge(undefined);
    attempt('save the project graph', () => graph.flush());
    graphWork = graphWork.then(() => graph.closeActive());
    await graphWork;

    // A finished write can lead to the next one.
    while (pending.size > 0) await Promise.all(pending);
  }

  /** Nothing may use a database after this: each store that holds one lets go of it, so the next start can attach another. */
  function closeDatabases(run: HostRun): void {
    const { database, telemetry } = run;
    if (database) {
      attempt('save the database', () => {
        database.flushSync();
        run.databaseFile?.saveSync();
      });
      server.setEventSearch(undefined);
      costs.ledger.detach();
      run.knowledgeStore?.close();
      attempt('close the database', () => database.close());
    }
    if (telemetry) {
      attempt('save the telemetry', () => {
        telemetry.flush();
        run.telemetryFile?.saveSync();
      });
      attempt('close the telemetry', () => telemetry.close());
    }
    run.database = null;
    run.telemetry = null;
  }

  return {
    start,
    stop,
    onAgentEvent,
    onOtlpMetrics,
    onOtlpLogs,
    onStatusLine,
    onPlanLoaded,
    onPlanClosed,
    purgeStaleAgents: () => (current ? lifecycle.purgeStale({ includeStale: true }) : []),
    periodicUpdates,
    get database() { return current?.database ?? null; },
    get telemetry() { return current?.telemetry ?? null; },
  };
}
