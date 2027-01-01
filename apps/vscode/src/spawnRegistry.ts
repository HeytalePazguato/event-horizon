/**
 * Spawn Registry — manages spawning AI agents in VS Code terminals.
 * Supports Claude Code, OpenCode, and Cursor via pluggable backends.
 *
 * Agents start without a shell (see programs.ts). A prompt goes through
 * standard input where the CLI reads it there, and is else the last argument.
 */

import * as vscode from 'vscode';
import * as cp from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launch, launchInTerminal, resolveCommand, safeSearchEnv, type ResolvedCommand } from './programs.js';
import { WORKER_HEADER, workerKey } from './mcpOAuth.js';
import { isInside, realPath, sameRoot } from './projectRoot.js';

// ── Interfaces ─────────────────────────────────────────────────────────────

export interface SpawnOpts {
  prompt: string;
  role?: string;
  cwd?: string;
  model?: string;
  planId?: string;
  taskId?: string;
  /** When 'worktree', create a git worktree before spawning and set cwd to it. */
  isolation?: 'none' | 'worktree';
  /**
   * Interactive mode: spawn without `-p` so the user can type follow-up prompts
   * and the agent responds. Default false — batch mode via `-p` is correct for
   * orchestrated work.
   */
  interactive?: boolean;
  /** The agent that asked for the worker. */
  spawnedBy?: string;
  /** Set by the registry. */
  request?: SpawnRequest;
}

/** Names one request for a worker, so that repeating it does not start a second one. */
export interface SpawnRequest {
  id: string;
  /** Equal for equal requests of one agent. */
  key: string;
}

export interface SpawnResult {
  agentId: string;
  type: string;
  status: 'spawned' | 'unavailable' | 'error';
  message: string;
  terminalName?: string;
  pid?: number;
}

export interface SpawnBackend {
  type: string;
  spawn(opts: SpawnOpts): Promise<SpawnResult>;
  stop(agentId: string): Promise<void>;
  resume?(agentId: string, sessionId: string, prompt: string): Promise<SpawnResult>;
  isAvailable(): Promise<boolean>;
  /** Why it is not available and what to do. */
  whyUnavailable?(): string;
}

/** Why a spawned agent left the registry. */
export type SpawnExitReason = 'process-exit' | 'terminal-closed' | 'window-closed';

/** `sessions` are the linked session UUIDs, under which the worker may have reported itself. */
export type SpawnExitListener = (agentId: string, info: SpawnedAgentInfo, reason: SpawnExitReason, sessions: string[]) => void;

export interface SpawnedAgentInfo {
  type: string;
  terminalName: string;
  /** Missing, like `process`, when the worker runs in another window. */
  terminal?: vscode.Terminal;
  role: string;
  taskId: string;
  spawnedAt: number;
  /** Underlying child process (when spawned via spawnWithTerminal). Used for real SIGTERM/SIGKILL. */
  process?: cp.ChildProcess;
  pid?: number;
  /** True when spawned in interactive REPL mode — excluded from the silence watchdog. */
  interactive?: boolean;
  /** Window with the terminal. */
  windowId?: string;
  /** When that window left the session; it may still return. */
  windowLeftAt?: number;
  cwd?: string;
  planId?: string;
  spawnedBy?: string;
  /** Present until the agent that sent it has surely got the answer. */
  request?: SpawnRequest;
}

/** The part of a spawn record that other windows can use. */
export type SharedSpawnInfo = Omit<SpawnedAgentInfo, 'terminal' | 'process'>;

/** What runs in one window. */
export interface WorkerReport {
  workers: Array<[string, SharedSpawnInfo]>;
  /** Requests whose terminal is not open yet. */
  opening: SpawnRequest[];
}

export interface StopResult {
  stopped: boolean;
  message: string;
}

/** What is known about a session that may be a worker. */
export interface SessionHints {
  type?: string;
  cwd?: string;
  planId?: string;
  taskId?: string;
}

/** The windows of the shared session. Each worker runs in one of them, and the host keeps the list. */
export interface WorkerWindows {
  /** This window. */
  readonly windowId: string;
  /** This window keeps the list of all workers. */
  readonly keepsList: boolean;
  /** Tells the window that keeps the list what runs here. */
  report(): void;
  /** The window for a worker in this folder. */
  windowFor(cwd: string | undefined): Promise<string>;
  /** An equal request that an earlier host may have left without an answer. */
  takeUnanswered(key: string): { windowId: string; id: string } | null;
  open(windowId: string, type: string, opts: SpawnOpts): Promise<SpawnResult>;
  stop(windowId: string, agentId: string): Promise<StopResult>;
  show(windowId: string, agentId: string, preserveFocus: boolean): Promise<boolean>;
}

export interface SpawnRegistryState {
  agents: Array<[string, SharedSpawnInfo]>;
  /** Session UUID → spawn ID. */
  sessionToSpawn: Array<[string, string]>;
  /** The sessions among them whose link is more than a guess. */
  confirmedSessions?: string[];
}

function withoutHandles(info: SpawnedAgentInfo): SharedSpawnInfo {
  const shared = { ...info };
  delete shared.terminal;
  delete shared.process;
  return shared;
}

function requestKey(type: string, opts: SpawnOpts): string {
  const { prompt, role, cwd, model, planId, taskId, isolation, interactive, spawnedBy } = opts;
  const fields = [type, prompt, role, cwd, model, planId, taskId, isolation, interactive, spawnedBy];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** What a spawn record takes over from the options. */
function originOf({ planId, spawnedBy, request }: SpawnOpts, cwd: string | undefined): Partial<SpawnedAgentInfo> {
  return { ...(cwd && { cwd }), ...(planId && { planId }), ...(spawnedBy && { spawnedBy }), ...(request && { request }) };
}

/** The editor closes the terminal because its window closes. */
function endsWithWindow(terminal: vscode.Terminal | undefined): boolean {
  const status = terminal?.exitStatus;
  return status !== undefined && status.reason === vscode.TerminalExitReason.Shutdown;
}

function overlap(a: string, b: string): boolean {
  const [x, y] = [realPath(a), realPath(b)];
  return sameRoot(x, y) || isInside(x, y) || isInside(y, x);
}

// ── Command lines ───────────────────────────────────────────────────────────

/** Names such as `opus`, `claude-opus-4-6[1m]`, `anthropic/claude-sonnet-4` or a Bedrock ARN. */
const MODEL = /^[a-z0-9][\w.:/@[\]-]{0,199}$/i;

/** How one CLI is called. */
export interface CliCall {
  /** Never contains the prompt, so it can be logged. */
  args: string[];
  prompt: string;
  /** `stdin`: the CLI reads the prompt there. `argument`: it comes last on the command line. */
  promptVia: 'stdin' | 'argument';
}

/**
 * A prompt that a CLI cannot take for one of its commands, such as `update`.
 * Only those get a space in front, which changes nothing for the agent.
 */
function asText(prompt: string): string {
  return /^[\w-]+$/.test(prompt) ? ` ${prompt}` : prompt;
}

function argvOf({ args, prompt, promptVia }: CliCall): string[] {
  return promptVia === 'argument' ? [...args, prompt] : args;
}

// ── Stream-JSON failure parsing ─────────────────────────────────────────────

interface StreamJsonFailure {
  authFailed: boolean;
  errorMessage: string | null;
  apiStatus: number | null;
}

/**
 * Parse the tail of a Claude Code stream-json stdout for common failure modes.
 * Returns structured info so callers can show actionable notifications.
 */
function parseStreamJsonFailure(stdoutTail: string): StreamJsonFailure {
  const result: StreamJsonFailure = { authFailed: false, errorMessage: null, apiStatus: null };
  // Each line is a JSON object — scan for error indicators
  for (const line of stdoutTail.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.error === 'authentication_failed' || obj.api_error_status === 401) {
        result.authFailed = true;
      }
      if (obj.type === 'result' && obj.is_error) {
        result.errorMessage = obj.result ?? null;
        result.apiStatus = obj.api_error_status ?? null;
      }
    } catch { /* not valid JSON, skip */ }
  }
  return result;
}

