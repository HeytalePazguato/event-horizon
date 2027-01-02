/**
 * Programs that may use the MCP tools. A program signs in after the user has
 * allowed it in the editor, or it has a key that the user made for it. The host
 * decides and keeps both in the shared state; the question appears in the
 * window that the user used last.
 *
 * Every sign-in asks again. Neither the name nor the client ID proves who is
 * asking: any program can send them. A program that is signed in renews its
 * access without a question, because only it has its refresh token.
 */
import * as crypto from 'crypto';
import { AGENT_NAMES, type AccessReason, type ConnectedAgent } from './agentAccess.js';
import { KEY_PREFIX, REFRESH_TTL_SECONDS, type McpAccess, type SignInOutcome, type SignInRequest, type SignInResult } from './mcpOAuth.js';
import type { StateHolder } from './session/slices.js';
import type { WindowRegistry } from './session/windowRegistry.js';
import type { WindowRequests } from './session/workers.js';
import { retryUntilHost } from './verifyApprovals.js';
import { visibleText } from './verifyCommand.js';

interface Program {
  id: string;
  /** `agent`: an agent that the user has connected in Event Horizon. */
  kind: 'login' | 'key' | 'agent';
  /** Of the kind `agent`. */
  agent?: ConnectedAgent;
  name: string;
  since: number;
  lastUsed: number | null;
  /** Of a key, which itself is not stored. */
  hash?: string;
}

/** Part of the shared state. */
export interface McpClientsState {
  programs: Program[];
  refused: Array<{ clientId: string; name: string; at: number }>;
  /** Sign-ins that the user has allowed and that have no tokens yet. */
  allowed: Array<{ signInId: string; name: string; at: number }>;
  /** False: new programs are refused without a question. */
  ask: boolean;
  /** Connected agents whose access the user has removed. */
  removedAgents?: ConnectedAgent[];
}

export const NO_MCP_CLIENTS: McpClientsState = { programs: [], refused: [], allowed: [], ask: true };

/** A row of the list that the user sees. */
export interface McpClientRow {
  id: string;
  kind: Program['kind'] | 'refused';
  name: string;
  since: number;
  lastUsed: number | null;
}

export interface SignInQuestion {
  signInId: string;
  clientId: string;
  name: string;
  redirectUri: string;
  /** The page in the browser shows the same one. */
  code: string;
}

/** `stop`: refuse, and do not ask about other programs either. */
export type SignInAnswer = 'allow' | 'refuse' | 'stop';

const ASK = 'mcpClients.ask';
const ANSWER = 'mcpClients.answer';
const FOCUS = 'mcpClients.focus';
export const CREATE_KEY = 'mcpClients.createKey';
export const AGENT_KEY = 'mcpClients.agentKey';
export const END_AGENT = 'mcpClients.endAgent';

/** How long a sign-in and the permission for it last. */
const SIGN_IN_MS = 10 * 60_000;
/** How long one request of the browser waits; the page then asks again. */
const WAIT_MS = 20_000;
/** A page that has not asked for this long is closed. Browsers slow down hidden pages. */
const GONE_MS = 70_000;
/** Sign-ins that wait at the same time. Only one question is open. */
const MAX_OPEN = 5;
/** After so many questions without permission, no new one appears until the first is SIGN_IN_MS old. */
const MAX_DENIED = 3;
const MAX_REFUSED = 50;
const MAX_NAME = 40;
/** The time of the last use changes the shared state, so it is not exact. */
const USE_MS = 60_000;
/** Without letters and digits that look alike. */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DAY_MS = 24 * 60 * 60_000;

const hashOf = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

