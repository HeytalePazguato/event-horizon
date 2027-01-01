/**
 * Local HTTP server in extension host for receiving agent events.
 * Binds to 127.0.0.1 only — not reachable from the network.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { EH_PORT, setPortBusy } from './port';
import * as path from 'path';
import * as vscode from 'vscode';
import { WebSocketServer, WebSocket } from 'ws';
import type { AgentEvent } from '@event-horizon/core';
import { AGENT_EVENT_TYPES, AGENT_TYPES } from '@event-horizon/core';
import { mapOpenCodeToEvent, mapClaudeHookToEvent, mapCopilotHookToEvent, mapCursorHookToEvent } from '@event-horizon/connectors';
import {
  buildProtectedResourceMetadata,
  buildAuthorizationServerMetadata,
  handleRegister as oauthHandleRegister,
  handleToken as oauthHandleToken,
  handleAuthorize as oauthHandleAuthorize,
  validateAccessToken,
} from './mcpOAuth.js';
import { REPORT_ID } from './hookOutbox.js';
import { REPORT_EVENT_PREFIX } from './hostMemory.js';
import { LINK_SERVER_OPTIONS, type HostLink } from './session/hostLink';

export const MAX_BODY_BYTES = 1_048_576;
export const RATE_LIMIT_RPS = 200;
/** Abort requests that stall mid-stream after this many milliseconds. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** Maximum nesting depth for payload objects to prevent stack-overflow on serialization. */
export const MAX_PAYLOAD_DEPTH = 10;
/** Maximum JSON-stringified size of the payload field (bytes). */
export const MAX_PAYLOAD_SIZE = 65_536;

export interface EventServerCallbacks {
  onEvent: (event: AgentEvent) => void;
  /**
   * OTLP/HTTP JSON exports from Claude Code (`/otlp/v1/metrics`, `/otlp/v1/logs`).
   * `rawBody` is the request text exactly as received, for verbatim forwarding.
   */
  onOtlpMetrics?: (samples: OtlpMetricSample[], rawBody: string, contentType: string) => void;
  onOtlpLogs?: (records: OtlpLogRecord[], rawBody: string, contentType: string) => void;
  /** Claude Code statusLine snapshots posted by the statusLine bridge (`/claude/status`). */
  onStatusLine?: (snapshot: StatusLineSnapshot) => void;
}

/** Raw request text per request, kept so OTLP payloads can be forwarded byte-for-byte. */
const rawBodies = new WeakMap<http.IncomingMessage, string>();

let server: http.Server | null = null;
let callbacks: EventServerCallbacks | null = null;
let activeBridge: EventBridge | null = null;
const activeSockets = new Set<import('net').Socket>();

let activeGraphLifecycle: import('./projectGraph/index.js').ProjectGraphLifecycle | null = null;
let activeGraphScanner: import('./projectGraph/scanner.js').ProjectGraphScanner | null = null;
let activeGraphQueryEngine: import('./projectGraph/queryEngine.js').GraphQueryEngine | null = null;

/**
 * Fires when `setProjectGraphLifecycle` is called for the first time during
 * activation. The webview provider subscribes so it can push graph state to
 * any panel that opened BEFORE the lifecycle finished attaching (the IIFE
 * that initializes EventHorizonDB + lifecycle is async and slower than the
 * webview-open path, so 'ready' often arrives first).
 */
type LifecycleReadyHandler = (lifecycle: import('./projectGraph/index.js').ProjectGraphLifecycle) => void;
const lifecycleReadyHandlers: LifecycleReadyHandler[] = [];

export function onProjectGraphLifecycleReady(handler: LifecycleReadyHandler): { dispose: () => void } {
  // If already set up, fire immediately so callers don't need to branch.
  if (activeGraphLifecycle) {
    try { handler(activeGraphLifecycle); } catch { /* ignore */ }
  }
  lifecycleReadyHandlers.push(handler);
  return {
    dispose: () => {
      const idx = lifecycleReadyHandlers.indexOf(handler);
      if (idx !== -1) lifecycleReadyHandlers.splice(idx, 1);
    },
  };
}

// ── Shared session ──
let serving = true;
let commitBarrier: (() => Promise<void>) | null = null;
let hostLink: HostLink | null = null;

/**
 * While false, every agent route answers 503, which makes hooks store their
 * reports. Only the window link and public documents answer. Call it before
 * `startEventServer` when the state is not ready yet; `stopEventServer` sets it
 * back to true.
 */
export function setServing(value: boolean): void {
  serving = value;
}

/** Awaited before the answers of /mcp, /lock and the hook reports. `stopEventServer` removes it. */
export function setCommitBarrier(barrier: (() => Promise<void>) | null): void {
  commitBarrier = barrier;
}

/**
 * The link that gets the sockets of /session. Set it before `startEventServer`,
 * so that windows can join from the first moment. `stopEventServer` removes it,
 * but does not close it.
 */
export function setHostLink(link: HostLink | null): void {
  hostLink = link;
}

/** An agent always gets its answer, also when the other windows could not confirm. */
async function passCommitBarrier(): Promise<void> {
  try {
    await commitBarrier?.();
  } catch (err) {
    console.warn('[Event Horizon] The commit barrier failed:', err);
  }
}

// ── Hook reports ──
const MAX_SEEN_REPORTS = 10_000;
/** IDs of the latest events that came from hook reports, oldest first. */
const seenReports = new Set<string>();

