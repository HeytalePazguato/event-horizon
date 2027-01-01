/**
 * Spawn Registry — manages spawning AI agents in VS Code terminals.
 * Supports Claude Code, OpenCode, and Cursor via pluggable backends.
 *
 * Spawns use argv-style `cp.spawn(bin, args, { shell: false })` — no shell,
 * no escaping, no temp files. Windows shim files (.cmd / .bat / .ps1) are
 * detected and wrapped via `cmd.exe` or `powershell.exe` so the underlying
 * binary runs identically across platforms.
 */

import * as vscode from 'vscode';
import * as cp from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import { isInside, realPath, sameRoot } from './projectRoot.js';

// ── Interfaces ─────────────────────────────────────────────────────────────

export interface SpawnOpts {
  prompt: string;
  role?: string;
  cwd?: string;
  model?: string;
  planId?: string;
  taskId?: string;
  envVars?: Record<string, string>;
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

// ── Cross-platform command resolution ───────────────────────────────────────

/**
 * A resolved CLI binary, ready to pass to `cp.spawn(bin, [...prefix, ...args])`.
 * On Windows, npm-installed CLIs are usually `.cmd` shim files which Node cannot
 * execute directly with `shell: false`. We detect those and wrap with `cmd.exe /c`.
 */
export interface ResolvedCommand {
  /** Binary to pass as the first arg to `cp.spawn`. */
  bin: string;
  /** Args that must precede the caller's args (for shim wrapping). Empty for direct execution. */
  prefix: string[];
  /** Underlying resolved path (for diagnostics). Same as `bin` when no wrapping is needed. */
  fullPath: string;
  /**
   * When true, the command needs cmd.exe wrapping and the caller must use
   * `buildFinalArgs()` to combine fullPath + user args into a single /c
   * command string with correct quoting (paths with spaces, etc.).
   */
  wrapForCmd?: boolean;
}

/**
 * Resolve a command name to a spawnable binary. Returns null when the command
 * is not on PATH. Handles Windows `.cmd`/`.bat`/`.ps1` shim files transparently.
 */
export async function resolveCommand(cmd: string): Promise<ResolvedCommand | null> {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const lines = await new Promise<string[]>((resolve) => {
    cp.execFile(finder, [cmd], (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout).split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length > 0));
    });
  });
  if (lines.length === 0) return null;

  // On Windows, `where` returns multiple matches (e.g. `opencode` and
  // `opencode.cmd`). The extensionless entry is a Unix shell script that
  // Node cannot execute with `shell: false`. Prefer the .cmd/.bat/.exe
  // entry so the shim-wrapping logic below can kick in.
  let fullPath = lines[0];
  if (process.platform === 'win32' && lines.length > 1) {
    const winExec = lines.find((l) => {
      const lo = l.toLowerCase();
      return lo.endsWith('.cmd') || lo.endsWith('.bat') || lo.endsWith('.exe') || lo.endsWith('.ps1');
    });
    if (winExec) fullPath = winExec;
  }

  if (process.platform === 'win32') {
    const lower = fullPath.toLowerCase();
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      return { bin: 'cmd.exe', prefix: ['/d', '/s', '/c'], fullPath, wrapForCmd: true };
    }
    if (lower.endsWith('.ps1')) {
      return {
        bin: 'powershell.exe',
        prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fullPath],
        fullPath,
      };
    }
  }
  return { bin: fullPath, prefix: [], fullPath };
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

// ── cmd.exe argument escaping ───────────────────────────────────────────────

/**
 * Escape a single argument for use inside a `cmd.exe /s /c "..."` command string.
 * Handles both C-runtime argv parsing (target program) and cmd.exe `%` expansion.
 */
