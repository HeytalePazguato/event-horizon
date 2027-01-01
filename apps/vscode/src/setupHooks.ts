/**
 * One-click setup for Claude Code hooks.
 * Reads ~/.claude/settings.json, merges in Event Horizon hooks, writes it back.
 */

import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { getAuthToken } from './eventServer.js';
import { EH_PORT, assertPortNotBusy, pointsAtEh } from './port.js';
import {
  buildHookPs1, buildLockCheckPs1, buildLockCheckSh, hookScriptsCurrent, powershellCommand, shCommand, writeHookScripts,
} from './hookScripts.js';
import { readJsonFile, writePrivateFile } from './setupFiles.js';
import { updateLegacyOpenCodeConfigHooks } from './setupOpenCodeHooks.js';
import { setupTelemetryEnv, removeTelemetryEnv } from './setupTelemetryEnv.js';
import { setupStatusLine, removeStatusLine, findGitBash, type StatusLineMode } from './setupStatusLine.js';

export { buildHookPs1, buildLockCheckPs1, buildLockCheckSh };

/**
 * Which shell Claude Code will run our hook commands through. On Windows it
 * uses Git Bash when installed and PowerShell otherwise; everywhere else a
 * POSIX shell. Without Git Bash every hook runs a PowerShell script instead;
 * its start-up costs a few hundred ms per call, so it is only used when needed.
 */
export type HookShell = 'posix' | 'powershell';

let hookShellOverride: HookShell | null = null;

export function detectHookShell(platform: NodeJS.Platform = process.platform, gitBash: () => string | null = findGitBash): HookShell {
  if (hookShellOverride) return hookShellOverride;
  return platform === 'win32' && !gitBash() ? 'powershell' : 'posix';
}

const ehDir = (): string => path.join(os.homedir(), '.event-horizon');
const EH_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'TeammateIdle',
  'TaskCompleted',
  'InstructionsLoaded',
  'ConfigChange',
  'PreCompact',
  'WorktreeCreate',
  'WorktreeRemove',
  // Turn ended on an API error; otherwise indistinguishable from a normal Stop.
  'StopFailure',
  // Outcome of the compaction PreCompact announces (tokens before/after).
  'PostCompact',
  // Auto-mode classifier refused a tool: the agent is blocked, not idle.
  'PermissionDenied',
  // Live model id without waiting for a transcript entry.
  'PostModelSwitch',
] as const;

/**
 * Build a command that reports stdin to the EH server and always succeeds.
 * A PermissionRequest is not stored when the server is away: delivered after
 * the next live event, it would show an agent as waiting that has long gone on,
 * and bring its terminal to the front.
 */
function buildEhCommand(store = true): string {
  return detectHookShell() === 'powershell'
    ? powershellCommand(ehDir(), 'eh-hook.ps1', ...(store ? [] : ['-NoStore']))
    // Without `|| true` a deleted script could block the agent: some shells then exit with 2.
    : `${shCommand(ehDir(), 'eh-hook.sh', '/claude', ...(store ? [] : ['no-store']))} > /dev/null 2>&1 || true`;
}

/** Runs at every start of a host: writes the hook scripts to ~/.event-horizon with the current token. */
export async function ensureLockScripts(): Promise<void> {
  await writeHookScripts(ehDir(), EH_PORT, getAuthToken());
  // Here, because old commands can exist without the OpenCode plugin.
  await updateLegacyOpenCodeConfigHooks();
}

/**
 * Build the UserPromptSubmit command.
 *
 * Unlike every other hook, this one keeps stdout: Claude Code injects a
 * UserPromptSubmit hook's output into that turn's context. The /claude/inbox
 * route records the event like /claude does, then answers with a one-line
 * notice when peer mail is waiting (and an empty body when it isn't). That
 * gives a dormant session a wake-up it can act on the next time you type,
 * without the extension host needing to push anything. When the server is
 * away, the prompt is stored as a report to /claude and the notice is dropped.
 */
function buildPromptSubmitCommand(): string {
  return detectHookShell() === 'powershell'
    ? powershellCommand(ehDir(), 'eh-hook.ps1', '-Inbox')
    : `${shCommand(ehDir(), 'eh-hook.sh', '/claude/inbox')} 2>/dev/null || true`;
}

/** Build the PreToolUse command — calls the external script file. */
function buildPreToolUseCommand(): string {
  return detectHookShell() === 'powershell'
    ? powershellCommand(ehDir(), 'eh-lock-check.ps1')
    // sh, not bash: the script is POSIX and must not require bash.
    : shCommand(ehDir(), 'eh-lock-check.sh');
}

// PostToolUse no longer releases locks — locks are held until TTL expiry (30s).
// Each PreToolUse Write call refreshes the TTL, so the lock persists across
// sequential Write/Read cycles. This prevents Agent B from slipping in between
// Agent A's individual writes.

