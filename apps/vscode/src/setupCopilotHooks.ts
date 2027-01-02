/**
 * One-click setup for GitHub Copilot agent hooks.
 *
 * Writes hooks to ~/.event-horizon/copilot-hooks.json (global, not per-project).
 * Registers that path in VS Code's chat.hookFilesLocations user setting so
 * Copilot picks it up automatically in every workspace.
 *
 * Does NOT touch ~/.claude/settings.json — that is exclusively for Claude Code.
 *
 * The hooks run a script of ~/.event-horizon (see hookScripts.ts).
 */

import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { accessHeaders, endAccess, writeMcpEntry, type AccessReason } from './agentAccess.js';
import { canProvideMcpServer, copilotMcpChanged } from './copilotMcp.js';
import { getAuthToken } from './eventServer.js';
import { EH_PORT, assertPortNotBusy, pointsAtEh } from './port.js';
import { hookScriptsCurrent, reportCommand, runsHookScript, writeHookScripts } from './hookScripts.js';

const HOOKS_DIR = path.join(os.homedir(), '.event-horizon');
const HOOKS_FILE = path.join(HOOKS_DIR, 'copilot-hooks.json');
/** Path as it appears in the VS Code setting (tilde-based for portability). */
const HOOKS_SETTING_PATH = '~/.event-horizon/copilot-hooks.json';
const VSCODE_SETTING_KEY = 'chat.hookFilesLocations';

const EH_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd', // never fires as of March 2026 — kept in case Copilot fixes it
  'Stop',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'TaskCompleted',
  'TeammateIdle',
  'PermissionRequest',
  'Notification',
] as const;

/** See buildEhCommand in setupHooks.ts for PermissionRequest. */
function expectedCommandFor(event: string): string {
  return reportCommand(HOOKS_DIR, 'copilot', event !== 'PermissionRequest');
}

function isEhCommand(cmd: string): boolean {
  return runsHookScript(cmd) || pointsAtEh(cmd, 'copilot');
}

/** Register our hooks file in VS Code's chat.hookFilesLocations user setting. */
async function ensureHooksLocationRegistered(): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  const current = config.get<Record<string, boolean>>(VSCODE_SETTING_KEY) ?? {};
  if (current[HOOKS_SETTING_PATH]) return; // already registered
  await config.update(
    VSCODE_SETTING_KEY,
    { ...current, [HOOKS_SETTING_PATH]: true },
    vscode.ConfigurationTarget.Global,
  );
}

/** Remove our hooks file from VS Code's chat.hookFilesLocations user setting. */
async function removeHooksLocationRegistration(): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  const current = config.get<Record<string, boolean>>(VSCODE_SETTING_KEY);
  if (!current || !(HOOKS_SETTING_PATH in current)) return;
  const updated = { ...current };
  delete updated[HOOKS_SETTING_PATH];
  await config.update(
    VSCODE_SETTING_KEY,
    Object.keys(updated).length > 0 ? updated : undefined,
    vscode.ConfigurationTarget.Global,
  );
}

export async function isCopilotHooksInstalled(): Promise<boolean> {
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    const config = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>;
    return EH_HOOK_EVENTS.some((event) => {
      const entries = (hooks[event] ?? []) as Array<Record<string, unknown>>;
      return entries.some((h) => typeof h.command === 'string' && isEhCommand(h.command));
    });
  } catch {
    return false;
  }
}

export async function hasStaleCopilotHooks(): Promise<boolean> {
  try {
    const raw = await fsp.readFile(HOOKS_FILE, 'utf8');
    const config = JSON.parse(raw) as Record<string, unknown>;
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>;
    let hasAny = false;
    for (const event of EH_HOOK_EVENTS) {
      const entries = (hooks[event] ?? []) as Array<Record<string, unknown>>;
      for (const h of entries) {
        if (typeof h.command === 'string' && isEhCommand(h.command)) {
          hasAny = true;
          if (h.command !== expectedCommandFor(event)) return true;
        }
      }
    }
    return hasAny && !(await hookScriptsCurrent(HOOKS_DIR, EH_PORT, getAuthToken()));
  } catch {
    return false;
  }
}

export async function removeCopilotHooks(): Promise<void> {
  try {
    await fsp.unlink(HOOKS_FILE);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') {
      void vscode.window.showWarningMessage(
        `Event Horizon: Could not remove Copilot hooks — ${(e as Error).message}`,
      );
    }
  }
  await removeHooksLocationRegistration();
}

export async function setupCopilotHooks(): Promise<void> {
  assertPortNotBusy();
  const hooks: Record<string, Array<Record<string, unknown>>> = {};
  for (const event of EH_HOOK_EVENTS) {
    hooks[event] = [{ type: 'command', command: expectedCommandFor(event) }];
  }

  await writeHookScripts(HOOKS_DIR, EH_PORT, getAuthToken());
  await fsp.writeFile(HOOKS_FILE, JSON.stringify({ hooks }, null, 2), 'utf8');
  await ensureHooksLocationRegistered();
}

/**
 * Gives Copilot the MCP tools. The editor asks this extension for the server and
 * its key (see copilotMcp.ts), so `.vscode/mcp.json` needs no entry. Editors
 * without that function get one, without a key because projects share that file, and sign in.
 */
export async function registerCopilotMcpServer(reason: AccessReason = 'refresh'): Promise<void> {
  const provided = canProvideMcpServer();
  if (provided) await accessHeaders('copilot', reason);
  const entry = provided ? null : { type: 'http', url: `http://127.0.0.1:${EH_PORT}/mcp` };
  await writeProjectEntries(entry);
  copilotMcpChanged();
}

export async function unregisterCopilotMcpServer(): Promise<void> {
  await endAccess('copilot');
  await writeProjectEntries(null);
  copilotMcpChanged();
}

async function writeProjectEntries(entry: object | null): Promise<void> {
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    await writeMcpEntry(path.join(folder.uri.fsPath, '.vscode', 'mcp.json'), 'servers', entry, true);
  }
}

export async function runSetupCopilotHooks(): Promise<void> {
  try {
    await setupCopilotHooks();
    await registerCopilotMcpServer('connect');
    void vscode.window.showInformationMessage(
      'Event Horizon: Copilot hooks + MCP tools installed. Copilot agent sessions will now send events and can use coordination tools.',
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    void vscode.window.showErrorMessage(`Event Horizon: Failed to set up Copilot hooks — ${msg}`);
  }
}