function escapeArgForCmd(arg: string): string {
  if (arg === '') return '""';
  // 1. Escape for C runtime: double backslashes before `"`, escape `"` → `\"`
  let s = arg.replace(/(\\*)"/g, '$1$1\\"');
  // Double trailing backslashes (they'd escape the closing quote)
  s = s.replace(/(\\+)$/, '$1$1');
  // 2. Wrap in double quotes
  s = `"${s}"`;
  // 3. Escape `%` for cmd.exe (the only metachar active inside double quotes)
  s = s.replace(/%/g, '%%');
  return s;
}

/**
 * Build the final args array for `cp.spawn` from a resolved command + user args.
 *
 * For cmd.exe-wrapped `.cmd`/`.bat` shims, combines `fullPath + userArgs` into a
 * single `/c` command string with correct quoting so **paths containing spaces**
 * work correctly. Returns `verbatimArgs: true` so the caller passes
 * `windowsVerbatimArguments: true` to `cp.spawn` (prevents Node from adding a
 * second layer of quotes that cmd.exe would mis-parse).
 *
 * For all other commands, simply spreads `[...prefix, ...userArgs]` unchanged.
 */
export function buildFinalArgs(
  resolved: ResolvedCommand,
  userArgs: readonly string[],
): { args: string[]; verbatimArgs?: boolean } {
  if (!resolved.wrapForCmd) {
    return { args: [...resolved.prefix, ...userArgs] };
  }
  // Build: cmd.exe /d /s /c ""fullPath" "arg1" "arg2 with spaces" ..."
  // `/s /c` strips the outer quotes, leaving the inner quoting intact.
  const parts = [resolved.fullPath, ...userArgs].map(escapeArgForCmd);
  return {
    args: ['/d', '/s', '/c', `"${parts.join(' ')}"`],
    verbatimArgs: true,
  };
}

// ── Spawn diagnostics output channel ────────────────────────────────────────

let _agentOutputChannel: vscode.OutputChannel | null = null;
function agentOutputChannel(): vscode.OutputChannel {
  if (!_agentOutputChannel) {
    _agentOutputChannel = vscode.window.createOutputChannel('Event Horizon — Agents');
  }
  return _agentOutputChannel;
}

/** Redact long free-form strings (prompts) in argv for safe logging. */
function redactArgsForLog(args: readonly string[]): string[] {
  const REDACT_AFTER = new Set(['-p', '--prompt', '--append-system-prompt']);
  return args.map((a, i) => {
    const prev = i > 0 ? args[i - 1] : undefined;
    if (prev && REDACT_AFTER.has(prev)) return `<${a.length} chars redacted>`;
    return a;
  });
}

function logSpawn(
  agentId: string,
  resolved: ResolvedCommand,
  args: readonly string[],
  cwd: string | undefined,
): void {
  const ch = agentOutputChannel();
  ch.appendLine(`[${new Date().toISOString()}] spawn ${agentId}`);
  ch.appendLine(`  fullPath: ${resolved.fullPath}`);
  if (resolved.prefix.length > 0) ch.appendLine(`  shimPrefix: ${JSON.stringify(resolved.prefix)}`);
  ch.appendLine(`  args: ${JSON.stringify(redactArgsForLog(args))}`);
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
 * Spawn a binary with an argv array (no shell) and pipe its stdout/stderr into
 * a VS Code terminal via a Pseudoterminal. Returns the terminal AND the underlying
 * ChildProcess so the spawn registry can kill the real PID (not just dispose the
 * terminal).
 *
 * Using `shell: false` means the binary is executed directly via `execve` (or the
 * Windows equivalent) and args flow as literal strings — no shell escaping, no
 * temp files, no cross-shell parse differences. Use `resolveCommand()` first to
 * get a `ResolvedCommand` that handles Windows shim files.
 *
 * stderr is duplicated to the `Event Horizon — Agents` output channel so a
 * terminal that dies instantly still leaves a debuggable trail.
 */
export function spawnWithTerminal(
  bin: string,
  args: readonly string[],
  opts: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    name: string;
    agentId?: string;
    onExit?: (code: number | null) => void;
    /** When true, pass `windowsVerbatimArguments: true` to `cp.spawn` (for cmd.exe wrapping). */
    verbatimArgs?: boolean;
  },
): SpawnedTerminalHandle {
  const writeEmitter = new vscode.EventEmitter<string>();
  const closeEmitter = new vscode.EventEmitter<number | void>();
  const ch = agentOutputChannel();
  const logPrefix = opts.agentId ? `[${opts.agentId}]` : `[${opts.name}]`;

  const child = cp.spawn(bin, args as string[], {
    cwd: opts.cwd,
    env: opts.env,
    shell: false,
    windowsHide: true,
    ...(opts.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
  });

  // Close stdin immediately — batch-mode agents receive their prompt via argv,
  // not stdin. Leaving stdin open causes some CLIs (e.g. Claude Code) to wait
  // for data that never arrives, printing a noisy warning before proceeding.
  child.stdin?.end();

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

  child.stdout?.on('data', (d) => {
    writeEmitter.fire(toTerm(d));
    const chunk = typeof d === 'string' ? d : d.toString('utf8');
    stdoutTail = (stdoutTail + chunk).slice(-TAIL_LIMIT);
  });
  child.stderr?.on('data', (d) => {
    writeEmitter.fire(toTerm(d));
    // Mirror stderr to the output channel — survives terminal disposal
    ch.append(`${logPrefix} stderr: ${typeof d === 'string' ? d : d.toString('utf8')}`);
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
    if (code !== 0 && stdoutTail.length > 0) {
      ch.appendLine(`${logPrefix} stdout (last ${stdoutTail.length} chars before exit):`);
      ch.append(stdoutTail);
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
   * MCP call reaches us (usually `eh_heartbeat` or `eh_claim_task`) — we match
   * its unknown session UUID against the most-recently-spawned unlinked agent.
   * Without this map, `eh_stop_agent` called with a session UUID (which is all
   * `eh_list_agents` returns) would miss every spawn entry.
   */
  private sessionToSpawn = new Map<string, string>();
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
    };
  }

  /**
   * Replace all workers and session links. Does not fire onChange. What runs in
   * this window stays known here, also when the data lacks it.
   */
  restore(data: Partial<SpawnRegistryState> | null | undefined): void {
    this.spawnedAgents = new Map((data?.agents ?? []).map(([agentId, info]) => [agentId, withoutHandles(info)]));
    this.sessionToSpawn = new Map(data?.sessionToSpawn ?? []);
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
    for (const sessionId of sessions) this.sessionToSpawn.delete(sessionId);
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
    if (!(await backend.isAvailable())) {
      return { agentId: '', type, status: 'unavailable', message: `${type} CLI is not available in PATH` };
    }
    if (opts.cwd && !fs.existsSync(opts.cwd)) {
      return { agentId: '', type, status: 'error', message: `The folder does not exist: ${opts.cwd}` };
    }
    return backend.spawn(opts);
  }

  private noBackend(type: string): SpawnResult {
    return { agentId: '', type, status: 'error', message: `No backend registered for type: ${type}` };
  }

  /**
   * Link a session UUID (the id that workers register with over MCP) to a
   * spawn-time synthetic id. Call this from MCP handlers that see worker-side
   * calls (eh_heartbeat, eh_claim_task): we correlate the session with the
   * unlinked spawn for its task, else with the most recent one. A spawn of
   * another type or folder than that of the session is never used.
   *
   * Returns the spawn id if linked, null otherwise.
   */
  linkSession(sessionId: string, hints: SessionHints = {}): string | null {
    if (this.spawnedAgents.has(sessionId)) return sessionId;
    const { type, cwd, planId, taskId } = hints;
    const linked = this.sessionToSpawn.get(sessionId);
    const isForTask = (info: SharedSpawnInfo | undefined): boolean =>
      !!taskId && info?.taskId === taskId && (!planId || !info.planId || info.planId === planId);
    if (linked && (!taskId || isForTask(this.spawnedAgents.get(linked)))) return linked;

    const taken = new Set(this.sessionToSpawn.values());
    const free = [...this.spawnedAgents].filter(([spawnId, info]) => !taken.has(spawnId)
      && (!type || type === 'unknown' || info.type === type)
      && (!cwd || !info.cwd || overlap(cwd, info.cwd)));
    // An older spawn is likely not the same agent, unless the task tells.
    const recent = linked ? [] : free.filter(([, info]) => Date.now() - info.spawnedAt <= 5 * 60 * 1000);
    const best = free.find(([, info]) => isForTask(info))
      ?? recent.reduce<(typeof recent)[number] | undefined>((a, b) => (a && a[1].spawnedAt >= b[1].spawnedAt ? a : b), undefined);
    if (!best) return linked ?? null;
    this.sessionToSpawn.set(sessionId, best[0]);
    this.notifyChange();
    return best[0];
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

  /** Spawn record for a spawn id or a linked session UUID. */
  findRecord(agentId: string): SpawnedAgentInfo | undefined {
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

// ── Claude Code Spawner ────────────────────────────────────────────────────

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
    return (await resolveCommand('claude')) !== null;
  }

  /** Assemble the Claude CLI argv for a spawn (without any shim prefix). Exposed for tests. */
  static buildArgs(opts: SpawnOpts, mode: 'batch' | 'interactive'): string[] {
    const args: string[] = [];
    if (mode === 'interactive') {
      // Claude's interactive mode seeds the conversation from a positional prompt.
      args.push(opts.prompt);
    } else {
      args.push('-p', opts.prompt, '--verbose', '--output-format', 'stream-json');
    }
    args.push('--allowedTools', 'Edit,Write,Read,Grep,Glob,Bash,NotebookEdit,Skill,mcp__event-horizon__*');
    if (opts.model) args.push('--model', opts.model);
    if (opts.role) {
      args.push(
        '--append-system-prompt',
        `You are assigned the ${opts.role} role. Follow role-specific instructions from Event Horizon.`,
      );
    }
    return args;
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const agentId = `claude-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const suffix = opts.interactive ? 'Interactive' : (opts.taskId ?? 'general');
    const terminalName = `\u2600\uFE0F Claude \u2014 ${opts.role ?? 'Worker'} (${suffix})`;

    const resolved = await resolveCommand('claude');
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'claude CLI is not available in PATH' };
    }

    const args = ClaudeCodeSpawner.buildArgs(opts, opts.interactive ? 'interactive' : 'batch');
    const cwd = opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const token = this.getAuthToken();
    const env: Record<string, string> = {
      EH_AGENT_ID: agentId,
      EH_API_URL: `http://127.0.0.1:${this.serverPort}`,
      ...(token ? { EH_AUTH_TOKEN: token } : {}),
      ...(opts.planId ? { EH_PLAN_ID: opts.planId } : {}),
      ...(opts.taskId ? { EH_TASK_ID: opts.taskId } : {}),
      ...opts.envVars,
    };

    logSpawn(agentId, resolved, args, cwd);

    // Interactive mode: let VS Code run the CLI as the terminal's root process.
    // `shellPath` + `shellArgs` avoids any user-shell layer entirely.
    if (opts.interactive) {
      const { args: shellArgs } = buildFinalArgs(resolved, args);
      const terminal = vscode.window.createTerminal({
        name: terminalName,
        cwd,
        env: { ...process.env, ...env } as { [key: string]: string },
        shellPath: resolved.bin,
        shellArgs,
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
    const { args: finalArgs, verbatimArgs } = buildFinalArgs(resolved, args);
    const handle = spawnWithTerminal(resolved.bin, finalArgs, {
      cwd,
      env: { ...process.env, ...env },
      name: terminalName,
      agentId,
      verbatimArgs,
      onExit: (code) => {
        // Auto-remove from registry on natural exit (success or failure)
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }

        // On failure, parse stream-json stdout for actionable errors
        if (code !== 0 && code !== null) {
          const failure = parseStreamJsonFailure(handle.getStdoutTail());
          const ch = agentOutputChannel();
          ch.appendLine(`[${agentId}] failure analysis: auth=${failure.authFailed}, apiStatus=${failure.apiStatus}, msg=${failure.errorMessage}`);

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
    const resolved = await resolveCommand('claude');
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'claude CLI is not available in PATH' };
    }

    const args: string[] = [
      '--resume', sessionId,
      '-p', prompt,
      '--verbose', '--output-format', 'stream-json',
      '--allowedTools', 'Edit,Write,Read,Grep,Glob,Bash,NotebookEdit,Skill,mcp__event-horizon__*',
    ];

    const token = this.getAuthToken();
    const env: Record<string, string> = {
      EH_AGENT_ID: agentId,
      EH_API_URL: `http://127.0.0.1:${this.serverPort}`,
      ...(token ? { EH_AUTH_TOKEN: token } : {}),
    };

    logSpawn(agentId, resolved, args, undefined);

    const registry = this.registry;
    const { terminal, process: child, pid } = spawnWithTerminal(resolved.bin, [...resolved.prefix, ...args], {
      env: { ...process.env, ...env },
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
    if ((await resolveCommand('opencode')) !== null) return true;
    return (await resolveCommand('crush')) !== null;
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    const agentId = `opencode-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const terminalName = `\uD83C\uDF3F OpenCode \u2014 ${opts.role ?? 'Worker'} (${opts.taskId ?? 'general'})`;

    // Prefer `opencode`, fall back to `crush` — resolve whichever is on PATH.
    const resolved = (await resolveCommand('opencode')) ?? (await resolveCommand('crush'));
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'opencode/crush CLI is not available in PATH' };
    }

    // OpenCode CLI: `opencode run --format json "prompt"` — prompt is positional.
    // Do NOT use `-p` (that's --password in OpenCode) or `-f` (--file).
    const args: string[] = ['run', '--format', 'json', opts.prompt];

    const token = this.getAuthToken();
    const env: Record<string, string> = {
      EH_AGENT_ID: agentId,
      EH_API_URL: `http://127.0.0.1:${this.serverPort}`,
      ...(token ? { EH_AUTH_TOKEN: token } : {}),
      ...(opts.planId ? { EH_PLAN_ID: opts.planId } : {}),
      ...(opts.taskId ? { EH_TASK_ID: opts.taskId } : {}),
      ...opts.envVars,
    };
    const cwd = opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    logSpawn(agentId, resolved, args, cwd);

    const registry = this.registry;
    const { args: finalArgs, verbatimArgs } = buildFinalArgs(resolved, args);
    const handle = spawnWithTerminal(resolved.bin, finalArgs, {
      cwd,
      env: { ...process.env, ...env },
      name: terminalName,
      agentId,
      verbatimArgs,
      onExit: (code) => {
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }
        if (code !== 0 && code !== null) {
          const tail = handle.getStdoutTail();
          const ch = agentOutputChannel();
          ch.appendLine(`[${agentId}] exited ${code}, stdout tail: ${tail.slice(-500)}`);
          vscode.window.showErrorMessage(`OpenCode agent exited with code ${code}. Check "Event Horizon — Agents" output for details.`);
        }
      },
    });
    const { terminal, process: child, pid } = handle;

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
    return (await resolveCommand('cursor')) !== null;
  }

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    // Auto-setup hooks if not already installed
    try {
      const { isCursorHooksInstalled, setupCursorHooks, registerCursorMcpServer, syncCursorAgents } = await import('./setupCursorHooks.js');
      if (!(await isCursorHooksInstalled())) {
        await setupCursorHooks();
        await registerCursorMcpServer();
      }
      await syncCursorAgents();
    } catch { /* setup failed — continue with spawn */ }

    const agentId = `cursor-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const terminalName = `\uD83D\uDC8E Cursor \u2014 ${opts.role ?? 'Worker'} (${opts.taskId ?? 'general'})`;

    const resolved = await resolveCommand('cursor');
    if (!resolved) {
      return { agentId, type: this.type, status: 'unavailable', message: 'cursor CLI is not available in PATH' };
    }

    const args: string[] = ['--cli', '-p', opts.prompt];

    const token = this.getAuthToken();
    const env: Record<string, string> = {
      EH_AGENT_ID: agentId,
      EH_API_URL: `http://127.0.0.1:${this.serverPort}`,
      ...(token ? { EH_AUTH_TOKEN: token } : {}),
      ...(opts.planId ? { EH_PLAN_ID: opts.planId } : {}),
      ...(opts.taskId ? { EH_TASK_ID: opts.taskId } : {}),
      ...opts.envVars,
    };
    const cwd = opts.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    logSpawn(agentId, resolved, args, cwd);

    const registry = this.registry;
    const { args: finalArgs, verbatimArgs } = buildFinalArgs(resolved, args);
    const handle = spawnWithTerminal(resolved.bin, finalArgs, {
      cwd,
      env: { ...process.env, ...env },
      name: terminalName,
      agentId,
      verbatimArgs,
      onExit: (code) => {
        if (registry.getSpawnedAgent(agentId)) {
          registry.untrackAgent(agentId);
        }
        if (code !== 0 && code !== null) {
          const tail = handle.getStdoutTail();
          const ch = agentOutputChannel();
          ch.appendLine(`[${agentId}] exited ${code}, stdout tail: ${tail.slice(-500)}`);
          vscode.window.showErrorMessage(`Cursor agent exited with code ${code}. Check "Event Horizon — Agents" output for details.`);
        }
      },
    });
    const { terminal, process: child, pid } = handle;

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