/**
 * Remembers reports that another window has processed. Takes the IDs of any
 * events; those that did not come from a hook report are ignored.
 */
export function markReportsSeen(eventIds: Iterable<string>): void {
  for (const id of eventIds) {
    if (!id.startsWith(REPORT_EVENT_PREFIX)) continue;
    seenReports.delete(id);
    seenReports.add(id);
    if (seenReports.size > MAX_SEEN_REPORTS) seenReports.delete(seenReports.values().next().value!);
  }
}

/** Event IDs of the reports processed last, oldest first. */
export function getSeenReports(): string[] {
  return [...seenReports];
}

/** @internal — exposed for testing only. */
export function _clearSeenReports(): void {
  seenReports.clear();
}

function mapReport(route: string, body: unknown): AgentEvent | null {
  switch (route) {
    case '/claude':
    case '/claude/inbox': return mapClaudeHookToEvent(body);
    case '/copilot': return mapCopilotHookToEvent(body);
    case '/opencode': return mapOpenCodeToEvent(body);
    case '/cursor': return mapCursorHookToEvent(body);
    default: return null;
  }
}

/**
 * Processes a hook report once, however often it arrives. Returns the ID of its
 * agent ('' for most repeated reports), or null when it has no meaning here.
 */
function processReport(cb: EventServerCallbacks, route: string, body: unknown, id: string | null, reportedAt?: number): string | null {
  const eventId = id && REPORT_EVENT_PREFIX + id;
  const repeated = eventId !== null && seenReports.has(eventId);
  // OpenCode's mapper counts tokens, so a repeated report must not reach it.
  if (repeated && route !== '/claude/inbox') return '';
  const receivedAt = Date.now();
  const event = mapReport(route, body);
  if (!event) return null;
  if (repeated) return event.agentId;
  if (reportedAt !== undefined && event.timestamp >= receivedAt) event.timestamp = Math.min(reportedAt, receivedAt);
  if (eventId) {
    event.id = eventId;
    markReportsSeen([eventId]);
  }
  cb.onEvent(event);
  activeBridge?.ingestEvent(event);
  return event.agentId;
}

/** OpenCode sends these often and never again, so nobody needs to wait for them. */
function isTransient(route: string, body: unknown): boolean {
  if (route !== '/opencode') return false;
  const { event, payload } = (body ?? {}) as { event?: unknown; payload?: { heartbeat?: unknown } | null };
  return payload?.heartbeat === true || (typeof event === 'string' && event.endsWith('.delta'));
}

/**
 * Processes a stored report; pass it to `drainOutbox`. Works while not serving
 * and has no rate limit.
 * Rejects before `startEventServer`, so that the report stays stored.
 */
export async function deliverStoredReport(route: string, id: string, payload: unknown, reportedAt: number): Promise<void> {
  if (!callbacks) throw new Error('The event server is not running');
  processReport(callbacks, `/${route}`, payload, id, reportedAt);
}

// ── WebSocket state ──
let wss: WebSocketServer | null = null;
const wsClients = new Set<WebSocket>();

/** Debounced broadcast buffer — accumulates events for 100ms before sending. */
let wsBroadcastBuffer: Array<{ type: string; agentId: string; timestamp: number }> = [];
let wsBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
const WS_DEBOUNCE_MS = 100;
const WS_PING_INTERVAL_MS = 30_000;

function wsBroadcast(event: AgentEvent): void {
  wsBroadcastBuffer.push({
    type: event.type,
    agentId: event.agentId,
    timestamp: event.timestamp,
  });
  if (wsBroadcastTimer === null) {
    wsBroadcastTimer = setTimeout(flushWsBroadcast, WS_DEBOUNCE_MS);
  }
}

function flushWsBroadcast(): void {
  wsBroadcastTimer = null;
  if (wsBroadcastBuffer.length === 0 || wsClients.size === 0) {
    wsBroadcastBuffer = [];
    return;
  }
  const payload = JSON.stringify({ type: 'events-processed', events: wsBroadcastBuffer });
  wsBroadcastBuffer = [];
  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(payload); } catch { /* drop failed sends */ }
    }
  }
}

// Per-session auth token — generated once at server start, required on all requests.
let authToken: string | null = null;

/** Returns the current auth token (for hooks to include in requests). */
export function getAuthToken(): string | null {
  return authToken;
}

// Extension root path — used to locate static assets (logo.png). Set by
// extension.ts during activation.
let extensionRootPath: string | null = null;

export function setExtensionRoot(p: string): void {
  extensionRootPath = p;
}

// ── File lock manager (extracted to lockManager.ts) ─────────────────────────
import type { EventBridge } from './projectGraph/eventBridge.js';
import { LockManager } from './lockManager.js';
import { McpServer, FileActivityTracker, NO_PLAN_ID } from './mcpServer.js';
import { PlanBoardManager } from './planBoard.js';
import { MessageQueue } from './messageQueue.js';
import { RoleManager } from './roleManager.js';
import { AgentProfiler } from './agentProfiler.js';
import { SharedKnowledgeStore } from './sharedKnowledge.js';
import { parseOtlpMetrics, parseOtlpLogs, type OtlpMetricSample, type OtlpLogRecord } from './otlp/otlpReceiver.js';
import { parseStatusLinePayload, type StatusLineSnapshot } from './statusLine.js';
import { ReadInterceptor } from './readInterception.js';
import { isSecretPath } from './secretScanner.js';
import { SpawnRegistry, ClaudeCodeSpawner, OpenCodeSpawner, CursorSpawner } from './spawnRegistry.js';
import { SessionStore } from './sessionStore.js';
import { syncSkillsForAgent } from './skillSync.js';
import { HeartbeatManager } from './heartbeatManager.js';
import { WorktreeManager } from './worktreeManager.js';
import { BudgetManager } from './budgetManager.js';
import { TraceStore } from './traceStore.js';
import { ModelTierManager } from './modelTierManager.js';
import { TokenAnalyzer } from './tokenAnalyzer.js';
import { ScanRegistry } from './projectGraph/scanRegistry.js';

