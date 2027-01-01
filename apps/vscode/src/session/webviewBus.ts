/**
 * Gives the Event Horizon tab of every window the same content. Shared data is
 * published, and actions on it run, in one window only: the host, or a window
 * without a link to others. What a window has for itself never leaves it.
 */
import type { AgentEvent } from '@event-horizon/core';
import type { HostLink } from './hostLink';
import type { WebviewPayload } from './protocol';
import type { ReplicaLink } from './replicaLink';
import type { MedalState } from './slices';

/** `host`: shared data and actions on it. `window`: only between a tab and its own window. */
export const MESSAGE_SCOPE = {
  // ── To the tab ──
  'agent-cost': 'host',
  'agent-paused': 'host',
  'budget-exceeded': 'host',
  'compaction-event': 'host',
  'connected-agents': 'host',
  'cost-insights-update': 'host',
  'cost-totals': 'host',
  'event': 'host',
  'event-history': 'host',
  'events-batch': 'host',
  'focus-agent': 'window',
  'graph-browse-result': 'host',
  'graph-build-progress': 'host',
  'graph-data-changed': 'host',
  'graph-node-details': 'host',
  'graph-stats-update': 'host',
  'heartbeat-update': 'host',
  'init-medals': 'host',
  'init-settings': 'window',
  'init-singularity': 'host',
  'init-state': 'host',
  'knowledge-assign-result': 'host',
  'knowledge-projects': 'host',
  'knowledge-update': 'host',
  'marketplace-search-error': 'window',
  'marketplace-search-results': 'window',
  'mcp-clients-update': 'host',
  'mcp-servers-update': 'host',
  'open-plan-task': 'window',
  'orchestrator-update': 'host',
  'plan-completed': 'host',
  'plan-update': 'host',
  'plans-update': 'host',
  'recommendation-action-result': 'window',
  'roles-update': 'host',
  'search-results': 'host',
  'skills-update': 'window',
  'task-execution-events': 'host',
  'tell-all-result': 'window',
  'toggle-view': 'window',
  'traces-update': 'host',
  'verify-approvals-update': 'host',
  'wormhole-update': 'host',

  // ── From the tab ──
  'assign-role': 'host',
  'create-role': 'host',
  'create-skill': 'window',
  'delete-role': 'host',
  'duplicate-skill': 'window',
  'edit-role': 'host',
  'graph-browse-request': 'host',
  'graph-node-details-request': 'host',
  'graph-reveal-in-editor': 'window',
  'install-skill-from-url': 'window',
  'knowledge-add': 'host',
  'knowledge-assign': 'host',
  'knowledge-delete': 'host',
  'knowledge-edit': 'host',
  'marketplace-search': 'window',
  'mcp-client-remove': 'host',
  'mcp-clients-ask': 'host',
  // The key is shown by the editor and never reaches the tab.
  'mcp-key-create': 'window',
  'move-skill': 'window',
  'open-marketplace-url': 'window',
  'open-skill-file': 'window',
  'open-universe': 'window',
  'persist-medals': 'host',
  'persist-settings': 'window',
  'persist-singularity': 'host',
  'ready': 'host',
  'recommendation-action': 'window',
  // Changes the settings of this editor and files of this workspace.
  'remove-agent': 'window',
  'request-plan': 'host',
  'request-roles': 'host',
  'request-task-execution': 'host',
  'search-events': 'host',
  'setup-agent': 'window',
  'spawn-agent': 'window',
  'tell-all-prompt': 'window',
  'verify-approval-remove': 'host',

  // ── From a window on behalf of its tab ──
  'agents-configured': 'host',
  'spawn-worker': 'host',
  'tab-closed': 'host',
} as const satisfies Record<string, 'host' | 'window'>;

export type MessageType = keyof typeof MESSAGE_SCOPE;
type SharedType = { [K in MessageType]: (typeof MESSAGE_SCOPE)[K] extends 'host' ? K : never }[MessageType];

export interface TabMessage<T extends MessageType = MessageType> extends WebviewPayload {
  type: T;
}
export type SharedMessage = TabMessage<SharedType>;

/** An open tab. */
export interface OpenTab {
  windowId: string;
  /** The plan chosen in it. */
  planId?: string;
}

/** Connects the bus to the other windows. */
export type WebviewTransport =
  | { role: 'host'; link: Pick<HostLink, 'sendTo' | 'onMessage' | 'onWindowChange'> }
  | { role: 'replica'; link: Pick<ReplicaLink, 'send' | 'onMessage'> };

export interface WebviewBusOptions {
  windowId: string;
  /** Shows a message in the tab of this window, if it is open. */
  show(message: WebviewPayload): void;
}