// ── Spawn diagnostics output channel ────────────────────────────────────────

let _agentOutputChannel: vscode.OutputChannel | null = null;
function agentOutputChannel(): vscode.OutputChannel {
  if (!_agentOutputChannel) {
    _agentOutputChannel = vscode.window.createOutputChannel('Event Horizon — Agents');
  }
  return _agentOutputChannel;
}

/** Replaces a prompt in the output of a CLI, also single lines of it and its JSON form. */
function withoutPrompt(text: string, prompt: string): string {
  const forms = [prompt, ...prompt.split(/\r?\n/)].map((part) => part.trim()).filter((part) => part.length >= 8);
  const parts = forms.flatMap((part) => [part, JSON.stringify(part).slice(1, -1)]).sort((a, b) => b.length - a.length);
  return parts.reduce((rest, part) => rest.split(part).join('<prompt>'), text);
}

function logSpawn(agentId: string, resolved: ResolvedCommand, { args, prompt, promptVia }: CliCall, cwd: string | undefined): void {
  const ch = agentOutputChannel();
  ch.appendLine(`[${new Date().toISOString()}] spawn ${agentId}`);
  ch.appendLine(`  fullPath: ${resolved.fullPath}`);
  if (resolved.bin !== resolved.fullPath) ch.appendLine(`  starts: ${JSON.stringify([resolved.bin, ...resolved.prefix])}`);
  ch.appendLine(`  args: ${JSON.stringify(args)}`);
  ch.appendLine(`  prompt: ${prompt.length} characters, as ${promptVia === 'stdin' ? 'standard input' : 'last argument'}`);
  ch.appendLine(`  cwd: ${cwd ?? '(undefined)'}`);
}

// ── Helper: spawn a child process wired to a VS Code pseudoterminal ─────────

export interface SpawnedTerminalHandle {
  terminal: vscode.Terminal;
  process: cp.ChildProcess;
  pid?: number;
  /** Returns the last ≤8 KB of stdout captured from the child process. */
  getStdoutTail(): string;
}

/**
 * Starts a CLI without a shell and shows its output in a VS Code terminal via a
 * Pseudoterminal. Returns the terminal AND the ChildProcess so the spawn registry
 * can kill the real PID (not just dispose the terminal).
 *
 * stderr is duplicated to the `Event Horizon — Agents` output channel, without
 * the prompt, so a terminal that dies instantly still leaves a debuggable trail.
 */