/** The name that a program gives itself, without characters that could mislead. */
export function programName(name: string): string {
  const clean = name.replace(/[\p{C}\p{Z}]+/gu, ' ').replace(/["'`[\]]/g, '').trim();
  const chars = [...clean];
  return visibleText(chars.slice(0, MAX_NAME).join('').trim()) + (chars.length > MAX_NAME ? '...' : '');
}

/** The refresh tokens of a program that was not used for this long have ended. */
const isAlive = ({ kind, since, lastUsed }: Program): boolean =>
  kind !== 'login' || Date.now() - (lastUsed ?? since) < REFRESH_TTL_SECONDS * 1000 + DAY_MS;

export function listClients(state: StateHolder<McpClientsState>): McpClientRow[] {
  const { programs, refused } = state.get();
  return [
    ...programs.filter(isAlive).map(({ id, kind, name, since, lastUsed }) => ({ id, kind, name, since, lastUsed })),
    ...refused.map(({ clientId, name, at }) => ({ id: clientId, kind: 'refused' as const, name, since: at, lastUsed: null })),
  ];
}

/** Ends the access of a program at once, or forgets that it was refused. Returns the agent, if it was a connected one. */
export function removeClient(state: StateHolder<McpClientsState>, id: string): ConnectedAgent | null {
  const { programs, refused, removedAgents = [], ...rest } = state.get();
  const agent = programs.find((p) => p.id === id)?.agent ?? null;
  state.set({
    ...rest,
    programs: programs.filter((p) => p.id !== id),
    refused: refused.filter((r) => r.clientId !== id),
    removedAgents: agent ? [...removedAgents.filter((a) => a !== agent), agent] : removedAgents,
  });
  return agent;
}

/**
 * The key of a connected agent, which is the same at each call, so that the
 * settings of the agent stay as they are. It is computed and not stored. Null
 * if the user has removed the access and did not connect the agent again.
 */
export function agentKey(state: StateHolder<McpClientsState>, agent: ConnectedAgent, reason: AccessReason, secret: string): string | null {
  const keyOf = (id: string): string =>
    KEY_PREFIX + crypto.createHmac('sha256', secret).update(`mcp-agent\0${agent}\0${id}`).digest('base64url');
  const { programs, removedAgents = [], ...rest } = state.get();
  const known = programs.find((p) => p.agent === agent);
  if (known) {
    const key = keyOf(known.id);
    if (known.hash !== hashOf(key)) {
      // The secret was renewed.
      known.hash = hashOf(key);
      state.set({ ...rest, programs, removedAgents });
    }
    return key;
  }
  if (reason !== 'connect' && removedAgents.includes(agent)) return null;
  const id = crypto.randomUUID();
  const key = keyOf(id);
  state.set({
    ...rest,
    programs: [...programs.filter(isAlive), { id, kind: 'agent', agent, name: AGENT_NAMES[agent], since: Date.now(), lastUsed: null, hash: hashOf(key) }],
    removedAgents: removedAgents.filter((a) => a !== agent),
  });
  return key;
}

export function setAskAboutClients(state: StateHolder<McpClientsState>, ask: boolean): void {
  state.set({ ...state.get(), ask });
}

/** Returns the key, which cannot be read again. */
export function createKey(state: StateHolder<McpClientsState>, name: string): string {
  const key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  addProgram(state, { kind: 'key', name: programName(name) || 'Unnamed', hash: hashOf(key) });
  return key;
}

function addProgram(state: StateHolder<McpClientsState>, program: Pick<Program, 'kind' | 'name' | 'hash'>): string {
  const id = crypto.randomUUID();
  const { programs, ...rest } = state.get();
  state.set({ ...rest, programs: [...programs.filter(isAlive), { id, since: Date.now(), lastUsed: null, ...program }] });
  return id;
}

export interface McpClientsOptions {
  windowId: string;
  state: StateHolder<McpClientsState>;
  windows: Pick<WindowRegistry, 'all' | 'onChange'>;
  /** The functions of SharedSession that reach other windows. */
  requests: WindowRequests & { request(method: string, params?: unknown): Promise<unknown> };
  isHost(): boolean;
  /** Keeps others from computing the code of a sign-in. The same in all windows. */
  secret(): string;
  /** Shows the question in this window. Null if the user closes it. */
  ask(question: SignInQuestion): Promise<SignInAnswer | null>;
  /** The user has allowed a program that no longer waits. */
  tellLate(question: SignInQuestion): void;
  waitMs?: number;
  retryMs?: number;
}

/** A sign-in that waits for the user. */
interface Open {
  question: SignInQuestion;
  since: number;
  lastSeen: number;
  waiting: Set<(outcome: SignInOutcome) => void>;
}

const isPresent = ({ waiting, lastSeen }: Open): boolean => waiting.size > 0 || Date.now() - lastSeen < GONE_MS;

export class McpClients implements McpAccess {
  // ── Of the host ──
  /** Oldest first. */
  private readonly open = new Map<string, Open>();
  /** The question on the screen, and where it is. */
  private asked: { signInId: string; windowId: string } | null = null;
  /** Sign-ins without permission, with the time of the answer. */
  private readonly denied = new Map<string, number>();
  private focused: string | null = null;

  // ── Of this window ──
  /** Questions, until the host has the answer. */
  private readonly shown = new Set<string>();

  constructor(private readonly options: McpClientsOptions) {
    const { requests, windows, state } = options;
    requests.handleInWindow(ASK, (question) => this.show(question as SignInQuestion));
    requests.handle(ANSWER, (params) => {
      // The state of a new host is not complete before it is the host; the window tries again.
      if (!options.isHost()) throw new Error('This window is not the host yet');
      const { question, answer } = params as { question: SignInQuestion; answer: SignInAnswer | 'closed' };
      return this.take(question, answer);
    });
    requests.handle(FOCUS, (_params, windowId) => { this.focused = windowId; });
    requests.handle(CREATE_KEY, (name) => createKey(state, String(name)));
    requests.handle(AGENT_KEY, (params) => {
      if (!options.isHost()) throw new Error('This window is not the host yet');
      const { agent, reason } = params as { agent: ConnectedAgent; reason: AccessReason };
      if (!Object.hasOwn(AGENT_NAMES, agent)) throw new Error('Unknown agent');
      return agentKey(state, agent, reason, options.secret());
    });
    requests.handle(END_AGENT, (agent) => {
      const program = state.get().programs.find((p) => p.agent !== undefined && p.agent === agent);
      if (program) removeClient(state, program.id);
    });
    windows.onChange(() => {
      if (!this.asked || this.isOpen(this.asked.windowId)) return;
      // The question has gone with its window.
      this.asked = null;
      this.askNext();
    });
  }

  // ── Host ──

  /**
   * Answers the first request of a sign-in at once, so that the browser shows
   * what to do. Later requests of its page wait for the user.
   */
  async signIn(request: SignInRequest): Promise<SignInResult> {
    const { clientId, redirectUri, codeChallenge } = request;
    // The permission is for this one sign-in: only the program that made the challenge can use its code.
    const signInId = hashOf(JSON.stringify([clientId, redirectUri, codeChallenge, request.state]));
    const question = { signInId, clientId, redirectUri, name: programName(request.name), code: this.codeOf(signInId) };
    const outcome = this.decided(question) ?? await this.decide(question);
    return { outcome, signInId, name: question.name, code: question.code };
  }

  redeem(signInId: string): string | null {
    const { state } = this.options;
    const { allowed, ...rest } = state.get();
    const found = allowed.find((a) => a.signInId === signInId);
    if (!found) return null;
    state.set({ ...rest, allowed: allowed.filter((a) => a !== found) });
    return addProgram(state, { kind: 'login', name: found.name });
  }

  use(programId: string): boolean {
    return this.touch((p) => p.kind === 'login' && p.id === programId);
  }

  useKey(key: string): boolean {
    const hash = hashOf(key);
    return this.touch((p) => p.hash === hash);
  }

  /** Call it when this window is no longer the host. */
  reset(): void {
    this.open.clear();
    this.denied.clear();
    this.asked = null;
  }

  private touch(isIt: (program: Program) => boolean): boolean {
    const { programs, ...rest } = this.options.state.get();
    const program = programs.find(isIt);
    if (!program) return false;
    if (Date.now() - (program.lastUsed ?? 0) >= USE_MS) {
      program.lastUsed = Date.now();
      this.options.state.set({ ...rest, programs });
    }
    return true;
  }

  private codeOf(signInId: string): string {
    const bytes = crypto.createHmac('sha256', this.options.secret()).update(signInId).digest();
    return [...bytes.subarray(0, 4)].map((byte) => CODE_CHARS[byte % CODE_CHARS.length]).join('');
  }

  private decided({ signInId, clientId }: SignInQuestion): SignInOutcome | null {
    const { allowed, refused, ask } = this.options.state.get();
    if (allowed.some((a) => a.signInId === signInId && Date.now() - a.at < SIGN_IN_MS)) return 'allowed';
    for (const [id, at] of this.denied) if (Date.now() - at >= SIGN_IN_MS) this.denied.delete(id);
    if (this.denied.has(signInId)) return 'denied';
    if (refused.some((r) => r.clientId === clientId)) return 'refused';
    return ask ? null : 'off';
  }

  private decide(question: SignInQuestion): Promise<SignInOutcome> | SignInOutcome {
    const { signInId } = question;
    const now = Date.now();
    const known = this.open.get(signInId);
    if (!known) {
      this.forgetGone();
      if (this.open.size >= MAX_OPEN || this.denied.size >= MAX_DENIED) return 'busy';
      this.open.set(signInId, { question, since: now, lastSeen: now, waiting: new Set() });
      this.askNext();
      return 'waiting';
    }
    if (now - known.since >= SIGN_IN_MS) {
      if (this.asked?.signInId !== signInId) this.open.delete(signInId);
      return 'late';
    }
    return new Promise((resolve) => {
      const done = (outcome: SignInOutcome): void => {
        clearTimeout(timer);
        known.waiting.delete(done);
        known.lastSeen = Date.now();
        resolve(outcome);
      };
      const timer = setTimeout(() => done('waiting'), this.options.waitMs ?? WAIT_MS);
      known.waiting.add(done);
    });
  }

  private forgetGone(): void {
    for (const [id, open] of this.open) {
      if (id !== this.asked?.signInId && !isPresent(open)) this.open.delete(id);
    }
  }

  private isOpen(windowId: string | null): windowId is string {
    return this.options.windows.all().some((window) => window.windowId === windowId);
  }

  /** Shows the oldest question, if none is on the screen. */
  private askNext(): void {
    if (this.asked) return;
    this.forgetGone();
    const [next] = this.open.values();
    if (!next) return;
    const { windowId: own, requests } = this.options;
    const { question } = next;
    const askIn = (windowId: string): Promise<unknown> => {
      this.asked = { signInId: question.signInId, windowId };
      return requests.requestWindow(windowId, ASK, question);
    };
    const first = this.isOpen(this.focused) ? this.focused : own;
    void askIn(first)
      .catch((err: unknown) => {
        // Its window may have closed, and then the question is already somewhere else.
        if (first === own || this.asked?.signInId !== question.signInId || this.asked.windowId !== first) throw err;
        return askIn(own);
      })
      .catch((err: unknown) => {
        console.warn('[Event Horizon] Could not ask about a program:', err);
        if (this.asked?.signInId === question.signInId && this.asked.windowId === own) this.take(question, 'closed');
      });
  }

  /** Returns whether a permission came too late. */
  private take({ signInId, clientId, name }: SignInQuestion, answer: SignInAnswer | 'closed'): { late: boolean } {
    const { state } = this.options;
    const { allowed, refused, ...rest } = state.get();
    const at = Date.now();
    if (answer === 'allow') {
      const others = allowed.filter((a) => a.signInId !== signInId && at - a.at < SIGN_IN_MS);
      state.set({ ...rest, refused, allowed: [...others, { signInId, name, at }] });
    } else {
      this.denied.set(signInId, at);
      if (answer === 'refuse') {
        state.set({ ...rest, allowed, refused: [...refused.filter((r) => r.clientId !== clientId), { clientId, name, at }].slice(-MAX_REFUSED) });
      } else if (answer === 'stop') {
        setAskAboutClients(state, false);
      }
    }

    const open = this.open.get(signInId);
    const late = answer === 'allow' && open !== undefined && !isPresent(open);
    this.end(signInId, answer === 'allow' ? 'allowed' : 'denied');
    if (answer === 'stop') for (const id of [...this.open.keys()]) this.end(id, 'off');
    if (this.asked?.signInId === signInId) this.asked = null;
    this.askNext();
    return { late };
  }

  private end(signInId: string, outcome: SignInOutcome): void {
    const open = this.open.get(signInId);
    this.open.delete(signInId);
    for (const done of [...open?.waiting ?? []]) done(outcome);
  }

  // ── Any window ──

  /** The user has just used this window. */
  noteFocus(): void {
    this.options.requests.request(FOCUS).catch(() => { /* there is no host now */ });
  }

  /** Returns at once; the answer goes to whichever window is the host then. */
  private show(question: SignInQuestion): void {
    const { ask, requests, retryMs, tellLate } = this.options;
    if (this.shown.has(question.signInId)) return;
    this.shown.add(question.signInId);
    void ask(question)
      .catch((err: unknown) => {
        console.warn('[Event Horizon] Could not ask about a program:', err);
        return null;
      })
      .then((answer) => retryUntilHost(() => requests.request(ANSWER, { question, answer: answer ?? 'closed' }), answer !== null, retryMs))
      .then((result) => { if ((result as { late?: boolean } | undefined)?.late) tellLate(question); })
      .finally(() => this.shown.delete(question.signInId));
  }
}