export const lockManager = new LockManager(30_000);
export const fileActivityTracker = new FileActivityTracker();
export const planBoardManager = new PlanBoardManager();
export const messageQueue = new MessageQueue();
export const roleManager = new RoleManager();
export const agentProfiler = new AgentProfiler();
export const sharedKnowledge = new SharedKnowledgeStore();

let readInterceptionEnabled = true;
/** Toggle digest interception of repeat reads (eventHorizon.knowledge.interceptReads). */
export function setReadInterception(enabled: boolean): void { readInterceptionEnabled = enabled; }
export const readInterceptor = new ReadInterceptor({
  entries: () => sharedKnowledge.getAllEntries().workspace,
  mtimeMs: (filePath) => { try { return fs.statSync(filePath).mtimeMs; } catch { return null; } },
  isSecretPath: (filePath) => isSecretPath(filePath),
  enabled: () => readInterceptionEnabled,
});
export const spawnRegistry = new SpawnRegistry();
export const sessionStore = new SessionStore();
export const heartbeatManager = new HeartbeatManager();
export const worktreeManager = new WorktreeManager();
export const budgetManager = new BudgetManager();

/**
 * Build the text injected into an agent's context when it submits a prompt.
 *
 * A dormant CLI session can't be woken by the extension host, so mail sits in
 * the queue until the agent happens to call eh_get_messages. Piggybacking on
 * the prompt-submit hook closes that gap: the next time the user types, the
 * agent starts the turn already knowing it has peer mail waiting.
 *
 * Returns '' when nothing is waiting, so quiet turns inject nothing at all.
 * Only peer mail is announced — system notices are not worth a nudge.
 */
export async function buildInboxNotice(agentId: string, now = Date.now()): Promise<string> {
  const parts: string[] = [];
  const { peer, senders } = messageQueue.summarizeUnread(agentId);
  if (peer > 0) {
    const from = senders.slice(0, 3).join(', ');
    const more = senders.length > 3 ? ` and ${senders.length - 3} more` : '';
    parts.push(`[Event Horizon] You have ${peer} unread message${peer === 1 ? '' : 's'} `
      + `from ${from}${more}. Call eh_get_messages(agent_id: "${agentId}", kind: "peer") to read them.`);
  }
  const knowledge = buildKnowledgeNotice(agentId, now, await planIdForAgent(agentId));
  if (knowledge) parts.push(knowledge);
  return parts.join('\n\n');
}

/** Upper bound on knowledge text injected into one turn. */
export const KNOWLEDGE_NOTICE_MAX_CHARS = 2000;

/** agentId → (scope:key → updatedAt) of knowledge already injected into that agent. */
const knowledgeSent = new Map<string, Map<string, number>>();

/** @internal — exposed for testing only. */
export function _resetKnowledgeSent(): void { knowledgeSent.clear(); }

/** The agent's default plan. The MCP server knows the agent's folder, and so its project. */
async function planIdForAgent(agentId: string): Promise<string | undefined> {
  const plan = mcpServer
    ? await mcpServer.defaultPlanFor(agentId)
    : planBoardManager.getDefaultPlan(agentId, null);
  return plan?.id;
}

/**
 * Shared knowledge is pull-only through eh_read_shared, so an agent that never
 * calls it never learns what peers recorded. This pushes entries the agent has
 * not seen yet into the next prompt-submit turn, newest first and capped.
 *
 * An entry is re-sent only when its updatedAt changes. Skipped: expired
 * entries, entries the agent wrote itself, and auto-seeded instruction files
 * (those are already in the agent's own context).
 */