export function spawnWithTerminal(
  resolved: ResolvedCommand,
  call: CliCall,
  opts: {
    cwd?: string;
    env: Record<string, string>;
    name: string;
    agentId?: string;
    onExit?: (code: number | null) => void;
  },
): SpawnedTerminalHandle {
  const { bin, args, verbatimArgs } = launch(resolved, argvOf(call));
  const writeEmitter = new vscode.EventEmitter<string>();
  const closeEmitter = new vscode.EventEmitter<number | void>();
  const ch = agentOutputChannel();
  const logPrefix = opts.agentId ? `[${opts.agentId}]` : `[${opts.name}]`;

  const child = cp.spawn(bin, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...resolved.env, ...opts.env },
    shell: false,
    windowsHide: true,
    ...(verbatimArgs ? { windowsVerbatimArguments: true } : {}),
  });

  // A CLI that ends early does not read all of it; its exit tells more.
  child.stdin?.on('error', () => { /* see above */ });
  // Always closed, because some CLIs wait for more otherwise.
  child.stdin?.end(call.promptVia === 'stdin' ? call.prompt : undefined);

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  const toTerm = (buf: Buffer | string): string => {
    // VS Code pseudoterminal expects \r\n line endings
    const s = typeof buf === 'string' ? buf : buf.toString('utf8');
    return s.replace(/\r?\n/g, '\r\n');
  };

  // Buffer the tail of stdout so we can dump it to the output channel on failure.
  // Stream-json CLIs (Claude Code) send errors to stdout, not stderr — without
  // this, a fast-failing process leaves zero diagnostics because the pseudoterminal
  // is disposed before the user can read it.
  const TAIL_LIMIT = 8192;
  let stdoutTail = '';
  let tailIsCut = false;
  // Only whole lines are logged, so that no part of a prompt is missed.
  let stderrRest = '';
  const logStderr = (text: string): void => {
    if (text) ch.append(`${logPrefix} stderr: ${withoutPrompt(text, call.prompt)}`);
  };

  child.stdout?.on('data', (d) => {
    writeEmitter.fire(toTerm(d));
    const chunk = typeof d === 'string' ? d : d.toString('utf8');
    stdoutTail += chunk;
    if (stdoutTail.length > TAIL_LIMIT) {
      tailIsCut = true;
      stdoutTail = stdoutTail.slice(-TAIL_LIMIT);
    }
  });
  child.stderr?.on('data', (d) => {
    writeEmitter.fire(toTerm(d));
    // Mirror stderr to the output channel — survives terminal disposal
    stderrRest += typeof d === 'string' ? d : d.toString('utf8');
    const end = stderrRest.lastIndexOf('\n') + 1;
    logStderr(stderrRest.slice(0, end));
    stderrRest = stderrRest.slice(end);
  });
  child.stderr?.on('end', () => {
    logStderr(stderrRest && `${stderrRest}\n`);
    stderrRest = '';
  });

  child.on('error', (err) => {
    const msg = `[spawn error] ${err.message}`;
    writeEmitter.fire(`\r\n\u001b[31m${msg}\u001b[0m\r\n`);
    ch.appendLine(`${logPrefix} ${msg}`);
  });

  child.on('exit', (code) => {
    writeEmitter.fire(`\r\n\u001b[90m[process exited with code ${code ?? 'null'}]\u001b[0m\r\n`);
    ch.appendLine(`${logPrefix} process exited with code ${code ?? 'null'}`);
    // On non-zero exit, dump the last chunk of stdout to the output channel.
    // This is the only way to capture stream-json errors from fast-failing agents.
    const tail = tailIsCut ? stdoutTail.slice(stdoutTail.indexOf('\n') + 1 || stdoutTail.length) : stdoutTail;
    if (code !== 0 && tail.length > 0) {
      ch.appendLine(`${logPrefix} stdout (last ${tail.length} chars before exit):`);
      ch.append(withoutPrompt(tail, call.prompt));
      ch.appendLine('');
    }
    closeEmitter.fire(code ?? 0);
    opts.onExit?.(code);
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open: () => { /* nothing — data flows from child */ },
    close: () => {
      // User closed the terminal — kill the process so it doesn't linger
      if (!child.killed && child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    },
  };

  const terminal = vscode.window.createTerminal({ name: opts.name, pty });

  return { terminal, process: child, pid: child.pid, getStdoutTail: () => stdoutTail };
}

/**
 * Kill a child process gracefully (SIGTERM) and escalate to SIGKILL if it doesn't exit within 3s.
 * Resolves with `true` once the process is dead, `false` if we couldn't confirm termination.
 */
export async function killChildProcess(child: cp.ChildProcess, timeoutMs = 3000): Promise<boolean> {
  if (!child || child.exitCode !== null || child.killed) return true;

  return new Promise<boolean>((resolve) => {
    let resolved = false;
    const done = (ok: boolean) => {
      if (resolved) return;
      resolved = true;
      resolve(ok);
    };

    child.once('exit', () => done(true));

    try { child.kill('SIGTERM'); } catch { /* ignore */ }

    setTimeout(() => {
      if (child.exitCode === null && !child.killed) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, timeoutMs);

    // Hard deadline so we don't wait forever if neither signal is honored
    setTimeout(() => done(child.exitCode !== null || child.killed), timeoutMs + 500);
  });
}

// ── Spawn Registry ─────────────────────────────────────────────────────────

export class SpawnRegistry {
  private backends = new Map<string, SpawnBackend>();
  /** The workers of all windows, as the host knows them. */
  private spawnedAgents = new Map<string, SharedSpawnInfo>();
  /** The workers of this window. Separate, because the shared list can be older or newer than they are. */
  private local = new Map<string, SpawnedAgentInfo>();
  /** Requests that this window is carrying out, or whose worker still runs. */
  private opened = new Map<string, { request: SpawnRequest; result: Promise<SpawnResult> }>();
  private windows: WorkerWindows | null = null;
  /**
   * session UUID → spawn-time synthetic id. Populated when a worker's first
   * MCP call reaches us (usually `eh_heartbeat` or `eh_claim_task`), see `linkSession`.
   * Without this map, `eh_stop_agent` called with a session UUID (which is all
   * `eh_list_agents` returns) would miss every spawn entry.
   */
  private sessionToSpawn = new Map<string, string>();
  /** Sessions that named the task of their worker. All other links are guesses and give no rights. */
  private confirmed = new Set<string>();
  private disposables: vscode.Disposable[] = [];
  private changeListeners: Array<() => void> = [];
  /**
   * Called when a spawned agent exits (process exit or terminal closed).
   * The extension host feeds this to the AgentLifecycleManager as a death
   * signal; the manager's onTerminate is what emits `agent.terminate`.
   */
  private exitCallback: SpawnExitListener | null = null;

  constructor() {
    // Track terminal close events — also kill the process if the user closed
    // the terminal without stopping first. Pseudoterminal.close() already
    // sends SIGTERM, but this escalates to SIGKILL after the grace period.
    this.disposables.push(
      vscode.window.onDidCloseTerminal((terminal) => {
        for (const [agentId, info] of this.local) {
          if (info.terminal === terminal) {
            if (info.process && info.process.exitCode === null && !info.process.killed) {
              void killChildProcess(info.process).catch(() => { /* ignore */ });
            }
            this.finish(agentId, 'terminal-closed');
            break;
          }
        }
      }),
    );
  }

  /** Register a callback for when any spawned agent exits. */
  onAgentExit(cb: SpawnExitListener): void {
    this.exitCallback = cb;
  }

  /** Connects the registry to the other windows. Without them it keeps its own list. */
  setWindows(windows: WorkerWindows): void {
    this.windows = windows;
  }

  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChange(): void {
    for (const fn of this.changeListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  /**
   * All workers and session links as JSON-safe data. Backends and the default
   * isolation are left out: every window sets them from its own settings.
   */
  serialize(): SpawnRegistryState {
    return {
      agents: [...this.spawnedAgents].map(([agentId, info]) => [agentId, withoutHandles(info)]),
      sessionToSpawn: [...this.sessionToSpawn],
      confirmedSessions: [...this.confirmed],
    };
  }

  /**
   * Replace all workers and session links. Does not fire onChange. What runs in
   * this window stays known here, also when the data lacks it.
   */
  restore(data: Partial<SpawnRegistryState> | null | undefined): void {
    this.spawnedAgents = new Map((data?.agents ?? []).map(([agentId, info]) => [agentId, withoutHandles(info)]));
    this.sessionToSpawn = new Map(data?.sessionToSpawn ?? []);
    this.confirmed = new Set(data?.confirmedSessions ?? []);
  }

  // ── The shared list ──

  /** Adds a worker to the list, or replaces what the list says about it. */
  adopt(agentId: string, info: SharedSpawnInfo): void {
    const before = this.spawnedAgents.get(agentId);
    const next = withoutHandles(info);
    this.spawnedAgents.set(agentId, next);
    if (JSON.stringify(before) !== JSON.stringify(next)) this.notifyChange();
  }

  /** Takes a worker off the list, wherever it ran. Its worktree goes to the next worker of the task. */
  end(agentId: string, reason: SpawnExitReason): void {
    const info = this.getSpawnedAgent(agentId);
    if (!info || !this.spawnedAgents.delete(agentId)) return;
    const sessions = [...this.sessionToSpawn].filter(([, spawnId]) => spawnId === agentId).map(([sessionId]) => sessionId);
    for (const sessionId of sessions) this.unlink(sessionId);
    this.worktreeManager?.release(agentId);
    this.notifyChange();
    this.exitCallback?.(agentId, info, reason, sessions);
  }

  /** What runs in this window. */
  localReport(): WorkerReport {
    const workers = [...this.local].map(([agentId, info]): [string, SharedSpawnInfo] => [agentId, withoutHandles(info)]);
    const running = new Set(workers.map(([, info]) => info.request?.id));
    return { workers, opening: [...this.opened.values()].map((o) => o.request).filter((request) => !running.has(request.id)) };
  }

  private get keepsList(): boolean {
    return this.windows?.keepsList ?? true;
  }

  /** A worker of this window has ended. */
  private finish(agentId: string, reason: SpawnExitReason): void {
    const info = this.local.get(agentId);
    // The others treat it like every worker of a closed window, whose tasks they release.
    if (endsWithWindow(info?.terminal)) return;
    if (info?.request) this.opened.delete(info.request.id);
    if (this.keepsList) this.end(agentId, reason);
    this.local.delete(agentId);
    if (!this.keepsList) this.windows?.report();
  }

  /** Map of agentId → role for every currently spawned agent. */
  getAgentRoleMap(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [agentId, info] of this.spawnedAgents) {
      if (info.role) result[agentId] = info.role;
    }
    return result;
  }

  register(backend: SpawnBackend): void {
    this.backends.set(backend.type, backend);
  }

  /** Worktree manager reference — set externally by eventServer initMcpServer. */
  worktreeManager?: import('./worktreeManager.js').WorktreeManager;

  /** Default isolation mode — controlled by VS Code setting. */
  private defaultIsolation: 'none' | 'worktree' = 'none';

  setDefaultIsolation(mode: 'none' | 'worktree'): void {
    this.defaultIsolation = mode;
  }

  getDefaultIsolation(): 'none' | 'worktree' {
    return this.defaultIsolation;
  }

  /** Starts a worker in the window of its folder. Call it where the list is kept. */
  async spawn(type: string, opts: SpawnOpts): Promise<SpawnResult> {
    if (!this.backends.has(type)) return this.noBackend(type);
    const refusal = this.badModel(type, opts);
    if (refusal) return refusal;
    const { windows } = this;
    const key = requestKey(type, opts);
    const earlier = windows?.takeUnanswered(key);
    if (earlier) return windows!.open(earlier.windowId, type, { ...opts, request: { id: earlier.id, key } });

    opts = { ...opts, request: { id: randomUUID(), key } };
    const windowId = await windows?.windowFor(opts.cwd);
    const open = (o: SpawnOpts): Promise<SpawnResult> => (windowId === undefined ? this.open(type, o) : windows!.open(windowId, type, o));

    const cwd = opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const isolation = opts.isolation ?? this.defaultIsolation;
    const { taskId, planId } = opts;
    if (isolation !== 'worktree' || !taskId || !cwd || !this.worktreeManager) return open(opts);
    return this.spawnInWorktree(type, { ...opts, cwd, taskId, planId }, open);
  }

  private async spawnInWorktree(
    type: string,
    opts: SpawnOpts & { cwd: string; taskId: string },
    open: (opts: SpawnOpts) => Promise<SpawnResult>,
  ): Promise<SpawnResult> {
    const worktrees = this.worktreeManager!;
    const { cwd, taskId } = opts;
    // The worker gets its ID only when it starts.
    const owner = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let worktree: { path: string; reused: boolean };
    try {
      worktree = await worktrees.create(owner, taskId, cwd, opts.planId);
    } catch (err) {
      const result = await open(opts);
      const [reason] = (err instanceof Error ? err.message : String(err)).trim().split('\n').slice(-1);
      return { ...result, message: `${result.message}. It has no worktree of its own: ${reason}` };
    }
    const result = await open({ ...opts, cwd: worktree.path });
    if (result.status === 'spawned') worktrees.assign(owner, taskId, result.agentId);
    if (result.status === 'unavailable' && !worktree.reused) await worktrees.remove(owner, taskId, cwd);
    // Also when the worker has ended meanwhile.
    else if (!this.spawnedAgents.has(result.agentId)) worktrees.release(result.status === 'spawned' ? result.agentId : owner);
    return result;
  }

  /** Opens the terminal of a worker in this window. The same request again gets the same worker. */
  open(type: string, opts: SpawnOpts): Promise<SpawnResult> {
    const { request } = opts;
    const known = request && this.opened.get(request.id);
    if (known) return known.result;
    const result = this.start(type, opts);
    if (!request) return result;
    this.opened.set(request.id, { request, result });
    const forgetUnlessRunning = (agentId?: string): void => {
      if (!agentId || !this.local.has(agentId)) this.opened.delete(request.id);
    };
    result.then((r) => forgetUnlessRunning(r.agentId), () => forgetUnlessRunning());
    return result;
  }

  private async start(type: string, opts: SpawnOpts): Promise<SpawnResult> {
    const backend = this.backends.get(type);
    if (!backend) return this.noBackend(type);
    const refusal = this.badModel(type, opts);
    if (refusal) return refusal;
    if (!(await backend.isAvailable())) {
      return { agentId: '', type, status: 'unavailable', message: backend.whyUnavailable?.() ?? `${type} CLI is not available in PATH` };
    }
    if (opts.cwd && !fs.existsSync(opts.cwd)) {
      return { agentId: '', type, status: 'error', message: `The folder does not exist: ${opts.cwd}` };
    }
    try {
      return await backend.spawn(opts);
    } catch (err) {
      return { agentId: '', type, status: 'error', message: err instanceof Error ? err.message : String(err) };
    }
  }

  private badModel(type: string, { model }: SpawnOpts): SpawnResult | null {
    if (!model || MODEL.test(model)) return null;
    return { agentId: '', type, status: 'error', message: `Not a model name: ${JSON.stringify(model).slice(0, 100)}` };
  }

  private noBackend(type: string): SpawnResult {
    return { agentId: '', type, status: 'error', message: `No backend registered for type: ${type}` };
  }

  /**
   * Link a session UUID (the id that workers register with over MCP) to a
   * spawn-time synthetic id. Call this from MCP handlers that see worker-side
   * calls (eh_heartbeat, eh_claim_task). A session that names the task of a
   * worker is that worker. Without that, the most recent spawn of the same type
   * and folder is a guess: good enough to find its terminal, but it gives no
   * rights and makes way for the session that names the task.
   *
   * Returns the spawn id if linked, null otherwise.
   */
  linkSession(sessionId: string, hints: SessionHints = {}): string | null {
    if (this.spawnedAgents.has(sessionId)) return sessionId;
    const { type, cwd, planId, taskId } = hints;
    const linked = this.sessionToSpawn.get(sessionId);
    const knownType = type && type !== 'unknown' ? type : undefined;
    const taken = new Set([...this.sessionToSpawn].filter(([id]) => id !== sessionId && this.confirmed.has(id)).map(([, spawnId]) => spawnId));
    const forTask = [...this.spawnedAgents].filter(([spawnId, info]) => !!taskId && info.taskId === taskId
      && (!planId || !info.planId || info.planId === planId)
      && !taken.has(spawnId)
      && (!knownType || info.type === knownType)
      && (!cwd || !info.cwd || overlap(cwd, info.cwd))).map(([spawnId]) => spawnId);
    // Without a plan, equal task numbers of two plans do not tell which one is meant.
    const named = linked && forTask.includes(linked) ? linked : planId || forTask.length === 1 ? forTask[0] : undefined;
    if (named) {
      if (named === linked && this.confirmed.has(sessionId)) return linked;
      for (const [other, spawnId] of [...this.sessionToSpawn]) if (spawnId === named) this.unlink(other);
      this.sessionToSpawn.set(sessionId, named);
      this.confirmed.add(sessionId);
      this.notifyChange();
      return named;
    }
    if (linked || !knownType || !cwd) return linked ?? null;

    const linkedSpawns = new Set(this.sessionToSpawn.values());
    // An older spawn is likely not the same agent.
    const [guess] = [...this.spawnedAgents].filter(([spawnId, info]) => !linkedSpawns.has(spawnId)
      && info.type === knownType && !!info.cwd && overlap(cwd, info.cwd)
      && Date.now() - info.spawnedAt <= 5 * 60 * 1000).sort(([, a], [, b]) => b.spawnedAt - a.spawnedAt);
    if (!guess) return null;
    this.sessionToSpawn.set(sessionId, guess[0]);
    this.notifyChange();
    return guess[0];
  }

  private unlink(sessionId: string): void {
    this.sessionToSpawn.delete(sessionId);
    this.confirmed.delete(sessionId);
  }

  /** Lookup the spawn id for a given session UUID, if linked. */
  getSpawnIdForSession(sessionId: string): string | undefined {
    return this.sessionToSpawn.get(sessionId);
  }

  /** Stops a worker in whichever window it runs. */
  async stop(agentId: string, hints?: SessionHints): Promise<StopResult> {
    const spawnId = this.findSpawnId(agentId, hints);
    if (!spawnId) {
      // Try backends as a last resort
      for (const backend of this.backends.values()) {
        try {
          await backend.stop(agentId);
          return { stopped: true, message: `Agent ${agentId} stopped via backend` };
        } catch { /* continue */ }
      }
      return { stopped: false, message: `Agent ${agentId} not found in spawn registry (tried direct + fuzzy match). Close the terminal manually.` };
    }
    if (this.local.has(spawnId)) return this.stopHere(spawnId);
    const info = this.spawnedAgents.get(spawnId)!;
    if (this.windows?.keepsList && info.windowId) return this.windows.stop(info.windowId, spawnId);
    return { stopped: false, message: `Agent ${spawnId} runs in another VS Code window and cannot be stopped from this one. Close its terminal "${info.terminalName}" there.` };
  }

  /** The worker that `stop` would end. */
  findSpawnId(agentId: string, hints?: SessionHints): string | null {
    // The spawn-time synthetic id, or a session UUID (what eh_list_agents
    // returns), which the first heartbeat may not have linked yet.
    if (this.spawnedAgents.has(agentId) || this.local.has(agentId)) return agentId;
    const linked = this.spawnIdOf(agentId) ?? this.linkSession(agentId, hints);
    if (linked && this.spawnedAgents.has(linked)) return linked;
    // Substring match (rare but cheap).
    const wanted = agentId.toLowerCase();
    return [...this.spawnedAgents.keys()].find((id) => id.toLowerCase().includes(wanted) || wanted.includes(id.toLowerCase())) ?? null;
  }

  /** Stops a worker of this window. */
  async stopHere(agentId: string): Promise<StopResult> {
    const info = this.local.get(agentId);
    if (!info) return { stopped: false, message: `Agent ${agentId} has already ended.` };

    // Kill the real child process if we have one — terminal.dispose() alone
    // does NOT terminate the underlying CLI in non-pty mode, so `claude -p`
    // kept running and burned tokens.
    const processKilled = info.process ? await killChildProcess(info.process) : true;

    // Delegate to backend so it can do any backend-specific cleanup, then
    // dispose the terminal as a belt-and-suspenders fallback.
    try { await this.backends.get(info.type)?.stop(agentId); } catch { /* ignore */ }
    try { info.terminal?.dispose(); } catch { /* ignore */ }

    // The exit of the process may have done this already.
    if (this.local.has(agentId)) this.finish(agentId, 'terminal-closed');
    return {
      stopped: processKilled,
      message: processKilled
        ? `Agent ${agentId} stopped`
        : `Agent ${agentId} stopped (process may still be running — check tasklist/ps)`,
    };
  }

  /**
   * Kill spawned agents, all without `ids`. Used by orchestrators to abort a plan.
   * Returns a summary of which agents were killed and which may still be running.
   */
  async stopAll(ids = [...this.spawnedAgents.keys()]): Promise<{ stopped: number; total: number; ids: string[]; stubborn: string[] }> {
    const results = await Promise.all(ids.map((id) => this.stop(id).then((r) => r.stopped, () => false)));
    const stubborn = ids.filter((_, i) => !results[i]);
    return { stopped: ids.length - stubborn.length, total: ids.length, ids, stubborn };
  }

  async getAvailableTypes(): Promise<string[]> {
    const available: string[] = [];
    for (const backend of this.backends.values()) {
      if (await backend.isAvailable()) {
        available.push(backend.type);
      }
    }
    return available;
  }

  /** The workers of all windows. */
  getSpawnedAgents(): Map<string, SpawnedAgentInfo> {
    return new Map([...this.spawnedAgents.keys()].map((id) => [id, this.getSpawnedAgent(id)!]));
  }

  getSpawnedAgent(agentId: string): SpawnedAgentInfo | undefined {
    const shared = this.spawnedAgents.get(agentId);
    const local = this.local.get(agentId);
    if (!shared || !local) return shared ?? local;
    return {
      ...shared,
      ...(local.terminal && { terminal: local.terminal }),
      ...(local.process && { process: local.process }),
    };
  }

  /** The spawn ID for a spawn ID or a linked session UUID. */
  private spawnIdOf(agentId: string): string | undefined {
    return this.spawnedAgents.has(agentId) || this.local.has(agentId) ? agentId : this.sessionToSpawn.get(agentId);
  }

  /** Spawn record for a spawn id or a linked session UUID. Rights need `confirmedOnly`, because a link can be a guess. */
  findRecord(agentId: string, confirmedOnly = false): SpawnedAgentInfo | undefined {
    if (confirmedOnly && this.sessionToSpawn.has(agentId) && !this.confirmed.has(agentId)) return undefined;
    const spawnId = this.spawnIdOf(agentId);
    return spawnId ? this.getSpawnedAgent(spawnId) : undefined;
  }

  /**
   * True while EH holds a live spawn for this agent. Records are dropped on
   * process exit / terminal close, so a record without a child process
   * (terminal-hosted interactive spawn) counts as alive.
   */
  isProcessAlive(agentId: string): boolean {
    const info = this.findRecord(agentId);
    if (!info) return false;
    if (!info.process) return true;
    return info.process.exitCode === null && !info.process.killed;
  }

  /** True only for agents EH spawned in batch (non-interactive) mode. */
  isSpawnedNonInteractive(agentId: string): boolean {
    const info = this.findRecord(agentId);
    return !!info && !info.interactive;
  }

  /** A worker has started in this window. */
  trackAgent(agentId: string, info: SpawnedAgentInfo): void {
    this.local.set(agentId, { ...info });
    if (!this.keepsList) this.windows!.report();
    else this.adopt(agentId, this.windows ? { ...info, windowId: this.windows.windowId } : info);
  }

  /** Remove an agent from the registry (used by natural-exit handlers). */
  untrackAgent(agentId: string): void {
    this.finish(agentId, 'process-exit');
  }

  /** Terminal of a worker of this window. */
  getTerminal(agentId: string): vscode.Terminal | undefined {
    return this.local.get(agentId)?.terminal;
  }

  /** Terminal in this window: that of a spawned agent, else one whose name contains the ID. */
  findTerminalForAgent(agentId: string): vscode.Terminal | undefined {
    return this.findRecord(agentId)?.terminal
      ?? vscode.window.terminals.find((terminal) => terminal.name.includes(agentId));
  }

  showHere(agentId: string, preserveFocus = false): boolean {
    const terminal = this.findTerminalForAgent(agentId);
    terminal?.show(preserveFocus);
    return terminal !== undefined;
  }

  /** Shows the terminal of an agent in the window that has it. Returns the ID of that window, or null without a terminal. */
  async showTerminal(agentId: string, preserveFocus = false): Promise<string | null> {
    if (this.showHere(agentId, preserveFocus)) return this.windows?.windowId ?? '';
    const spawnId = this.spawnIdOf(agentId);
    const windowId = spawnId && this.spawnedAgents.get(spawnId)?.windowId;
    if (!windowId || !this.windows?.keepsList || windowId === this.windows.windowId) return null;
    return (await this.windows.show(windowId, spawnId, preserveFocus)) ? windowId : null;
  }

  /** Ends the workers of this window too, because nobody could stop them any more. */
  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    for (const { process: child } of this.local.values()) {
      try { if (child?.exitCode === null) child.kill('SIGTERM'); } catch { /* already gone */ }
    }
  }
}

// ── What all spawners share ────────────────────────────────────────────────

/** Variables for an agent, without those that it inherits. */
function agentEnv(agentId: string, serverPort: number, token: string | null, { planId, taskId }: Partial<SpawnOpts> = {}): Record<string, string> {
  return {
    EH_AGENT_ID: agentId,
    EH_API_URL: `http://127.0.0.1:${serverPort}`,
    // The MCP entries of the CLIs name the second one, so a worker needs no sign-in.
    ...(token && { EH_AUTH_TOKEN: token, EH_WORKER_KEY: workerKey(agentId, token) }),
    ...(planId && { EH_PLAN_ID: planId }),
    ...(taskId && { EH_TASK_ID: taskId }),
    ...safeSearchEnv(),
  };
}

function workingFolder(opts: SpawnOpts): string | undefined {
  return opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// ── Claude Code Spawner ────────────────────────────────────────────────────

/**
 * A file, because cmd.exe could not pass on its text. It names the variables
 * and contains no secret, so all workers share it.
 */
function claudeMcpConfig(): string {
  const file = path.join(os.homedir(), '.event-horizon', 'claude-worker-mcp.json');
  const entry = { type: 'http', url: '${EH_API_URL}/mcp', headers: { [WORKER_HEADER]: '${EH_WORKER_KEY}' } };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'event-horizon': entry } }, null, 2), { mode: 0o600 });
  return file;
}