const BATCH_MS = 80;
const MAX_UNSENT = 50;

/** Undefined for an unknown type, inherited member names included. */
function scopeOf(type: unknown): 'host' | 'window' | undefined {
  return typeof type === 'string' && Object.hasOwn(MESSAGE_SCOPE, type) ? MESSAGE_SCOPE[type as MessageType] : undefined;
}

export class WebviewBus {
  readonly windowId: string;
  /** Tabs that have asked for their first content. A replica knows only its own. */
  private readonly tabs = new Map<string, OpenTab>();
  private transport: WebviewTransport | null = null;
  private subscriptions: Array<() => void> = [];
  private hostActions: (message: WebviewPayload, tab: OpenTab) => void = () => {};
  private windowActions: (message: WebviewPayload) => void = () => {};
  private events: AgentEvent[] = [];
  private eventTimer: ReturnType<typeof setTimeout> | null = null;
  /** Actions of this window's tab that found no host. */
  private unsent: WebviewPayload[] = [];

  constructor(private readonly options: WebviewBusOptions) {
    this.windowId = options.windowId;
  }

  /** Any tab in any window is open. Always false in a replica, which publishes nothing. */
  get isOpen(): boolean {
    return !this.isReplica && this.tabs.size > 0;
  }

  /**
   * Runs actions on shared data, in the host only. The first is `ready`, which
   * asks for all content of a tab. With `refresh` the tab already shows content,
   * which may be out of date. The fields come from other windows: check them.
   */
  onHostAction(handler: (message: WebviewPayload, tab: OpenTab) => void): void {
    this.hostActions = handler;
  }

  /** Runs actions that concern only this window. */
  onWindowAction(handler: (message: WebviewPayload) => void): void {
    this.windowActions = handler;
  }

  /** Shows a message in this window's tab. */
  show(message: TabMessage): void {
    this.options.show(message);
  }

  /** To all open tabs. Does nothing in a replica, whose tab is served by the host. */
  publish(message: SharedMessage): void {
    this.publishEach(() => message);
  }

  /** Like publish, for content that depends on the tab. Null leaves a tab out. */
  publishEach(build: (tab: OpenTab) => SharedMessage | null): void {
    if (this.isReplica) return;
    for (const tab of [...this.tabs.values()]) {
      const message = build(tab);
      if (message) this.replyTo(tab.windowId, message);
    }
  }

  /** To the tab of one window. */
  replyTo(windowId: string, message: SharedMessage): void {
    if (windowId === this.windowId) this.options.show(message);
    else if (this.transport?.role === 'host') this.transport.link.sendTo(windowId, { type: 'webview', message });
  }

  /** Publishes agent events. They come in bursts, so the tabs get them in batches. */
  sendEvent(event: AgentEvent): void {
    if (!this.isOpen) return;
    this.events.push(event);
    this.eventTimer ??= setTimeout(() => this.flushEvents(), BATCH_MS);
  }

  flushEvents(): void {
    if (this.eventTimer !== null) clearTimeout(this.eventTimer);
    this.eventTimer = null;
    if (this.events.length > 0) this.publish({ type: 'events-batch', events: this.events.splice(0) });
  }

  /** Takes a message from the tab of a window and runs it where it belongs. */
  handleAction(windowId: string, message: WebviewPayload): void {
    const own = windowId === this.windowId;
    const scope = scopeOf(message?.type);
    if (!scope || (!own && (scope !== 'host' || this.transport?.role !== 'host'))) {
      console.warn('[Event Horizon] Ignored an unexpected message of a tab:', String(message?.type).slice(0, 50));
      return;
    }
    if (scope === 'window') {
      this.windowActions(message);
    } else if (this.transport?.role === 'replica') {
      const tab = this.tabFor(windowId, message);
      if (message.type === 'ready') this.tabs.set(windowId, tab);
      this.forward(this.transport.link, message);
    } else {
      this.runInHost(windowId, message);
    }
  }

