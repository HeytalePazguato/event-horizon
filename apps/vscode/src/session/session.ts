/**
 * The shared session in this window: one state, one server and one set of host
 * services for all windows. Connects the parts in this folder with the managers,
 * the event server and the host services.
 */
import { randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import type { AgentEvent } from '@event-horizon/core';
import { drainOutbox, outboxDir } from '../hookOutbox';
import type { HostServices } from '../hostServices';
import { setPortBusy } from '../port';
import { SessionCoordinator, type HostPort, type HostStart, type SessionConnection } from './coordinator';
import { EventJournal } from './eventJournal';
import { HostLink } from './hostLink';
import { isMerged, mergeLegacySource, mergeStateFirst, type LegacySource, type MergeTarget } from './legacyMerge';
import type { WindowInfo } from './protocol';
import { ReplicaLink } from './replicaLink';
import { registerSharedSlices, type SharedManagers } from './slices';
import { StateHub } from './stateHub';
import { openGeneration, SessionStateStore, type Generation } from './stateStore';
import type { WebviewBus } from './webviewBus';
import { loadOrCreateWindowKey } from './windowKey';
import { WindowRegistry } from './windowRegistry';
import { RETURN_MS, SessionWorkers } from './workers';

const IMPORT_LEGACY = 'importLegacy';
const AGENT_EVENT = 'agent-event';
/** How long agents wait for stored reports to be processed before newer ones. */
const DRAIN_TAKEOVER_MS = 200;
const DRAIN_FIRST_START_MS = 1000;
/** How long the first host waits for the token that agents of another editor already use. */
const TOKEN_MS = 300;
const DRAIN_INTERVAL_MS = 5000;
const WATCH_DELAY_MS = 50;
/** What the services still do after they have saved everything must not hold the port. */
const TIDY_UP_MS = 300;
/** How long an answer waits for a window that has just joined to ask for the events. */
const JOURNAL_MS = 250;
const MAX_UNSENT_EVENTS = 1000;

/** The functions of eventServer.ts, which imports `vscode`. */
export type SessionServer = Pick<
  typeof import('../eventServer'),
  | 'startEventServer' | 'stopEventServer' | 'setServing' | 'setHostLink' | 'setCommitBarrier'
  | 'setAuthToken' | 'markReportsSeen' | 'deliverStoredReport'
>;

export interface SharedSessionOptions {
  window: WindowInfo;
  /** Folder that all windows share. */
  commonDir: string;
  port: number;
  managers: SharedManagers;
  bus: WebviewBus;
  server: SessionServer;
  /** Called once, when the state follows every change of the managers. */
  createServices(parts: { journal: EventJournal; isHost(): boolean; windows: WindowRegistry }): HostServices;
  /** The data that this editor kept for itself before the shared session. */
  legacySource(): LegacySource;
  /** Applies this window's settings to the shared state. */
  applySettings(): void;
  blockedRetryMs?: number;
  /** How long a window may be away before its workers count as ended and its folders as closed. */
  windowReturnMs?: number;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class SharedSession {
  readonly hub = new StateHub();
  readonly registry: WindowRegistry;
  readonly coordinator: SessionCoordinator;
  readonly services: HostServices;
  private window: WindowInfo;
  private readonly journal = new EventJournal();
  private readonly store: SessionStateStore;
  private readonly workers: SessionWorkers;
  private readonly requests = new Map<string, (params: unknown, windowId: string) => unknown>();
  private readonly windowRequests = new Map<string, (params: unknown) => unknown>();
  private generation: Generation | null = null;
  private generationError: unknown;
  private accepting = false;
  /** Old data of editors that waits for the databases, by storage folder. */
  private readonly offers = new Map<string, LegacySource>();
  /** The state of a first start can still take old data at once. */
  private preparing = false;
  /** The databases are open, or cannot be opened. */
  private mayMerge = false;
  private merging = false;
  private readonly endings: Array<() => void> = [];
  /** Events of this window that found no host. */
  private unsent: AgentEvent[] = [];

  constructor(private readonly options: SharedSessionOptions) {
    const { managers, bus, commonDir, window, windowReturnMs: returnMs = RETURN_MS } = options;
    this.registry = new WindowRegistry(returnMs);
    this.window = window;
    this.registry.set(window);
    const isHost = (): boolean => this.coordinator.holdsPort;

    registerSharedSlices(this.hub, managers);
    this.journal.register(this.hub);
    this.hub.onFlush(() => { if (isHost()) this.store.scheduleSave(() => this.hub.snapshot()); });
    // Replicas need the token as well: they can write hook files.
    this.hub.onReceive(() => this.useToken());
    this.services = options.createServices({ journal: this.journal, isHost, windows: this.registry });
    this.workers = new SessionWorkers({
      windowId: window.windowId,
      workers: managers.workers,
      windows: this.registry,
      requests: this,
      returnMs,
    });

    this.store = new SessionStateStore(async () => {
      this.generation = null;
      try {
        this.generation = await openGeneration(commonDir, isHost);
      } catch (err) {
        this.generationError = err;
        throw err;
      }
      return this.generation.dir;
    }, isHost);

    this.coordinator = new SessionCoordinator({
      windowId: window.windowId,
      hub: this.hub,
      store: this.store,
      bind: () => this.bind(),
      connect: () => this.connect(),
      startHost: (start) => this.startHost(start),
      stopHost: () => this.stopHost(),
      ...(options.blockedRetryMs !== undefined && { blockedRetryMs: options.blockedRetryMs }),
    });
    this.coordinator.onRoleChange((role) => {
      if (role === 'host') {
        for (const event of this.unsent.splice(0)) this.services.onAgentEvent(event);
      } else if (role === 'blocked') {
        // This window is alone, so it serves its own tab.
        bus.setTransport(null);
        this.setWindows([this.window]);
        void this.workers.lead();
      }
    });
  }

  start(): void {
    this.coordinator.start();
  }

  /** Resolves when the port is free and nothing of this window is written any more. */
  async stop(): Promise<void> {
    await this.coordinator.stop();
    this.workers.endLead();
    this.registry.close();
    await this.services.stop();
  }

  setFolders(folders: string[]): void {
    this.window = { ...this.window, folders };
    this.registry.set(this.window);
    this.coordinator.hostLink?.updateWindow(this.window);
    this.coordinator.replicaLink?.updateWindow(this.window);
  }

  /** Work that only the host can do. Any window can ask for it with `request`. */
  handle(method: string, run: (params: unknown, windowId: string) => unknown): void {
    this.requests.set(method, run);
  }

  /** Work that only one window can do, such as opening a terminal. The host asks for it with `requestWindow`. */
  handleInWindow(method: string, run: (params: unknown) => unknown): void {
    this.windowRequests.set(method, run);
  }

  /** Asks one window, which can be this one. Only for the host, and for a window that is alone. */
  async requestWindow(windowId: string, method: string, params?: unknown): Promise<unknown> {
    if (windowId === this.window.windowId) return this.windowRequests.get(method)!(params);
    const link = this.coordinator.hostLink;
    if (!link) throw new Error('This window is not the host of the shared session');
    return link.request(windowId, method, params);
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.coordinator.role === 'host') return this.requests.get(method)!(params, this.window.windowId);
    const link = this.coordinator.replicaLink;
    if (!link) throw new Error('This window is not connected to the shared session');
    return link.request(method, params);
  }

  /** Takes an event that this window has noticed itself. */
  reportEvent(event: AgentEvent): void {
    // The host could not tell which window an event without a folder came from.
    const [folder] = this.window.folders;
    if (folder && !event.payload?.cwd) event = { ...event, payload: { ...event.payload, cwd: folder } };
    if (this.coordinator.role === 'host') {
      this.services.onAgentEvent(event);
    } else if (!this.coordinator.replicaLink?.send({ type: 'event', name: AGENT_EVENT, data: event })) {
      this.unsent.push(event);
      if (this.unsent.length > MAX_UNSENT_EVENTS) this.unsent.shift();
    }
  }

  // ── Host ──

  private async bind(): Promise<HostPort | null> {
    const { server, commonDir, managers, port } = this.options;
    const key = await loadOrCreateWindowKey(commonDir);
    // Before the link's own listener, so that the events leave before the state that confirms them.
    const stopSending = this.hub.onFlush(() => this.journal.send());
    const link = new HostLink({ hub: this.hub, key, window: this.window });
    this.journal.serve(link);
    link.handle(IMPORT_LEGACY, (source) => this.offer(source as LegacySource));
    for (const [method, run] of this.requests) link.handle(method, run);
    link.onMessage((_windowId, message) => {
      if (message.type === 'event' && message.name === AGENT_EVENT) this.services.onAgentEvent(message.data as AgentEvent);
    });
    link.onWindowChange(() => this.setWindows(link.windows()));

    server.setServing(false);
    server.setHostLink(link);
    server.setCommitBarrier(() => this.confirm(link));
    try {
      await server.startEventServer({
        onEvent: (event) => {
          managers.hostMemory.noteReport(event.id);
          this.services.onAgentEvent(event);
        },
        onOtlpMetrics: this.services.onOtlpMetrics,
        onOtlpLogs: this.services.onOtlpLogs,
        onStatusLine: this.services.onStatusLine,
      }, port);
    } catch (err) {
      stopSending();
      link.close();
      server.setHostLink(null);
      server.setCommitBarrier(null);
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') return null;
      throw err;
    }
    return {
      link,
      release: () => {
        stopSending();
        return server.stopEventServer();
      },
    };
  }

  /** Resolves when all other windows have the state and the events, or after a limit far below that of the hooks. */
  private async confirm(link: HostLink): Promise<void> {
    if (link.windows().length === 1) return;
    await this.journal.sentToAll(JOURNAL_MS);
    await link.commitShared();
  }

  /**
   * Agents are served as soon as the state is complete. Opening the databases
   * takes seconds, so it goes on meanwhile, and the journal keeps the events for them.
   */
  private async startHost({ link, takeover, signal }: HostStart): Promise<void> {
    const { bus, server, managers } = this.options;
    // First, without any await before: see WebviewBus.setTransport.
    bus.setTransport({ role: 'host', link });
    this.setWindows(link.windows());
    const { generation } = this;
    if (!generation) throw new Error(`The shared data could not be opened. ${messageOf(this.generationError)}`);

    this.journal.lead(link, randomUUID());
    this.options.applySettings();
    this.preparing = !takeover;
    this.offer(this.options.legacySource());
    if (!managers.signingToken.get()) {
      if (link.windows().length > 1) await this.waitForToken(signal);
      if (!managers.signingToken.get()) managers.signingToken.set(randomBytes(24).toString('hex'));
    }
    this.preparing = false;
    this.useToken();
    server.markReportsSeen(managers.hostMemory.reports.keys());
    if (signal.aborted) return;

    const started = this.services.start({ dir: generation.dir, takeover });
    // Only a start that fails at once ends this host; databases that cannot be opened do not.
    await Promise.race([started, new Promise((resolve) => setImmediate(resolve))]);

    this.accepting = true;
    await Promise.all([
      this.workers.lead(),
      Promise.race([this.drain(), pause(takeover ? DRAIN_TAKEOVER_MS : DRAIN_FIRST_START_MS)]),
    ]);
    if (signal.aborted) return;
    server.setServing(true);
    this.watchOutbox();
    started.then(
      () => {
        if (this.coordinator.hostLink !== link || !this.accepting) return;
        this.mayMerge = true;
        void this.mergeOffers();
      },
      (err: unknown) => console.warn('[Event Horizon] Could not start the host services:', err),
    );
  }

  private async stopHost(): Promise<void> {
    this.accepting = false;
    this.mayMerge = false;
    this.workers.endLead();
    for (const end of this.endings.splice(0)) end();
    this.options.server.setServing(false);
    // All of this saves before the first await: the editor may not wait for a
    // promise. The state goes first and again after the last changes, because
    // the services also write other files.
    this.saveState();
    const stopped = this.services.stop();
    this.saveState();
    this.journal.send();
    this.journal.endLead();
    await Promise.race([stopped, pause(TIDY_UP_MS)]);
  }

  /** A failure must not keep the services from saving the events. */
  private saveState(): void {
    try {
      this.store.flushSync(this.hub.snapshot());
    } catch (err) {
      console.warn('[Event Horizon] Could not save the session state:', err);
    }
  }

  private async waitForToken(signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + TOKEN_MS;
    while (!signal.aborted && !this.options.managers.signingToken.get() && Date.now() < deadline) await pause(10);
  }

  private useToken(): void {
    const token = this.options.managers.signingToken.get();
    if (token) this.options.server.setAuthToken(token);
  }

  // ── Stored reports ──

  private drain(): Promise<unknown> {
    return drainOutbox(outboxDir(this.options.commonDir), async (...report) => {
      if (!this.accepting) throw new Error('This window no longer serves the agents');
      await this.options.server.deliverStoredReport(...report);
      // Its file is deleted next.
      if (this.coordinator.hostLink) await this.confirm(this.coordinator.hostLink);
    }).catch((err: unknown) => console.warn('[Event Horizon] Could not read the stored hook reports:', err));
  }

  /** A hook that met the switch may store its report a little later. */
  private watchOutbox(): void {
    const dir = outboxDir(this.options.commonDir);
    const interval = setInterval(() => void this.drain(), DRAIN_INTERVAL_MS);
    let soon: ReturnType<typeof setTimeout> | undefined;
    let watcher: fs.FSWatcher | undefined;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      watcher = fs.watch(dir, () => {
        soon ??= setTimeout(() => {
          soon = undefined;
          void this.drain();
        }, WATCH_DELAY_MS);
      });
      watcher.on('error', () => watcher?.close());
      // For reports stored after the drain of the start and before this watcher.
      void this.drain();
    } catch (err) {
      console.warn('[Event Horizon] Stored hook reports are read only every few seconds:', err);
    }
    this.endings.push(() => {
      clearInterval(interval);
      clearTimeout(soon);
      watcher?.close();
    });
  }

  // ── Old data of the editors ──

  private offer(source: LegacySource): void {
    const { generation } = this;
    if (!generation || typeof source?.storageDir !== 'string' || isMerged(generation, source.storageDir)) return;
    this.offers.set(source.storageDir, source);
    if (this.preparing) {
      try {
        mergeStateFirst(source, this.hub);
      } catch (err) {
        console.warn('[Event Horizon] Could not read the old data of an editor:', messageOf(err));
      }
    }
    void this.mergeOffers();
  }

  /** One after the other, in the background. A source that fails is offered again when its window joins again. */
  private async mergeOffers(): Promise<void> {
    if (this.merging || !this.mayMerge) return;
    this.merging = true;
    try {
      while (this.mayMerge && this.offers.size > 0) {
        const [dir, source] = this.offers.entries().next().value!;
        this.offers.delete(dir);
        const report = await mergeLegacySource(source, this.mergeTarget());
        if (report.status === 'merged') {
          console.log(`[Event Horizon] Added the old data of ${dir}`);
        } else if (report.status === 'failed' && this.mayMerge) {
          console.warn(`[Event Horizon] Could not add the old data of ${dir}: ${report.message}`);
        }
      }
    } finally {
      this.merging = false;
    }
  }

  private mergeTarget(): MergeTarget {
    const { services } = this;
    return {
      commonDir: this.options.commonDir,
      hub: this.hub,
      get database() { return services.database; },
      get telemetry() { return services.telemetry; },
      isHost: () => this.coordinator.holdsPort && this.mayMerge,
      onSwitch: (generation) => this.switchTo(generation),
    };
  }

  private switchTo(generation: Generation): void {
    this.generation = generation;
    this.store.moveTo(generation.dir);
    this.services.moveTo(generation.dir);
    this.store.scheduleSave(() => this.hub.snapshot());
    // The managers fire no listener when their state is replaced.
    try {
      for (const plan of this.options.managers.plans.getAllPlans()) {
        if (plan.status !== 'archived') this.services.onPlanLoaded(plan.id, plan.sourceFile);
      }
      this.options.bus.refreshTabs();
    } catch (err) {
      console.warn('[Event Horizon] Could not show the added data:', err);
    }
  }

  // ── Replica ──

  private connect(): SessionConnection {
    const link = new ReplicaLink(this.hub);
    for (const [method, run] of this.windowRequests) link.handle(method, run);
    link.onMessage((message) => { if (message.type === 'windowInfo') this.setWindows(message.windows); });
    const result = loadOrCreateWindowKey(this.options.commonDir)
      .then((key) => link.connect(`ws://127.0.0.1:${this.options.port}/session`, key, this.window))
      .then((outcome) => {
        if (outcome === 'joined') this.joined(link);
        return outcome;
      });
    return { link, result };
  }

  private joined(link: ReplicaLink): void {
    const warn = (what: string) => (err: unknown) => {
      // After the end of the connection, the next one does both again.
      if (this.coordinator.replicaLink === link) console.warn(`[Event Horizon] Could not ${what}:`, messageOf(err));
    };
    this.options.bus.setTransport({ role: 'replica', link });
    // The port belongs to the same session, so this window may write hook files.
    setPortBusy(false);
    this.journal.follow(link).catch(warn('follow the events of the host window'));
    link.request(IMPORT_LEGACY, this.options.legacySource()).catch(warn('offer the old data of this editor'));
    this.workers.follow(link);
    for (const data of this.unsent.splice(0)) link.send({ type: 'event', name: AGENT_EVENT, data });
  }

  private setWindows(windows: WindowInfo[]): void {
    for (const { windowId } of this.registry.all()) {
      if (!windows.some((window) => window.windowId === windowId)) this.registry.remove(windowId);
    }
    for (const window of windows) this.registry.set(window);
  }
}