/** True if a hook entry is our Event Horizon hook (any version — command or http). */
function isEhHook(h: Record<string, unknown>): boolean {
  if (typeof h.command === 'string') {
    // Empty commands left from manual cleanup — treat as ours to remove
    if (h.command === '') return true;
    if (pointsAtEh(h.command, 'claude') || pointsAtEh(h.command, 'lock')) return true;
    if (h.command.includes('eh-lock-check.sh') || h.command.includes('eh-lock-release.sh')) return true;
    if (h.command.includes('.event-horizon')) return true;
    // Catch any inline bash -c lock scripts from previous broken versions
    if (h.command.includes('bash -c') && h.command.includes('file_path')) return true;
  }
  if (typeof h.url === 'string' && pointsAtEh(h.url, 'claude')) return true;
  return false;
}

/** The command this specific hook event is supposed to run. */
function expectedCommandFor(hookEvent: string): string {
  if (hookEvent === 'PreToolUse') return buildPreToolUseCommand();
  if (hookEvent === 'UserPromptSubmit') return buildPromptSubmitCommand();
  return buildEhCommand(hookEvent !== 'PermissionRequest');
}

/**
 * True if the hook matches what this event is supposed to run.
 *
 * Must be checked per event, not against "any command Event Horizon might
 * install". It used to accept all three shapes regardless of which event they
 * were attached to, so when UserPromptSubmit moved from the generic command to
 * the inbox one, the old generic command still counted as current: it was
 * neither removed as stale nor replaced, and the change never reached anyone
 * who already had hooks installed. Any future per-event divergence would have
 * failed to roll out the same silent way.
 */
function isCurrentEhHook(h: Record<string, unknown>, hookEvent: string): boolean {
  if (typeof h.command === 'string') {
    // Legacy hooks contain the query-string token; they're NOT current (v2.0.0 breaking change).
    if (h.command.includes('?token=')) return false;
    return h.command === expectedCommandFor(hookEvent);
  }
  // Hooks of type http cannot store a report.
  return false;
}

/** Returns true if Event Horizon hooks exist in ~/.claude/settings.json (any token version). */
export async function isClaudeCodeHooksInstalled(): Promise<boolean> {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    const raw = await fsp.readFile(settingsPath, 'utf8');
    const settings = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    return EH_HOOK_EVENTS.some((hookEvent) => {
      const entries = (hooks[hookEvent] ?? []) as unknown[];
      return entries.some((h) => {
        const hh = h as Record<string, unknown>;
        const hs = (hh.hooks ?? []) as Array<Record<string, unknown>>;
        return hs.some((c) => isEhHook(c));
      });
    });
  } catch {
    return false;
  }
}

/** Returns true if EH hooks exist but one of them, or a script, is not what would be written now. */
export async function hasStaleClaudeCodeHooks(): Promise<boolean> {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    const raw = await fsp.readFile(settingsPath, 'utf8');
    const settings = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    let hasAny = false;
    for (const hookEvent of EH_HOOK_EVENTS) {
      const entries = (hooks[hookEvent] ?? []) as unknown[];
      for (const h of entries) {
        const hh = h as Record<string, unknown>;
        const hs = (hh.hooks ?? []) as Array<Record<string, unknown>>;
        for (const c of hs) {
          if (isEhHook(c)) {
            hasAny = true;
            if (!isCurrentEhHook(c, hookEvent)) return true;
          }
        }
      }
    }
    return hasAny && !(await hookScriptsCurrent(ehDir(), EH_PORT, getAuthToken()));
  } catch {
    return false;
  }
}

/** Removes Event Horizon hooks from ~/.claude/settings.json */
export async function removeClaudeCodeHooks(): Promise<void> {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    const raw = await fsp.readFile(settingsPath, 'utf8');
    const settings = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;
    const cleaned: Record<string, unknown[]> = {};
    for (const [hookEvent, entries] of Object.entries(hooks)) {
      const filtered = entries.filter((h) => {
        const hh = h as Record<string, unknown>;
        const hs = (hh.hooks ?? []) as Array<Record<string, unknown>>;
        return !hs.some((c) => isEhHook(c));
      });
      if (filtered.length > 0) cleaned[hookEvent] = filtered;
    }
    settings.hooks = cleaned;
    await writePrivateFile(settingsPath, JSON.stringify(settings, null, 2));
  } catch (e) {
    // File not found — nothing to remove; permission errors are worth surfacing
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') {
      void vscode.window.showWarningMessage(
        `Event Horizon: Could not remove hooks — ${(e as Error).message}`,
      );
    }
  }
  await removeTelemetryEnv();
  await removeStatusLine();
}