  /**
   * Call it when this window has become host or replica, once the shared state
   * is in the managers. The host must call it before it gives up control for the
   * first time after opening its link, or it misses requests of the replicas.
   * Between two hosts keep the old transport: actions wait for the next one.
   * With null this window serves its own tab. An open tab gets all content again.
   */
  setTransport(transport: WebviewTransport | null): void {
    this.flushEvents();
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    const own = this.tabs.get(this.windowId);
    this.tabs.clear();
    this.transport = transport;
    if (transport?.role === 'host') {
      this.subscriptions.push(
        transport.link.onMessage((windowId, message) => {
          if (message.type === 'action') this.handleAction(windowId, message.message);
        }),
        transport.link.onWindowChange((windowId, window) => { if (!window) this.tabs.delete(windowId); }),
      );
    } else if (transport) {
      this.subscriptions.push(transport.link.onMessage((message) => {
        if (message.type !== 'webview' || scopeOf(message.message.type) !== 'host') return;
        if (this.tabs.has(this.windowId)) this.options.show(message.message);
      }));
    }
    if (own) this.handleAction(this.windowId, { type: 'ready', refresh: true, ...(own.planId && { planId: own.planId }) });
    for (const message of this.unsent.splice(0)) this.handleAction(this.windowId, message);
  }

  /** Gives all open tabs their content again, after the state was replaced. */
  refreshTabs(): void {
    if (this.isReplica) return;
    for (const { windowId, planId } of [...this.tabs.values()]) {
      this.runInHost(windowId, { type: 'ready', refresh: true, ...(planId && { planId }) });
    }
  }

  private get isReplica(): boolean {
    return this.transport?.role === 'replica';
  }

  private runInHost(windowId: string, message: WebviewPayload): void {
    const opens = message.type === 'ready';
    if (opens) {
      // The first content contains the waiting events, so this tab must not get them as well.
      this.flushEvents();
      this.tabs.delete(windowId);
    }
    const tab = this.tabFor(windowId, message);
    try {
      if (message.type !== 'tab-closed') this.hostActions(message, tab);
    } catch (err) {
      console.warn(`[Event Horizon] The action ${message.type} failed:`, err);
    }
    // Only now: what the handler publishes before is part of the first content.
    if (opens) this.tabs.set(windowId, tab);
  }

  /** The state of a tab after one of its messages. */
  private tabFor(windowId: string, { type, planId }: WebviewPayload): OpenTab {
    if (type === 'tab-closed') this.tabs.delete(windowId);
    // A tab that opens or loads again has nothing chosen.
    const tab = (type !== 'ready' && this.tabs.get(windowId)) || { windowId };
    if ((type === 'ready' || type === 'request-plan') && typeof planId === 'string') tab.planId = planId;
    return tab;
  }

  private forward(link: Pick<ReplicaLink, 'send'>, message: WebviewPayload): void {
    if (link.send({ type: 'action', message })) return;
    // The next host learns from `ready` which tab is open and which plan it shows.
    if (message.type === 'ready' || message.type === 'tab-closed' || message.type === 'request-plan') return;
    this.unsent.push(message);
    if (this.unsent.length > MAX_UNSENT) this.unsent.shift();
  }
}

// ── Achievements and statistics ─────────────────────────────────────────────

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);

function numbers(v: unknown): Record<string, number> {
  const entries = isObject(v) ? Object.entries(v) : [];
  return Object.fromEntries(entries.filter((e): e is [string, number] => Number.isFinite(e[1])));
}

function highest(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const result = { ...a };
  for (const [key, value] of Object.entries(b)) result[key] = Math.max(result[key] ?? value, value);
  return result;
}

/** The medals in saved data or in a message of a tab. */
export function readMedals(data: unknown): MedalState {
  const { unlockedAchievements, achievementTiers, achievementCounts } = isObject(data) ? data : {} as Fields;
  const ids = Array.isArray(unlockedAchievements) ? unlockedAchievements.filter((id): id is string => typeof id === 'string') : [];
  return {
    unlockedAchievements: [...new Set(ids)],
    achievementTiers: numbers(achievementTiers),
    achievementCounts: numbers(achievementCounts),
  };
}

/** All unlocked medals with the highest tiers and counts. */
export function combineMedals(a: MedalState, b: MedalState): MedalState {
  return {
    unlockedAchievements: [...new Set([...a.unlockedAchievements, ...b.unlockedAchievements])],
    achievementTiers: highest(a.achievementTiers, b.achievementTiers),
    achievementCounts: highest(a.achievementCounts, b.achievementCounts),
  };
}

/** Totals over the current agents, which can also go down. */
const CURRENT_TOTALS = ['totalTokens', 'totalCostUsd'];

/** The highest counters and the earliest start, because every tab counts for itself. */
export function combineSingularity(held: Fields | null, sent: unknown): Fields | null {
  const before = numbers(held);
  const added = numbers(sent);
  if (Object.keys(added).length === 0) return held;
  const result = highest(before, added);
  for (const key of CURRENT_TOTALS) if (key in added) result[key] = added[key];
  const starts = [before.firstEventAt, added.firstEventAt].filter((time) => time > 0);
  if (starts.length > 0) result.firstEventAt = Math.min(...starts);
  return result;
}
