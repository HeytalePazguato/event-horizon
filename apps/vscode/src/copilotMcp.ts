/** Gives Copilot the MCP tools of Event Horizon without a file, from VS Code 1.101 on. */
import * as vscode from 'vscode';
import { accessHeaders } from './agentAccess.js';
import { EH_PORT } from './port.js';

/** The same as in package.json. */
const PROVIDER_ID = 'eventHorizon.mcp';

let changed: vscode.EventEmitter<void> | null = null;

export const canProvideMcpServer = (): boolean =>
  typeof (vscode as { lm?: Partial<typeof vscode.lm> }).lm?.registerMcpServerDefinitionProvider === 'function';

/** Call it after Copilot was connected or disconnected. */
export const copilotMcpChanged = (): void => changed?.fire();

export function provideCopilotMcp(isConnected: () => Promise<boolean>): vscode.Disposable | null {
  if (!canProvideMcpServer()) return null;
  changed = new vscode.EventEmitter<void>();
  return vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
    onDidChangeMcpServerDefinitions: changed.event,
    provideMcpServerDefinitions: async () => (await isConnected()
      ? [new vscode.McpHttpServerDefinition('event-horizon', vscode.Uri.parse(`http://127.0.0.1:${EH_PORT}/mcp`))]
      : []),
    // Only now, because the editor may store what it got before.
    resolveMcpServerDefinition: async (server) => {
      if (server instanceof vscode.McpHttpServerDefinition) server.headers = { ...server.headers, ...await accessHeaders('copilot', 'refresh') };
      return server;
    },
  });
}