// 4.7 — converted to async file I/O
export async function setupClaudeCodeHooks(): Promise<void> {
  assertPortNotBusy();
  // Before the hooks, which run these files.
  await writeHookScripts(ehDir(), EH_PORT, getAuthToken());
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');

  const settings = (await readJsonFile<Record<string, unknown>>(settingsPath)) ?? {};

  const existing = (settings.hooks ?? {}) as Record<string, unknown[]>;
  const merged: Record<string, unknown[]> = { ...existing };

  for (const hookEvent of EH_HOOK_EVENTS) {
    const current = (merged[hookEvent] ?? []) as unknown[];

    // Remove stale EH hooks (old command-based curl or old token)
    const withoutStale = current.filter((h) => {
      const hh = h as Record<string, unknown>;
      const hs = (hh.hooks ?? []) as Array<Record<string, unknown>>;
      const hasStale = hs.some((c) => isEhHook(c) && !isCurrentEhHook(c, hookEvent));
      return !hasStale;
    });

    // Skip only if current correct hook is already present
    const alreadyCurrent = withoutStale.some((h) => {
      const hh = h as Record<string, unknown>;
      const hs = (hh.hooks ?? []) as Array<Record<string, unknown>>;
      return hs.some((c) => isCurrentEhHook(c, hookEvent));
    });

    merged[hookEvent] = alreadyCurrent
      ? withoutStale
      : [...withoutStale, { matcher: '', hooks: [{ type: 'command', command: expectedCommandFor(hookEvent) }] }];
  }

  settings.hooks = merged;

  const dir = path.dirname(settingsPath);
  await fsp.mkdir(dir, { recursive: true });
  await writePrivateFile(settingsPath, JSON.stringify(settings, null, 2));

  // OTel export to Event Horizon lives in the same file; keep it in step with the hooks.
  const telemetryEnabled = vscode.workspace.getConfiguration('eventHorizon').get<boolean>('claudeTelemetry.enabled', true);
  if (telemetryEnabled) await setupTelemetryEnv(EH_PORT, getAuthToken());
  else await removeTelemetryEnv();

  // statusLine bridge: wraps an existing statusLine by default (see setupStatusLine.ts).
  const statusLineMode = vscode.workspace.getConfiguration('eventHorizon').get<StatusLineMode>('claudeStatusLine.mode', 'chain');
  await setupStatusLine({ port: EH_PORT, token: getAuthToken(), mode: statusLineMode });
}

/**
 * Register Event Horizon as an MCP server in ~/.claude.json (global only).
 * Also cleans up any stale project-level .claude.json entries to prevent conflicts.
 */
export async function registerMcpServer(): Promise<void> {
  const claudeJsonPath = path.join(os.homedir(), '.claude.json');
  // v2.0.0: MCP URL no longer carries ?token=. Claude Code discovers auth via
  // RFC 9728 .well-known/oauth-protected-resource and obtains JWT access
  // tokens through OAuth 2.1 client_credentials flow.
  const mcpUrl = `http://127.0.0.1:${EH_PORT}/mcp`;

  let config: Record<string, unknown> = {};
  try {
    const raw = await fsp.readFile(claudeJsonPath, 'utf8');
    config = JSON.parse(raw);
  } catch {
    // File doesn't exist or is invalid — start fresh
  }

  const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
  servers['event-horizon'] = { type: 'http', url: mcpUrl };
  config.mcpServers = servers;

  await fsp.writeFile(claudeJsonPath, JSON.stringify(config, null, 2), 'utf8');

  // Clean up project-level .claude.json entries that may have stale tokens
  void cleanupProjectMcpEntries();
}

/** Remove event-horizon MCP entries from project-level .claude.json files to prevent stale token conflicts. */
async function cleanupProjectMcpEntries(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders) return;

  for (const folder of folders) {
    const projectClaudeJson = path.join(folder.uri.fsPath, '.claude.json');
    try {
      const raw = await fsp.readFile(projectClaudeJson, 'utf8');
      const config = JSON.parse(raw) as Record<string, unknown>;
      const servers = config.mcpServers as Record<string, unknown> | undefined;
      if (servers && 'event-horizon' in servers) {
        delete servers['event-horizon'];
        // If no servers left, remove the key entirely
        if (Object.keys(servers).length === 0) {
          delete config.mcpServers;
        }
        await fsp.writeFile(projectClaudeJson, JSON.stringify(config, null, 2), 'utf8');
      }
    } catch {
      // File doesn't exist or can't be parsed — fine
    }
  }
}

export async function runSetupClaudeCodeHooks(): Promise<void> {
  try {
    await setupClaudeCodeHooks();
    // Also register MCP server for tool-based coordination
    await registerMcpServer();
    void vscode.window.showInformationMessage(
      'Event Horizon: Claude Code hooks + MCP tools installed! Start a Claude Code session to see your agent appear.',
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    void vscode.window.showErrorMessage(`Event Horizon: Failed to set up hooks — ${msg}`);
  }
}

/**
 * Internals exposed for tests. These decide whether an installed hook gets
 * replaced on activation, which is the difference between a change reaching
 * users automatically and silently never rolling out.
 */
export const __hookTestables = {
  expectedCommandFor,
  isCurrentEhHook,
  isEhHook,
  setHookShell: (shell: HookShell | null): void => { hookShellOverride = shell; },
  hookEvents: EH_HOOK_EVENTS,
};
