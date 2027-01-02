/**
 * AgentDetector — scans the user's PATH for installed AI agent CLIs (claude,
 * opencode, cursor or cursor-agent) and reports which ones are available + whether their
 * Event Horizon hooks are configured.
 *
 * Used on extension activation to offer a one-click hook setup when an agent
 * CLI is detected without hooks.
 */

import * as cp from 'child_process';
import { promisify } from 'util';
import { launch, resolveCommand, safeSearchEnv } from './programs.js';

const execFile = promisify(cp.execFile);

export type DetectedAgentType = 'claude-code' | 'opencode' | 'cursor' | 'copilot';

export interface DetectedAgent {
  type: DetectedAgentType;
  /** Display name shown in user-facing notifications. */
  name: string;
  /** Resolved absolute path to the CLI binary, or '(vscode-extension)' for Copilot. */
  path: string;
  /** Optional version string parsed from `<cli> --version` (best-effort). */
  version?: string;
  /** True if EH hooks are already configured for this agent. */
  hookConfigured: boolean;
}

const findPath = (cmd: string): string | null => resolveCommand(cmd)?.fullPath ?? null;

/** First line that `<cli> --version` prints, or undefined. */
async function readVersion(cmd: string): Promise<string | undefined> {
  const resolved = resolveCommand(cmd);
  if (!resolved) return undefined;
  try {
    const { bin, args, verbatimArgs } = launch(resolved, ['--version']);
    const { stdout } = await execFile(bin, args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      windowsVerbatimArguments: verbatimArgs,
      env: { ...process.env, ...resolved.env, ...safeSearchEnv() },
    });
    return stdout.split(/\r?\n/).find((line) => line.trim())?.trim();
  } catch {
    return undefined;
  }
}

export interface AgentDetectorDeps {
  isClaudeCodeHooksInstalled: () => Promise<boolean>;
  isOpenCodeHooksInstalled: () => Promise<boolean>;
  isCopilotHooksInstalled: () => Promise<boolean>;
  isCursorHooksInstalled: () => Promise<boolean>;
  /** Optional injection for tests — defaults to a search on PATH. */
  whichFn?: (cmd: string) => string | null;
  /** Optional injection for tests — defaults to `<cli> --version`. */
  versionFn?: (cmd: string) => string | undefined | Promise<string | undefined>;
  /** Whether the GitHub.copilot extension is installed (caller resolves via vscode.extensions API). */
  copilotExtensionInstalled: boolean;
}

export class AgentDetector {
  constructor(private deps: AgentDetectorDeps) {}

  /** Detect all installed agent CLIs + check hook config status. */
  async detect(): Promise<DetectedAgent[]> {
    const w = this.deps.whichFn ?? findPath;
    const v = this.deps.versionFn ?? readVersion;
    const found: DetectedAgent[] = [];

    // Claude Code
    const claudePath = w('claude');
    if (claudePath) {
      found.push({
        type: 'claude-code',
        name: 'Claude Code',
        path: claudePath,
        version: await v('claude'),
        hookConfigured: await this.deps.isClaudeCodeHooksInstalled(),
      });
    }

    // OpenCode
    const opencodePath = w('opencode');
    if (opencodePath) {
      found.push({
        type: 'opencode',
        name: 'OpenCode',
        path: opencodePath,
        version: await v('opencode'),
        hookConfigured: await this.deps.isOpenCodeHooksInstalled(),
      });
    }

    // Cursor: the editor and the agent CLI use the same hooks
    const cursorCommand = w('cursor') ? 'cursor' : 'cursor-agent';
    const cursorPath = w(cursorCommand);
    if (cursorPath) {
      found.push({
        type: 'cursor',
        name: 'Cursor',
        path: cursorPath,
        version: await v(cursorCommand),
        hookConfigured: await this.deps.isCursorHooksInstalled(),
      });
    }

    // Copilot — detected via VS Code extension API, not PATH
    if (this.deps.copilotExtensionInstalled) {
      found.push({
        type: 'copilot',
        name: 'GitHub Copilot',
        path: '(vscode-extension)',
        hookConfigured: await this.deps.isCopilotHooksInstalled(),
      });
    }

    return found;
  }

  /** Subset of detected agents that are installed but missing hooks. */
  async detectUnconfigured(): Promise<DetectedAgent[]> {
    const all = await this.detect();
    return all.filter((a) => !a.hookConfigured);
  }
}
