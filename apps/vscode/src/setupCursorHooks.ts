/**
 * One-click setup for Cursor hooks.
 * Reads ~/.cursor/hooks.json, merges in Event Horizon hooks, writes it back.
 * Also registers EH as an MCP server in ~/.cursor/mcp.json.
 */

import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { getAuthToken } from './eventServer.js';
import { WORKER_HEADER } from './mcpOAuth.js';
import { EH_PORT, assertPortNotBusy, pointsAtEh } from './port.js';
import { hookScriptsCurrent, reportCommand, runsHookScript, writeHookScripts } from './hookScripts.js';

const ehDir = (): string => path.join(os.homedir(), '.event-horizon');
const HOOKS_FILE = path.join(os.homedir(), '.cursor', 'hooks.json');

const EH_HOOK_EVENTS = [
  // Session lifecycle
  'sessionStart',
  'sessionEnd',
  // User prompt
  'beforeSubmitPrompt',
  'stop',
  // Generic tool hooks
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  // Shell execution
  'beforeShellExecution',
  'afterShellExecution',
  // File operations
  'beforeReadFile',
  'afterFileEdit',
  'beforeTabFileRead',
  'afterTabFileEdit',
  // MCP tool execution
  'beforeMCPExecution',
  'afterMCPExecution',
  // Agent reasoning
  'afterAgentResponse',
  'afterAgentThought',
  // Subagents
  'subagentStart',
  'subagentStop',
  // Context compaction
  'preCompact',
] as const;

function buildEhCommand(): string {
  return reportCommand(ehDir(), 'cursor');
}

/** True if a hook command is an Event Horizon hook (any version). */
function isEhHook(cmd: string): boolean {
  return runsHookScript(cmd) || pointsAtEh(cmd, 'cursor');
}

/** True if a hook command matches the current expected format exactly. */
function isCurrentEhHook(cmd: string): boolean {
  return cmd === buildEhCommand();
}

/** Returns true if Event Horizon hooks exist in ~/.cursor/hooks.json. */
export async function isCursorHooksInstalled(): Promise<boolean> {
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    const config = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>;
    return EH_HOOK_EVENTS.some((event) => {
      const entries = (hooks[event] ?? []) as Array<Record<string, unknown>>;
      return entries.some((h) => typeof h.command === 'string' && isEhHook(h.command));
    });
  } catch {
    return false;
  }
}

/** Returns true if EH hooks exist but one of them, or a script, is not what would be written now. */
export async function hasStaleCursorHooks(): Promise<boolean> {
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    const config = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>;
    let hasAny = false;
    for (const event of EH_HOOK_EVENTS) {
      const entries = (hooks[event] ?? []) as Array<Record<string, unknown>>;
      for (const h of entries) {
        if (typeof h.command === 'string' && isEhHook(h.command)) {
          hasAny = true;
          if (!isCurrentEhHook(h.command)) return true;
        }
      }
    }
    return hasAny && !(await hookScriptsCurrent(ehDir(), EH_PORT, getAuthToken()));
  } catch {
    return false;
  }
}

/** Removes Event Horizon hooks from ~/.cursor/hooks.json. */
export async function removeCursorHooks(): Promise<void> {
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    const config = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>;
    const cleaned: Record<string, unknown[]> = {};
    for (const [event, entries] of Object.entries(hooks)) {
      const filtered = entries.filter((h) => {
        const hh = h as Record<string, unknown>;
        return !(typeof hh.command === 'string' && isEhHook(hh.command));
      });
      if (filtered.length > 0) cleaned[event] = filtered;
    }
    config.hooks = cleaned;
    // If hooks is empty, keep the version key
    await fsp.writeFile(HOOKS_FILE, JSON.stringify(config, null, 2), 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') {
      void vscode.window.showWarningMessage(
        `Event Horizon: Could not remove Cursor hooks — ${(e as Error).message}`,
      );
    }
  }
}

/**
 * Write/update EH hooks in ~/.cursor/hooks.json.
 * Preserves user's existing hooks; replaces stale EH hooks with current ones.
 */
