/**
 * The access of connected agents to the MCP tools. Connecting an agent in Event
 * Horizon is the user's permission, so the agent needs no sign-in: it gets a key
 * of its own in its user settings. Copilot has none that only the user can read
 * (`.vscode/mcp.json` belongs to the project), so the editor gets its key from memory.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { writePrivateFile } from './setupFiles.js';

export const AGENT_NAMES = { 'claude-code': 'Claude Code', opencode: 'OpenCode', copilot: 'GitHub Copilot', cursor: 'Cursor' };
export type ConnectedAgent = keyof typeof AGENT_NAMES;

/**
 * `connect`: the user has just connected the agent, which also brings back an
 * access that the user removed. `refresh`: an update of the settings, which does not.
 */
export type AccessReason = 'connect' | 'refresh';

export interface AgentKeySource {
  /** Null if the user has removed the access of this agent. */
  get(agent: ConnectedAgent, reason: AccessReason): Promise<string | null>;
  /** Ends the access, because the user disconnects the agent. */
  end(agent: ConnectedAgent): Promise<void>;
}

const ATTEMPTS = 20;
const PAUSE_MS = 500;
const SERVER = 'event-horizon';

let source: AgentKeySource | null = null;

export function setAgentKeySource(next: AgentKeySource | null): void {
  source = next;
}

/** The headers that let the agent in; none if the user has removed its access, and then it can sign in. */
export async function accessHeaders(agent: ConnectedAgent, reason: AccessReason): Promise<Record<string, string>> {
  for (let attempt = 1; source; attempt++) {
    try {
      const key = await source.get(agent, reason);
      return key ? { Authorization: `Bearer ${key}` } : {};
    } catch (err) {
      // For a moment there can be no host.
      if (attempt >= ATTEMPTS) throw err;
      await new Promise((resolve) => { setTimeout(resolve, PAUSE_MS); });
    }
  }
  return {};
}

export async function endAccess(agent: ConnectedAgent): Promise<void> {
  await source?.end(agent);
}

/**
 * Sets the entry of Event Horizon in an MCP settings file, or removes it with
 * null. The file has the user's other servers in it, so one that cannot be read is
 * an error. A file of the user gets keys and is readable only by them; one of a project (`isShared`) is not changed that way.
 */
export async function writeMcpEntry(file: string, section: string, entry: object | null, isShared = false): Promise<void> {
  let text: string | null = null;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (text === null && !entry) return;
  let config: Record<string, unknown>;
  try {
    config = text?.trim() ? JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown> : {};
  } catch {
    // The message of the parser can contain parts of the file, which has keys in it.
    throw new Error(`${file} is not valid JSON, so Event Horizon did not change it. Correct it and connect the agent again.`);
  }
  const { [SERVER]: old, ...others } = (config[section] ?? {}) as Record<string, unknown>;
  if (entry ? JSON.stringify(old) === JSON.stringify(entry) : old === undefined) return;
  config[section] = entry ? { ...others, [SERVER]: entry } : others;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const content = JSON.stringify(config, null, 2);
  await (isShared ? fsp.writeFile(file, content, 'utf8') : writePrivateFile(file, content));
}