function buildKnowledgeNotice(agentId: string, now: number, planId = NO_PLAN_ID): string {
  const { workspace, plan } = sharedKnowledge.getAllEntries(planId);
  const sent = knowledgeSent.get(agentId) ?? new Map<string, number>();
  const fresh = [...workspace, ...plan]
    .filter((e) => e.source !== 'auto'
      && e.authorId !== agentId
      && (e.validUntil === undefined || e.validUntil > now)
      && sent.get(`${e.scope}:${e.key}`) !== e.updatedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (fresh.length === 0) return '';

  const header = '[Event Horizon] Shared knowledge from your team (new or updated since your last turn):';
  const lines: string[] = [];
  let length = header.length;
  for (const entry of fresh) {
    const line = `- ${entry.key}: ${entry.value}`;
    if (length + 1 + line.length > KNOWLEDGE_NOTICE_MAX_CHARS) {
      // Always deliver at least one entry, truncated if it alone is too long.
      if (lines.length === 0) lines.push(line.slice(0, KNOWLEDGE_NOTICE_MAX_CHARS - length - 2) + '…');
      else break;
    } else {
      lines.push(line);
    }
    length += 1 + lines[lines.length - 1].length;
    sent.set(`${entry.scope}:${entry.key}`, entry.updatedAt);
  }
  knowledgeSent.set(agentId, sent);
  const omitted = fresh.length - lines.length;
  const tail = omitted > 0
    ? `\n(${omitted} more not shown — call eh_read_shared to see everything.)`
    : '';
  return `${header}\n${lines.join('\n')}${tail}`;
}

export const traceStore = new TraceStore();
export const modelTierManager = new ModelTierManager();
export const tokenAnalyzer = new TokenAnalyzer();
export const scanRegistry = new ScanRegistry();

// Let plan-model fallback use complexity+cost routing when a task has no explicit model comment.
planBoardManager.setModelTierManager(modelTierManager);

// MCP server — initialized lazily when agentStateManager is provided
let mcpServer: McpServer | null = null;

/** Initialize the MCP server with runtime dependencies. Must be called after extension activates. */
export function initMcpServer(deps: {
  agentStateManager: import('@event-horizon/core').AgentStateManager;
  metricsEngine?: import('@event-horizon/core').MetricsEngine;
}): void {
  // Register spawn backends
  const getToken = () => authToken;
  spawnRegistry.register(new ClaudeCodeSpawner(spawnRegistry, EH_PORT, getToken));
  spawnRegistry.register(new OpenCodeSpawner(spawnRegistry, EH_PORT, getToken));
  spawnRegistry.register(new CursorSpawner(spawnRegistry, EH_PORT, getToken));
  spawnRegistry.worktreeManager = worktreeManager;

  mcpServer = new McpServer({
    lockManager,
    agentStateManager: deps.agentStateManager,
    fileActivityTracker,
    planBoardManager,
    messageQueue,
    roleManager,
    agentProfiler,
    sharedKnowledge,
    getMetrics: deps.metricsEngine
      ? (agentId: string) => deps.metricsEngine!.getMetrics(agentId) ?? undefined
      : undefined,
    spawnRegistry,
    sessionStore,
    syncSkills: syncSkillsForAgent,
    heartbeatManager,
    worktreeManager,
    budgetManager,
    traceStore,
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    modelTierManager,
    tokenAnalyzer,
    scanRegistry,
    isAgentExtractionEnabled: () =>
      vscode.workspace.getConfiguration('eventHorizon').get<boolean>('projectGraph.allowAgentLLMExtraction', true),
  });
}

/** @internal — exposed for testing only. */
export function _getMcpServer(): McpServer | null { return mcpServer; }
/** @internal — exposed for testing only. */
export function _setMcpServer(s: McpServer | null): void { mcpServer = s; }

/** Wire the event search engine into the MCP server after the persistence DB is ready. */
export function setEventSearchEngine(eventSearch: { search: (query: string, opts?: { agentId?: string; type?: string; since?: number; limit?: number }) => unknown[] }): void {
  if (mcpServer) mcpServer.setEventSearch(eventSearch);
}

/**
 * Wire the project-graph lifecycle into the MCP server. The lifecycle
 * resolves the active per-workspace store at call time — when no folder is
 * open, `getProjectGraphStore()` returns `null` and consumers surface a
 * clear "no workspace open" error.
 */
export function setProjectGraphLifecycle(
  lifecycle: import('./projectGraph/index.js').ProjectGraphLifecycle,
): void {
  const wasNull = activeGraphLifecycle === null;
  activeGraphLifecycle = lifecycle;
  if (mcpServer) mcpServer.setProjectGraphLifecycle(lifecycle);
  // Notify any webview that opened before the lifecycle finished
  // attaching — they need to be told so they can push fresh state.
  if (wasNull) {
    for (const handler of [...lifecycleReadyHandlers]) {
      try { handler(lifecycle); } catch { /* ignore */ }
    }
  }
}

/** Wire the project graph scanner into the MCP server so agents can trigger workspace scans. */
export function setProjectGraphScanner(scanner: import('./projectGraph/scanner.js').ProjectGraphScanner): void {
  activeGraphScanner = scanner;
  if (mcpServer) mcpServer.setProjectGraphScanner(scanner);
}

/** Wire the project graph query engine into the MCP server for eh_query_graph and eh_curate_context. */
export function setProjectGraphQueryEngine(engine: import('./projectGraph/queryEngine.js').GraphQueryEngine): void {
  activeGraphQueryEngine = engine;
  if (mcpServer) mcpServer.setProjectGraphQueryEngine(engine);
}

export function getProjectGraphQueryEngine(): import('./projectGraph/queryEngine.js').GraphQueryEngine | null {
  return activeGraphQueryEngine;
}

export function getProjectGraphStore(): import('./projectGraph/index.js').ProjectGraphStore | null {
  return activeGraphLifecycle?.getActiveStore() ?? null;
}

export function getProjectGraphLifecycle(): import('./projectGraph/index.js').ProjectGraphLifecycle | null {
  return activeGraphLifecycle;
}

export function getProjectGraphScanner(): import('./projectGraph/scanner.js').ProjectGraphScanner | null {
  return activeGraphScanner;
}

/** Wire the event bridge into the shared knowledge store for knowledge→graph node ingestion. */
export function setEventBridgeOnSharedKnowledge(bridge: EventBridge | undefined): void {
  sharedKnowledge.setEventBridge(bridge);
}

/** Set the active event bridge for event ingestion into the project graph. */
export function setActiveBridge(bridge: EventBridge | undefined): void {
  activeBridge = bridge ?? null;
}

export function setMcpOnEvent(onEvent: (event: import('@event-horizon/core').AgentEvent) => void): void {
  if (mcpServer) mcpServer.setOnEvent(onEvent);
}

/** Wire the lifecycle-owned purge into eh_purge_stale_agents. */
export function setMcpPurgeStaleAgents(purgeStaleAgents: () => string[]): void {
  if (mcpServer) mcpServer.setPurgeStaleAgents(purgeStaleAgents);
}

// Backward-compat exports used by extension.ts
export function setFileLockingEnabled(enabled: boolean): void { lockManager.setEnabled(enabled); }
export function isFileLockingEnabled(): boolean { return lockManager.isEnabled(); }
export function releaseAgentLocks(agentId: string): void { lockManager.releaseAll(agentId); }
export function getActiveLocks() { return lockManager.getActiveLocks(); }

// Sliding-window rate limiter
const rateCounts = new Map<string, { count: number; resetAt: number }>();

export function isRateLimited(addr: string): boolean {
  const now = Date.now();
  let entry = rateCounts.get(addr);
  if (!entry || now >= entry.resetAt) {
    for (const [k, v] of rateCounts) { if (now >= v.resetAt) rateCounts.delete(k); }
    entry = { count: 0, resetAt: now + 1000 };
    rateCounts.set(addr, entry);
  }
  entry.count++;
  return entry.count > RATE_LIMIT_RPS;
}

export function clamp(s: unknown, max: number): string {
  return typeof s === 'string' ? s.slice(0, max) : String(s ?? '').slice(0, max);
}

/** Check that an object's nesting depth doesn't exceed the limit. */
export function checkDepth(obj: unknown, maxDepth: number, current = 0): boolean {
  if (current > maxDepth) return false;
  if (obj && typeof obj === 'object') {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      if (!checkDepth(val, maxDepth, current + 1)) return false;
    }
  }
  return true;
}

