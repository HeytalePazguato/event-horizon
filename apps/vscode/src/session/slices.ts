/**
 * Connects every shared manager to the state hub. Managers are imported as
 * types only, because some of their modules import `vscode`.
 */
import type { AgentStateManager, MetricsEngine } from '@event-horizon/core';
import type { AgentProfiler } from '../agentProfiler';
import type { BudgetManager } from '../budgetManager';
import type { CostTracker } from '../costTracker';
import type { HeartbeatManager } from '../heartbeatManager';
import type { HostMemory } from '../hostMemory';
import type { LockManager } from '../lockManager';
import type { McpClientsState } from '../mcpClients';
import type { FileActivityTracker } from '../mcpServer';
import type { MessageQueue } from '../messageQueue';
import type { ModelTierManager } from '../modelTierManager';
import type { PlanBoard, PlanBoardManager } from '../planBoard';
import type { RoleManager } from '../roleManager';
import type { SessionStore } from '../sessionStore';
import type { SharedKnowledgeStore } from '../sharedKnowledge';
import type { SpawnRegistry } from '../spawnRegistry';
import type { TokenAnalyzer } from '../tokenAnalyzer';
import type { TraceStore } from '../traceStore';
import type { VerifyState } from '../verifyApprovals';
import type { WorktreeManager } from '../worktreeManager';
import type { StateHub, StateSlice } from './stateHub';

/** Shared state without a manager of its own. T must be JSON-safe. */
export class StateHolder<T> {
  // Private at run time as well, so logging a holder does not show the signing token.
  readonly #initial: string;
  #value: string;
  private listeners: Array<() => void> = [];

  constructor(initial: T) {
    this.#initial = JSON.stringify(initial);
    this.#value = this.#initial;
  }

  /** A copy; only `set` changes the state. */
  get(): T {
    return JSON.parse(this.#value) as T;
  }

  set(value: T): void {
    const next = JSON.stringify(value);
    if (next === this.#value) return;
    this.#value = next;
    for (const fn of this.listeners) fn();
  }

  serialize(): T {
    return this.get();
  }

  /** Replace the value, or return to the initial one without data. Does not fire onChange. */
  restore(data: T | null | undefined): void {
    this.#value = data === null || data === undefined ? this.#initial : JSON.stringify(data);
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }
}

export interface MedalState {
  unlockedAchievements: string[];
  achievementTiers: Record<string, number>;
  achievementCounts: Record<string, number>;
}

/** Field names are the slice IDs, in the saved state file as well. */
export interface SharedManagers {
  agents: AgentStateManager;
  metrics: MetricsEngine;
  plans: PlanBoardManager;
  messages: MessageQueue;
  locks: LockManager;
  roles: RoleManager;
  profiles: AgentProfiler;
  knowledge: SharedKnowledgeStore;
  sessions: SessionStore;
  heartbeats: HeartbeatManager;
  worktrees: WorktreeManager;
  budgets: BudgetManager;
  modelTiers: ModelTierManager;
  traces: TraceStore;
  tokens: TokenAnalyzer;
  costs: CostTracker;
  workers: SpawnRegistry;
  fileActivity: FileActivityTracker;
  hostMemory: HostMemory;
  medals: StateHolder<MedalState>;
  /** Which verify commands of plans may run. */
  verifyApprovals: StateHolder<VerifyState>;
  /** Programs that may use the MCP tools. Contains no key, only its hash. */
  mcpClients: StateHolder<McpClientsState>;
  /** Null until a tab has counted something. */
  singularity: StateHolder<Record<string, unknown> | null>;
  /**
   * Signs the agents' access tokens; null until the first host creates it. It is
   * saved with the other slices, because agents keep their tokens when the editor
   * restarts. Never log it, a snapshot, or a change of this slice.
   */
  signingToken: StateHolder<string | null>;
}

type SliceBody = Omit<StateSlice, 'id'>;

interface Synchronized<D> {
  serialize(): D;
  restore(data: D): void;
  drainPatch?(): unknown;
  applyPatch?(patch: unknown): void;
}

/** Sends patches when the manager can make them, and otherwise all of its state. */
function standard<D>(manager: Synchronized<D>): SliceBody {
  const body: SliceBody = {
    snapshot: () => manager.serialize(),
    restore: (data) => manager.restore(data as D),
  };
  if (!manager.drainPatch || !manager.applyPatch) return body;
  return {
    ...body,
    drainPatch: () => manager.drainPatch!(),
    applyPatch: (patch) => manager.applyPatch!(patch),
  };
}

interface PlansState {
  boards: PlanBoard[];
  activePlanId: string | null;
}

function plans(manager: PlanBoardManager): SliceBody {
  return {
    ...standard(manager),
    snapshot: (): PlansState => ({ boards: manager.serialize(), activePlanId: manager.getActivePlanId() }),
    restore: (data) => {
      const state = data as Partial<PlansState> | null;
      manager.restore(state?.boards, state?.activePlanId);
    },
  };
}

/** The mapped type makes a manager without a slice a compile error. */
const SLICES: { [K in keyof SharedManagers]: (manager: SharedManagers[K]) => SliceBody } = {
  agents: standard,
  metrics: standard,
  plans,
  messages: standard,
  locks: standard,
  roles: standard,
  profiles: standard,
  knowledge: standard,
  sessions: standard,
  heartbeats: standard,
  worktrees: standard,
  budgets: standard,
  modelTiers: standard,
  traces: standard,
  tokens: standard,
  costs: standard,
  workers: standard,
  fileActivity: standard,
  hostMemory: standard,
  medals: standard,
  verifyApprovals: standard,
  mcpClients: standard,
  singularity: standard,
  signingToken: standard,
};

/**
 * Call once per hub, before other code adds change listeners: one that throws
 * would keep later ones, and so the hub, from hearing about the change.
 */
export function registerSharedSlices(hub: StateHub, managers: SharedManagers): void {
  const ids = new Set([...Object.keys(SLICES), ...Object.keys(managers)]) as Set<keyof SharedManagers>;
  for (const id of ids) {
    if (!Object.hasOwn(SLICES, id)) throw new Error(`Shared manager without a state slice: ${id}`);
    if (!managers[id]) throw new Error(`Missing shared manager: ${id}`);
  }
  for (const id of ids) register(hub, id, managers[id]);
}

function register<K extends keyof SharedManagers>(hub: StateHub, id: K, manager: SharedManagers[K]): void {
  hub.register({ id, ...SLICES[id](manager) });
  manager.onChange(() => hub.markDirty(id));
}