const CLAUDE_TOOLS = 'Edit,Write,Read,Grep,Glob,Bash,NotebookEdit,Skill,mcp__event-horizon__*';

export class ClaudeCodeSpawner implements SpawnBackend {
  type = 'claude-code';
  private registry: SpawnRegistry;
  private serverPort: number;
  private getAuthToken: () => string | null;

  constructor(registry: SpawnRegistry, serverPort: number, getAuthToken: () => string | null) {
    this.registry = registry;
    this.serverPort = serverPort;
    this.getAuthToken = getAuthToken;
  }

  async isAvailable(): Promise<boolean> {
    return resolveCommand('claude') !== null;
  }

  static buildCall(opts: SpawnOpts, mode: 'batch' | 'interactive', mcpConfig: string): CliCall {
    const args = mode === 'batch' ? ['-p', '--verbose', '--output-format', 'stream-json'] : [];
    // Takes several files, so an option must follow.
    args.push('--mcp-config', mcpConfig, '--allowedTools', CLAUDE_TOOLS);
    if (opts.model) args.push('--model', opts.model);
    if (opts.role) {
      args.push(
        '--append-system-prompt',
        `You are assigned the ${opts.role} role. Follow role-specific instructions from Event Horizon.`,
      );
    }
    if (mode === 'batch') return { args, prompt: opts.prompt, promptVia: 'stdin' };
    // Standard input is the keyboard here. `--` ends the options, but not the search for a command.
    return { args: [...args, '--'], prompt: asText(opts.prompt), promptVia: 'argument' };
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const agentId = `claude-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const suffix = opts.interactive ? 'Interactive' : (opts.taskId ?? 'general');
    const terminalName = `\u2600\uFE0F Claude \u2014 ${opts.role ?? 'Worker'} (${suffix})`;

    const cwd = workingFolder(opts);
    const resolved = resolveCommand('claude', cwd);
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'claude CLI is not available in PATH' };
    }

    const call = ClaudeCodeSpawner.buildCall(opts, opts.interactive ? 'interactive' : 'batch', claudeMcpConfig());
    const env = agentEnv(agentId, this.serverPort, this.getAuthToken(), opts);

    logSpawn(agentId, resolved, call, cwd);

    // Interactive mode: let VS Code run the CLI as the terminal's root process.
    // `shellPath` + `shellArgs` avoids any user-shell layer.
    if (opts.interactive) {
      const terminal = vscode.window.createTerminal({
        name: terminalName,
        cwd,
        env: {
          ...process.env,
          ...Object.fromEntries(Object.entries(resolved.env ?? {}).map(([key, value]) => [key, value ?? null])),
          ...env,
        },
        ...launchInTerminal(resolved, argvOf(call)),
        // Restored by the editor after a reload, it would run on without its window's registry.
        isTransient: true,
      });
      terminal.show();
      this.registry.trackAgent(agentId, {
        type: this.type,
        terminalName,
        terminal,
        role: opts.role ?? 'worker',
        taskId: opts.taskId ?? '',
        ...originOf(opts, cwd),
        spawnedAt: Date.now(),
        interactive: true,
      });
      return {
        agentId,
        type: this.type,
        status: 'spawned',
        message: `Claude Code agent spawned interactively in terminal "${terminalName}". Use the terminal to send follow-up prompts.`,
        terminalName,
      };
    }

    const registry = this.registry;
    const handle = spawnWithTerminal(resolved, call, {
      cwd,
      env,
      name: terminalName,
      agentId,
      onExit: (code) => {
        // Auto-remove from registry on natural exit (success or failure)
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }

        // On failure, parse stream-json stdout for actionable errors
        if (code !== 0 && code !== null) {
          const failure = parseStreamJsonFailure(handle.getStdoutTail());
          const ch = agentOutputChannel();
          ch.appendLine(`[${agentId}] failure analysis: auth=${failure.authFailed}, apiStatus=${failure.apiStatus}, msg=${withoutPrompt(failure.errorMessage ?? 'none', opts.prompt)}`);

          if (failure.authFailed) {
            const msg = 'Claude Code authentication expired. Re-authenticate in a terminal, then retry the spawn.';
            vscode.window.showWarningMessage(msg, 'Open Claude Terminal').then((choice) => {
              if (choice === 'Open Claude Terminal') {
                // Open an interactive terminal so the user can re-authenticate
                const authTerminal = vscode.window.createTerminal({ name: '\u{1F511} Claude Auth', cwd });
                authTerminal.sendText(`"${resolved.fullPath}" --version`);
                authTerminal.show();
              }
            });
          } else if (failure.errorMessage) {
            vscode.window.showErrorMessage(`Claude Code agent failed: ${failure.errorMessage}`);
          } else {
            vscode.window.showErrorMessage(`Claude Code agent exited with code ${code}. Check "Event Horizon — Agents" output for details.`);
          }
        }
      },
    });
    const { terminal, process: child, pid } = handle;

    // Apply focus setting
    const focusSetting = vscode.workspace.getConfiguration('eventHorizon').get<string>('spawnTerminalFocus', 'focus-on-interaction');
    if (focusSetting === 'focus') {
      terminal.show();
    }

    this.registry.trackAgent(agentId, {
      type: this.type,
      terminalName,
      terminal,
      role: opts.role ?? 'worker',
      taskId: opts.taskId ?? '',
      ...originOf(opts, cwd),
      spawnedAt: Date.now(),
      process: child,
      pid,
    });

    return {
      agentId,
      type: this.type,
      status: 'spawned',
      message: `Claude Code agent spawned in terminal "${terminalName}"`,
      terminalName,
      pid,
    };
  }

  async stop(_agentId: string): Promise<void> {
    // Real process termination is handled centrally in SpawnRegistry.stop()
    // via killChildProcess(). Nothing to do at the backend level.
  }

  async resume(agentId: string, sessionId: string, prompt: string): Promise<SpawnResult> {
    const terminalName = `\u2600\uFE0F Claude \u2014 Resume (${sessionId.slice(0, 8)})`;
    if (!/^\w[\w-]*$/.test(sessionId)) {
      return { agentId, type: this.type, status: 'error', message: 'Not a session ID' };
    }
    const resolved = resolveCommand('claude');
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'claude CLI is not available in PATH' };
    }

    const call: CliCall = {
      args: ['--resume', sessionId, '-p', '--verbose', '--output-format', 'stream-json', '--mcp-config', claudeMcpConfig(), '--allowedTools', CLAUDE_TOOLS],
      prompt,
      promptVia: 'stdin',
    };
    const env = agentEnv(agentId, this.serverPort, this.getAuthToken());

    logSpawn(agentId, resolved, call, undefined);

    const registry = this.registry;
    const { terminal, process: child, pid } = spawnWithTerminal(resolved, call, {
      env,
      name: terminalName,
      agentId,
      onExit: () => {
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }
      },
    });

    this.registry.trackAgent(agentId, {
      type: this.type,
      terminalName,
      terminal,
      role: 'worker',
      taskId: '',
      spawnedAt: Date.now(),
      process: child,
      pid,
    });

    return {
      agentId,
      type: this.type,
      status: 'spawned',
      message: `Claude Code agent resumed session ${sessionId}`,
      terminalName,
      pid,
    };
  }
}

// ── OpenCode Spawner ───────────────────────────────────────────────────────

/** Settings that OpenCode adds to those of its files. Keeps what the user has in the same variable. */
function openCodeConfig(): Record<string, string> {
  let own: { mcp?: object } = {};
  try {
    own = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}') as typeof own;
  } catch {
    return {}; // it may have comments; the worker then uses the sign-in of OpenCode
  }
  const entry = { type: 'remote', url: '{env:EH_API_URL}/mcp', enabled: true, headers: { [WORKER_HEADER]: '{env:EH_WORKER_KEY}' } };
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...own, mcp: { ...own.mcp, 'event-horizon': entry } }) };
}

export class OpenCodeSpawner implements SpawnBackend {
  type = 'opencode';
  private registry: SpawnRegistry;
  private serverPort: number;
  private getAuthToken: () => string | null;

  constructor(registry: SpawnRegistry, serverPort: number, getAuthToken: () => string | null) {
    this.registry = registry;
    this.serverPort = serverPort;
    this.getAuthToken = getAuthToken;
  }

  async isAvailable(): Promise<boolean> {
    return resolveCommand('opencode') !== null;
  }

  /** `opencode run` reads standard input unchanged. In an argument it would put quotes around the text. */
  static buildCall({ prompt }: SpawnOpts): CliCall {
    return { args: ['run', '--format', 'json'], prompt, promptVia: 'stdin' };
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const agentId = `opencode-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const terminalName = `\uD83C\uDF3F OpenCode \u2014 ${opts.role ?? 'Worker'} (${opts.taskId ?? 'general'})`;

    const cwd = workingFolder(opts);
    const resolved = resolveCommand('opencode', cwd);
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'opencode CLI is not available in PATH' };
    }

    const call = OpenCodeSpawner.buildCall(opts);

    const env = { ...agentEnv(agentId, this.serverPort, this.getAuthToken(), opts), ...openCodeConfig() };

    logSpawn(agentId, resolved, call, cwd);

    const registry = this.registry;
    const { terminal, process: child, pid } = spawnWithTerminal(resolved, call, {
      cwd,
      env,
      name: terminalName,
      agentId,
      onExit: (code) => {
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }
        if (code !== 0 && code !== null) {
          vscode.window.showErrorMessage(`OpenCode agent exited with code ${code}. Check "Event Horizon — Agents" output for details.`);
        }
      },
    });

    const focusSetting = vscode.workspace.getConfiguration('eventHorizon').get<string>('spawnTerminalFocus', 'focus-on-interaction');
    if (focusSetting === 'focus') {
      terminal.show();
    }

    this.registry.trackAgent(agentId, {
      type: this.type,
      terminalName,
      terminal,
      role: opts.role ?? 'worker',
      taskId: opts.taskId ?? '',
      ...originOf(opts, cwd),
      spawnedAt: Date.now(),
      process: child,
      pid,
    });

    return {
      agentId,
      type: this.type,
      status: 'spawned',
      message: `OpenCode agent spawned in terminal "${terminalName}"`,
      terminalName,
      pid,
    };
  }

  async stop(_agentId: string): Promise<void> {
    // Real process termination handled centrally in SpawnRegistry.stop().
  }
}