/** Validate and constrain a payload object. Returns null if invalid. */
export function sanitizePayload(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return {};
  if (!checkDepth(raw, MAX_PAYLOAD_DEPTH)) return null;
  try {
    const json = JSON.stringify(raw);
    if (json.length > MAX_PAYLOAD_SIZE) return null;
  } catch {
    return null;
  }
  return raw as Record<string, unknown>;
}

export function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    // Abort stalled requests (slow-client protection)
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error('Request timeout'));
      }
    });

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        if (!settled) {
          settled = true;
          req.destroy();
          reject(Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE' }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        // PowerShell can put a byte-order mark before the payload.
        const body = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
        rawBodies.set(req, body);
        if (!body) { resolve({}); return; }
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        if (contentType.includes('application/x-www-form-urlencoded')) {
          const params = new URLSearchParams(body);
          const obj: Record<string, string> = {};
          for (const [k, v] of params) obj[k] = v;
          resolve(obj);
          return;
        }
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', (err) => {
      if (!settled) { settled = true; reject(err); }
    });
  });
}

function getIssuer(req: http.IncomingMessage): string {
  const host = req.headers.host ?? `127.0.0.1:${boundPort}`;
  return `http://${host}`;
}

function extractBearer(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token || null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

const RETRY_SOON = { 'Retry-After': '1' };
const PUBLIC_DOCUMENTS = ['/.well-known/oauth-authorization-server', '/logo.png'];
const REPORTING_ROUTES = ['/claude', '/claude/inbox', '/copilot', '/opencode', '/cursor'];

export function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const send = (status: number, body: string, extraHeaders: Record<string, string> = {}) => {
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(body);
    }
  };

  /** Answers before the body arrives, then reads it unused: a reset connection would hide the answer. */
  const refuse = (status: number, error: string, extraHeaders?: Record<string, string>) => {
    send(status, JSON.stringify({ error }), extraHeaders);
    req.on('error', () => {});
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy());
    req.resume();
  };

  if (!req.url?.startsWith('/')) {
    send(404, JSON.stringify({ error: 'Not found' }));
    return;
  }

  const route = req.url.split('?')[0];
  const method = req.method ?? 'GET';
  const issuer = getIssuer(req);

  // Other windows recognise Event Horizon by this document, so it always answers.
  if (method === 'GET' && route === '/.well-known/oauth-protected-resource') {
    send(200, JSON.stringify(buildProtectedResourceMetadata(issuer)));
    return;
  }
  // Before the rate limit, which counts only requests that get an answer.
  if (!serving && !(method === 'GET' && PUBLIC_DOCUMENTS.includes(route))) {
    refuse(503, 'Not ready', RETRY_SOON);
    return;
  }

  // Rate limit by remote address (applied uniformly to all requests)
  const addr = req.socket.remoteAddress ?? '127.0.0.1';
  if (isRateLimited(addr)) {
    refuse(429, 'Too many requests', RETRY_SOON);
    return;
  }

  // ── Public OAuth discovery (GET) ──────────────────────────────────────
  if (method === 'GET' && route === '/.well-known/oauth-authorization-server') {
    send(200, JSON.stringify(buildAuthorizationServerMetadata(issuer)));
    return;
  }

  // ── Public logo (GET) ─────────────────────────────────────────────────
  // Referenced from OAuth metadata so MCP client UIs can render the EH mark
  // next to the connection listing.
  if (method === 'GET' && route === '/logo.png') {
    if (!extensionRootPath) {
      send(503, JSON.stringify({ error: 'Extension root not set' }));
      return;
    }
    try {
      const logoPath = path.join(extensionRootPath, 'assets', 'icon.png');
      const buf = fs.readFileSync(logoPath);
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': buf.length.toString(),
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(buf);
      }
    } catch {
      send(404, JSON.stringify({ error: 'Logo not found' }));
    }
    return;
  }

  // ── /oauth/authorize (GET) — auto-approved for localhost ──────────────
  // EH binds to 127.0.0.1 with no interactive user; every valid request is
  // auto-approved and redirected back to the client's redirect_uri with a
  // short-lived auth code. PKCE is required.
  if (method === 'GET' && route === '/oauth/authorize') {
    const query = new URL(req.url, 'http://localhost').searchParams;
    const result = oauthHandleAuthorize(query);
    send(result.status, JSON.stringify(result.response), result.headers ?? {});
    return;
  }

  if (method !== 'POST') {
    send(404, JSON.stringify({ error: 'Not found' }));
    return;
  }

  const bearer = extractBearer(req.headers['authorization']);
  const hasValidStartupToken =
    authToken !== null && bearer !== null && constantTimeEquals(bearer, authToken);

  // Per-route auth policy.
  //   /mcp                 → JWT access token required (WWW-Authenticate on 401)
  //   /oauth/token         → body-authenticated (client_secret validated by handler)
  //   /oauth/register      → open per RFC 7591 (localhost binding is the real boundary)
  //   all other routes     → startup-token-authenticated (header Bearer)
  if (route === '/mcp') {
    if (authToken) {
      const result = validateAccessToken(req.headers['authorization'], authToken);
      if (!result.valid) {
        const metadataUrl = `${issuer}/.well-known/oauth-protected-resource`;
        send(
          401,
          JSON.stringify({ error: 'Unauthorized', reason: result.reason }),
          { 'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl}"` },
        );
        return;
      }
    }
  } else if (route === '/oauth/token' || route === '/oauth/register') {
    // /oauth/token: credential validation happens inside the handler.
    // /oauth/register: open per RFC 7591; server binds to 127.0.0.1 only.
  } else if (authToken && !hasValidStartupToken) {
    send(401, JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    refuse(413, 'Payload too large');
    return;
  }

  parseBody(req)
    .then((body) => {
      if (!serving) {
        send(503, JSON.stringify({ error: 'Not ready' }), RETRY_SOON);
        return;
      }

      // ── OAuth endpoints ────────────────────────────────────────────────
      if (route === '/oauth/register') {
        if (!authToken) {
          send(503, JSON.stringify({ error: 'Server not ready' }));
          return;
        }
        const result = oauthHandleRegister(body, authToken);
        send(result.status, JSON.stringify(result.response));
        return;
      }
      if (route === '/oauth/token') {
        if (!authToken) {
          send(503, JSON.stringify({ error: 'Server not ready' }));
          return;
        }
        const result = oauthHandleToken(body, authToken, issuer);
        send(result.status, JSON.stringify(result.response));
        return;
      }

      const cb = callbacks;
      if (!cb) {
        send(503, JSON.stringify({ error: 'Not ready' }));
        return;
      }

      // ── Claude Code statusLine bridge ──────────────────────────────────
      // The bridge discards our reply; answer first so the statusline never waits.
      if (route === '/claude/status') {
        const snapshot = parseStatusLinePayload(body);
        if (!snapshot) { send(400, JSON.stringify({ error: 'Missing session_id' })); return; }
        send(200, '');
        try { cb.onStatusLine?.(snapshot); } catch { /* never affect the event path */ }
        return;
      }

      // ── OTLP/HTTP JSON (Claude Code telemetry) ─────────────────────────
      // Answer with the empty Export*ServiceResponse an OTLP exporter expects.
      // Handlers run after the response so telemetry never delays the exporter.
      if (route === '/otlp/v1/metrics' || route === '/otlp/v1/logs') {
        const raw = rawBodies.get(req) ?? '';
        const contentType = String(req.headers['content-type'] ?? 'application/json');
        send(200, '{}');
        try {
          if (route === '/otlp/v1/metrics') cb.onOtlpMetrics?.(parseOtlpMetrics(body), raw, contentType);
          else cb.onOtlpLogs?.(parseOtlpLogs(body), raw, contentType);
        } catch { /* telemetry must never affect the event path */ }
        return;
      }

      // ── MCP endpoint (JSON-RPC 2.0) ────────────────────────────────────
      if (route === '/mcp') {
        if (!mcpServer) {
          send(503, JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'MCP server not initialized' }, id: null }));
          return;
        }
        mcpServer.handleRequest(body)
          .then(
            (response) => [200, JSON.stringify(response)] as const,
            () => [500, JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })] as const,
          )
          .then(async ([status, text]) => { await passCommitBarrier(); send(status, text); });
        return;
      }

      // ── Lock API ──────────────────────────────────────────────────────
      if (route === '/lock') {
        const b = body as Record<string, unknown>;
        const action = b.action as string;
        const filePath = b.filePath as string;
        const agentId = b.agentId as string;
        const agentName = (b.agentName as string) ?? agentId;
        const answer = (status: number, result: unknown) =>
          passCommitBarrier().then(() => send(status, JSON.stringify(result)));

        if (!filePath || !agentId) {
          send(400, JSON.stringify({ error: 'Missing filePath or agentId' }));
          return;
        }

        if (action === 'release') {
          lockManager.release(filePath, agentId);
          return answer(200, { released: true });
        }

        if (action === 'query') {
          const result = lockManager.query(filePath, agentId);
          // A lock held by someone else wins; otherwise a Read of a knowledge-backed file
          // may be answered with its digest (deny once, see readInterception.ts).
          if (result.allowed) {
            const intercept = readInterceptor.decide(agentId, filePath, typeof b.toolName === 'string' ? b.toolName : undefined);
            if (intercept) return answer(200, intercept);
          }
          return answer(result.allowed ? 200 : 409, result);
        }

        // Default: check + acquire
        const result = lockManager.acquire(filePath, agentId, agentName, b.reason as string | undefined);
        return answer(result.allowed ? 200 : 409, result);
      }

      // GET /lock/status — list all active locks (for UI)
      if (route === '/lock/status') {
        send(200, JSON.stringify({ enabled: lockManager.isEnabled(), locks: lockManager.getActiveLocks() }));
        return;
      }

      let agentId: string | null = null;
      if (REPORTING_ROUTES.includes(route)) {
        const header = req.headers['x-eh-report-id'];
        agentId = processReport(cb, route, body, typeof header === 'string' && REPORT_ID.test(header) ? header : null);
      } else if (route === '/events' && typeof body === 'object' && body !== null) {
        let event: AgentEvent | null;
        const b = body as Record<string, unknown>;
        const eventType = typeof b.type === 'string' ? b.type : '';
        if (
          typeof b.agentId === 'string' && b.id != null && b.timestamp != null &&
          (AGENT_EVENT_TYPES as readonly string[]).includes(eventType)
        ) {
          // Validate agentType against the known union
          const rawType = typeof b.agentType === 'string' ? b.agentType : 'unknown';
          const agentType = (AGENT_TYPES as readonly string[]).includes(rawType)
            ? rawType as AgentEvent['agentType']
            : 'unknown';

          // Validate and constrain payload
          const payload = sanitizePayload(b.payload);
          if (payload === null) {
            send(400, JSON.stringify({ error: 'Payload too large or too deeply nested' }));
            return;
          }

          event = {
            id: clamp(b.id, 128),
            agentId: clamp(b.agentId, 128),
            agentName: clamp(b.agentName ?? b.agentId, 64),
            agentType,
            type: eventType as AgentEvent['type'],
            timestamp: Number(b.timestamp),
            payload,
          };
        } else if (!eventType || !(AGENT_EVENT_TYPES as readonly string[]).includes(eventType)) {
          send(400, JSON.stringify({ error: 'Invalid event type' }));
          return;
        } else {
          event = mapOpenCodeToEvent(body);
        }
        if (event) {
          cb.onEvent(event);
          activeBridge?.ingestEvent(event);
          agentId = event.agentId;
        }
      }

      if (agentId !== null) {
        if (route === '/claude/inbox') {
          // The body is injected into the agent's context by the hook, so it is
          // plain prose, not JSON — and empty when there is nothing waiting.
          return buildInboxNotice(agentId).then(async (notice) => {
            await passCommitBarrier();
            send(200, notice);
          });
        }
        const text = route === '/claude' ? '' : JSON.stringify({ ok: true });
        // A hook stores a report without an answer and sends it again, so an
        // answer must mean that the end of this window cannot lose it.
        if (REPORTING_ROUTES.includes(route) && !isTransient(route, body)) return passCommitBarrier().then(() => send(200, text));
        send(200, text);
      } else {
        send(400, JSON.stringify({ error: 'Could not parse event' }));
      }
    })
    .catch((err: { code?: string }) => {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        send(413, JSON.stringify({ error: 'Payload too large' }));
      } else {
        send(400, JSON.stringify({ error: 'Invalid body' }));
      }
    });
}