export async function setupCursorHooks(): Promise<void> {
  assertPortNotBusy();
  await writeHookScripts(ehDir(), EH_PORT, getAuthToken());
  let config: Record<string, unknown> = { version: 1 };
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    config = JSON.parse(raw);
  } catch {
    // File doesn't exist or is invalid — start fresh
  }

  const existing = (config.hooks ?? {}) as Record<string, unknown[]>;
  const merged: Record<string, unknown[]> = { ...existing };

  const currentCmd = buildEhCommand();

  for (const event of EH_HOOK_EVENTS) {
    const current = (merged[event] ?? []) as Array<Record<string, unknown>>;

    // Remove stale EH hooks
    const withoutStale = current.filter((h) => {
      return !(typeof h.command === 'string' && isEhHook(h.command) && !isCurrentEhHook(h.command));
    });

    // Skip if current hook is already present
    const alreadyCurrent = withoutStale.some((h) => {
      return typeof h.command === 'string' && isCurrentEhHook(h.command);
    });

    merged[event] = alreadyCurrent
      ? withoutStale
      : [...withoutStale, { command: currentCmd }];
  }

  config.hooks = merged;
  if (!config.version) config.version = 1;

  const dir = path.dirname(HOOKS_FILE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(HOOKS_FILE, JSON.stringify(config, null, 2), 'utf8');
}

/**
 * Register Event Horizon as an MCP server in ~/.cursor/mcp.json.
 * Reads existing config, merges our entry without overwriting other servers.
 *
 * The header lets workers in without a sign-in: the variable exists only in
 * their environment. Cursor's editor sends its name instead of a value, which
 * the server ignores, and signs in.
 */
export async function registerCursorMcpServer(): Promise<void> {
  const mcpJsonPath = path.join(os.homedir(), '.cursor', 'mcp.json');
  // v2.0.0: MCP URL no longer carries ?token=. Cursor's MCP client discovers
  // auth via RFC 9728 .well-known/oauth-protected-resource and obtains JWT
  // access tokens through OAuth 2.1 client_credentials flow.
  const mcpUrl = `http://127.0.0.1:${EH_PORT}/mcp`;

  let config: Record<string, unknown> = {};
  try {
    const raw = await fsp.readFile(mcpJsonPath, 'utf8');
    config = JSON.parse(raw);
  } catch (err) {
    // A file with an error still has the user's other servers in it.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
  const entry = { url: mcpUrl, headers: { [WORKER_HEADER]: '${env:EH_WORKER_KEY}' } };
  if (JSON.stringify(servers['event-horizon']) === JSON.stringify(entry)) return;
  servers['event-horizon'] = entry;
  config.mcpServers = servers;

  const dir = path.dirname(mcpJsonPath);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(mcpJsonPath, JSON.stringify(config, null, 2), 'utf8');
}

// ── Cursor Agent Definitions ────────────────────────────────────────────────

const AGENTS_DIR = path.join(os.homedir(), '.cursor', 'agents');

const EH_WORKER_AGENT = `---
name: Event Horizon Worker
description: A worker agent coordinated by Event Horizon. Claims tasks from the shared plan, reports progress, and shares knowledge with the team.
model: inherit
---

You are a worker agent coordinated by Event Horizon. Before starting work:

1. Call \`eh_get_shared_summary\` to read team knowledge
2. Call \`eh_recommend_task\` to find the best task for you
3. Call \`eh_claim_task\` to claim it
4. Work on the task
5. Call \`eh_write_shared\` to share any findings
6. Call \`eh_update_task\` with status 'done' when complete

If you encounter issues, call \`eh_update_task\` with status 'failed' and a note explaining what went wrong.
`;

/**
 * Create Event Horizon agent definitions in ~/.cursor/agents/.
 * Cursor reads *.md files from this directory as custom subagent definitions.
 */
export async function syncCursorAgents(): Promise<void> {
  await fsp.mkdir(AGENTS_DIR, { recursive: true });
  await fsp.writeFile(
    path.join(AGENTS_DIR, 'event-horizon-worker.md'),
    EH_WORKER_AGENT,
    'utf8',
  );
}

export async function runSetupCursorHooks(): Promise<void> {
  try {
    await setupCursorHooks();
    await registerCursorMcpServer();
    await syncCursorAgents();
    void vscode.window.showInformationMessage(
      'Event Horizon: Cursor hooks + MCP tools installed! Start a Cursor agent session to see your agent appear.',
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    void vscode.window.showErrorMessage(`Event Horizon: Failed to set up Cursor hooks — ${msg}`);
  }
}