// ── Cursor Spawner ─────────────────────────────────────────────────────────

/** Where Cursor's installer puts the CLI. A running editor does not know a PATH that changed later. */
function cursorFolders(): string[] {
  if (process.platform !== 'win32') return [path.join(os.homedir(), '.local', 'bin')];
  return process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'cursor-agent')] : [];
}

/**
 * `cursor-agent update --channel grok` puts the Grok CLI, which has other
 * options, in place of the Cursor agent CLI.
 */
function startsGrok(file: string): boolean {
  try {
    const target = fs.realpathSync(file);
    if (/^(agent-host|grok)(\.exe)?$/i.test(path.basename(target))) return true;
    return /\.(cmd|bat)$/i.test(target) && fs.readFileSync(target, 'utf8').includes('cursor-agent-host-switch');
  } catch {
    return false;
  }
}

/**
 * The Cursor agent CLI, or why there is none. `cursor` is the editor, which would open a window.
 * The CLI is also called `agent`, but other programs have that name too.
 */
function findCursorCli(cwd?: string): ResolvedCommand | string {
  const cli = resolveCommand('cursor-agent', cwd, cursorFolders());
  if (cli) return startsGrok(cli.fullPath) ? 'cursor-agent starts the Grok CLI on this computer. To get the Cursor agent CLI back, run: cursor-agent update --channel cursor' : cli;
  const install = process.platform === 'win32' ? "irm 'https://cursor.com/install?win32=true' | iex" : 'curl https://cursor.com/install -fsS | bash';
  const missing = resolveCommand('cursor', cwd)
    ? 'Only the Cursor editor is installed. Workers need the Cursor agent CLI (cursor-agent), which is a separate program.'
    : 'The Cursor agent CLI (cursor-agent) is not installed.';
  return `${missing} Install it with: ${install} and then sign in with: cursor-agent login`;
}