function tryListenOnPort(srv: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      resolve();
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, '127.0.0.1');
  });
}

/** Set a pre-existing auth token (restored from globalState). */
export function setAuthToken(token: string): void {
  authToken = token;
}

let starting: Promise<number> | null = null;
let stopping: Promise<void> | null = null;
/** Counts the calls of stopEventServer, which also ends a start that is still running. */
let stops = 0;

export function startEventServer(cbs: EventServerCallbacks, port = EH_PORT, eventBridge?: EventBridge): Promise<number> {
  const start = bindEventServer(cbs, port, eventBridge);
  starting = start;
  const done = () => { if (starting === start) starting = null; };
  start.then(done, done);
  return start;
}

async function bindEventServer(cbs: EventServerCallbacks, port: number, eventBridge: EventBridge | undefined): Promise<number> {
  const stopsBefore = stops;
  if (stopping) await stopping;
  if (stops !== stopsBefore) throw new Error('The event server was stopped');
  callbacks = cbs;
  activeBridge = eventBridge ?? null;
  if (server) return boundPort;

  const srv = http.createServer(handleRequest);
  srv.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });

  const linkServer = new WebSocketServer(LINK_SERVER_OPTIONS);
  srv.on('upgrade', (req, socket, head) => {
    // Without a listener, a connection that breaks here would end the extension host.
    socket.on('error', () => {});
    const refuse = (status: string, headers = '') =>
      socket.end(`HTTP/1.1 ${status}\r\n${headers}Connection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    const route = req.url?.split('?')[0];

    if (route === '/session') {
      // Web pages send an Origin and agents their token. Windows send neither and prove that they know the window key.
      if (req.headers.origin !== undefined) return refuse('403 Forbidden');
      if (req.headers.authorization !== undefined) return refuse('401 Unauthorized');
      const link = hostLink;
      if (!link) return refuse('503 Service Unavailable');
      linkServer.handleUpgrade(req, socket, head, (ws) => link.accept(ws, socket));
      return;
    }

    const agents = wss;
    if (route !== '/ws' || !agents) {
      socket.destroy();
      return;
    }
    if (!serving) return refuse('503 Service Unavailable', 'Retry-After: 1\r\n');
    // Startup token via Authorization: Bearer header only.
    const bearer = extractBearer(req.headers['authorization']);
    if (authToken !== null && (bearer === null || !constantTimeEquals(bearer, authToken))) {
      return refuse('401 Unauthorized');
    }
    agents.handleUpgrade(req, socket, head, (ws) => agents.emit('connection', ws, req));
  });

  // ── WebSocket server on /ws path ──
  const wsEnabled = vscode.workspace.getConfiguration('eventHorizon').get<boolean>('websocket.enabled', true);
  if (wsEnabled) {
    wss = new WebSocketServer({ noServer: true });

    wss.on('connection', (ws) => {
      wsClients.add(ws);
      let alive = true;

      ws.on('pong', () => { alive = true; });
      ws.on('close', () => { wsClients.delete(ws); });
      ws.on('error', () => { wsClients.delete(ws); });

      // Handle incoming events via WebSocket
      ws.on('message', (raw) => {
        try {
          const data = JSON.parse(String(raw));
          if (data && typeof data === 'object' && data.type && data.agentId) {
            if (!serving) {
              ws.send(JSON.stringify({ ok: false, id: data.id, error: 'Not ready' }));
              return;
            }
            // Treat as raw AgentEvent
            if (callbacks) callbacks.onEvent(data as AgentEvent);
            activeBridge?.ingestEvent(data as AgentEvent);
            ws.send(JSON.stringify({ ok: true, id: data.id }));
          }
        } catch { /* malformed message — ignore */ }
      });

      // Ping/pong health check
      const pingInterval = setInterval(() => {
        if (!alive) {
          ws.terminate();
          wsClients.delete(ws);
          clearInterval(pingInterval);
          return;
        }
        alive = false;
        ws.ping();
      }, WS_PING_INTERVAL_MS);

      ws.on('close', () => clearInterval(pingInterval));
    });
  }

  try {
    await tryListenOnPort(srv, port);
    if (stops !== stopsBefore) {
      await new Promise((resolve) => srv.close(resolve));
      throw new Error('The event server was stopped');
    }
  } catch (err) {
    wss?.close();
    wss = null;
    callbacks = null;
    activeBridge = null;
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') setPortBusy(true);
    throw err;
  }

  // Keep a token restored from globalState. A new one is made only once the port
  // is ours, and before any request can be handled.
  if (!authToken) {
    authToken = crypto.randomBytes(24).toString('hex');
  }
  setPortBusy(false);
  server = srv;
  boundPort = (srv.address() as AddressInfo).port;
  return boundPort;
}

/**
 * Ends all connections and resolves when the port is free. Everything but the
 * port is released before this function returns.
 */
export function stopEventServer(): Promise<void> {
  stops++;
  const closing = releaseServer();
  const unfinished = Promise.all([stopping, closing, starting?.catch(() => {})]);
  const stop = unfinished.then(() => { if (stopping === stop) stopping = null; });
  stopping = stop;
  return stop;
}

function releaseServer(): Promise<void> | null {
  let closing: Promise<void> | null = null;
  // Close WebSocket connections
  if (wss) {
    for (const client of wsClients) {
      try { client.terminate(); } catch { /* best effort */ }
    }
    wsClients.clear();
    wss.close();
    wss = null;
  }
  if (wsBroadcastTimer) {
    clearTimeout(wsBroadcastTimer);
    wsBroadcastTimer = null;
  }
  wsBroadcastBuffer = [];

  if (server) {
    const srv = server;
    server = null;
    closing = new Promise((resolve) => srv.close(() => resolve()));
    // closeAllConnections() would leave out the WebSockets.
    for (const socket of activeSockets) socket.destroy();
    activeSockets.clear();
  }
  serving = true;
  commitBarrier = null;
  hostLink = null;
  callbacks = null;
  activeBridge = null;
  authToken = null;
  setPortBusy(false);
  rateCounts.clear();
  return closing;
}

/** Broadcast an event notification to all connected WebSocket clients (debounced at 100ms). */
export { wsBroadcast };

let boundPort = EH_PORT;

/** @internal — exposed for testing only. */
export function _setAuthToken(token: string | null): void {
  authToken = token;
}

/** @internal — exposed for testing only. */
export function _setCallbacks(cbs: EventServerCallbacks | null): void {
  callbacks = cbs;
}

/** @internal — exposed for testing only. */
export function _clearRateLimits(): void {
  rateCounts.clear();
}