export class CursorSpawner implements SpawnBackend {
  type = 'cursor';
  private registry: SpawnRegistry;
  private serverPort: number;
  private getAuthToken: () => string | null;

  constructor(registry: SpawnRegistry, serverPort: number, getAuthToken: () => string | null) {
    this.registry = registry;
    this.serverPort = serverPort;
    this.getAuthToken = getAuthToken;
  }

  async isAvailable(): Promise<boolean> {
    return typeof findCursorCli() !== 'string';
  }

  whyUnavailable(): string {
    const found = findCursorCli();
    return typeof found === 'string' ? found : 'The Cursor agent CLI was not available. Try again.';
  }

  /**
   * In print mode the CLI reads the prompt from standard input if no argument has one.
   * Without `--force` it refuses every tool that would need a question, also those of
   * Event Horizon, and does not start in a folder that it does not know. `--approve-mcps`
   * is left out on purpose: it approves the servers that the repository brings along,
   * while those of the user, such as Event Horizon, need no approval.
   */
  static buildCall({ prompt, model }: SpawnOpts): CliCall {
    return { args: ['-p', '--output-format', 'stream-json', '--force', ...(model ? ['--model', model] : [])], prompt, promptVia: 'stdin' };
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const cwd = workingFolder(opts);
    const resolved = findCursorCli(cwd);
    if (typeof resolved === 'string') return { agentId: '', type: this.type, status: 'unavailable', message: resolved };

    // Auto-setup hooks if not already installed
    try {
      const { isCursorHooksInstalled, setupCursorHooks, registerCursorMcpServer, syncCursorAgents } = await import('./setupCursorHooks.js');
      if (!(await isCursorHooksInstalled())) {
        await setupCursorHooks();
      }
      await syncCursorAgents();
      // An entry of an earlier version does not pass on the key of the worker.
      await registerCursorMcpServer();
    } catch { /* setup failed — continue with spawn */ }

    const agentId = `cursor-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const terminalName = `\uD83D\uDC8E Cursor \u2014 ${opts.role ?? 'Worker'} (${opts.taskId ?? 'general'})`;

    const call = CursorSpawner.buildCall(opts);

    const env = agentEnv(agentId, this.serverPort, this.getAuthToken(), opts);

    logSpawn(agentId, resolved, call, cwd);

    const registry = this.registry;
    const { terminal, process: child, pid } = spawnWithTerminal(resolved, call, {
      cwd,
      env,
      name: terminalName,
      agentId,
      onExit: (code) => {
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }
        if (code !== 0 && code !== null) {
          vscode.window.showErrorMessage(`Cursor agent exited with code ${code}. If it is not signed in, run "cursor-agent login". Check "Event Horizon — Agents" output for details.`);
        }
      },
    });

    const focusSetting = vscode.workspace.getConfiguration('eventHorizon').get<string>('spawnTerminalFocus', 'focus-on-interaction');
    if (focusSetting === 'focus') {
      terminal.show();
    }

    this.registry.trackAgent(agentId, {
      type: this.type,
      terminalName,
      terminal,
      role: opts.role ?? 'worker',
      taskId: opts.taskId ?? '',
      ...originOf(opts, cwd),
      spawnedAt: Date.now(),
      process: child,
      pid,
    });

    return {
      agentId,
      type: this.type,
      status: 'spawned',
      message: `Cursor agent spawned in terminal "${terminalName}"`,
      terminalName,
      pid,
    };
  }

  async stop(_agentId: string): Promise<void> {
    // Real process termination handled centrally in SpawnRegistry.stop().
  }
}
