/**
 * One editor window as a process of its own: the real session, agent server and
 * host services, with a stub in place of the editor. multiProcess.test.ts
 * bundles this file, starts it with the path of a WindowConfig and sends commands.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentStateManager, MetricsEngine } from '@event-horizon/core';
import { CostTracker } from '../../../costTracker';
import * as server from '../../../eventServer';
import { FileReadCache } from '../../../fileReadCache';
import { HostMemory } from '../../../hostMemory';
import { createHostServices } from '../../../hostServices';
import { EH_PORT } from '../../../port';
import type { EventJournal } from '../../../session/eventJournal';
import { collectLegacySource } from '../../../session/legacyMerge';
import { SharedSession } from '../../../session/session';
import { StateHolder, type SharedManagers } from '../../../session/slices';
import type { SessionSnapshot } from '../../../session/stateHub';
import { readMedals, WebviewBus } from '../../../session/webviewBus';
import { serveTabs } from '../../../webviewProvider';
import { NO_MCP_CLIENTS } from '../../../mcpClients';
import { NO_VERIFY_APPROVALS } from '../../../verifyApprovals';

export interface WindowConfig {
  windowId: string;
  /** Temporary folder that contains every other path, the home folder included. */
  root: string;
  commonDir: string;
  /** Storage folder of the editor, which all its windows share. */
  storageDir: string;
  folder: string;
  port: number;
  /** One line per HostRecord, from all windows. */
  hostLog: string;
  /** What the editor saved before the shared session. */
  savedState: Record<string, unknown>;
}

/** `bound` follows the moment in which a window gets the port, `released` comes before it gives it back. */
export interface HostRecord {
  windowId: string;
  event: 'bound' | 'released';
  /** See `now`. */
  at: number;
}

export interface WindowStatus {
  role: string;
  problem: string | null;
  epoch: number;
  seq: number;
  lastEvent: number;
  /** IDs of all windows that this one knows. */
  windows: string[];
  databaseOpen: boolean;
  token: string | null;
  toolCalls: Record<string, number>;
}

export interface WindowCommands {
  start: { params: undefined; result: void };
  status: { params: undefined; result: WindowStatus };
  state: { params: undefined; result: SessionSnapshot };
  /** Names of the tools in the stored tool calls since a time. Call it when the database is open. */
  storedTools: { params: number; result: string[] };
  /** IDs of all stored events that are no tool calls. */
  storedEvents: { params: undefined; result: string[] };
  /** The editor closes the window; the process ends afterwards. */
  close: { params: undefined; result: void };
  /** Blocks the process, like a window that hangs, while the file exists. */
  hang: { params: string; result: void };
}

export interface CommandMessage {
  id: number;
  command: keyof WindowCommands;
  params?: unknown;
}

export interface CommandAnswer {
  id: number;
  result?: unknown;
  error?: string;
}

/** Microseconds on a clock that all processes of a computer share. */
const now = (): number => Number(process.hrtime.bigint() / 1000n);

const MAX_HANG_MS = 60_000;

/** Nothing here may reach the files of the person who runs the tests, or their open editors. */
function assertIsolated({ root, commonDir, storageDir, folder, hostLog, port }: WindowConfig): void {
  const isInside = (target: string): boolean => {
    const relative = path.relative(root, target);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  const variables = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'].map((name) => process.env[name] ?? '');
  const outside = [os.homedir(), ...variables, commonDir, storageDir, folder, hostLog].filter((target) => !isInside(target));
  if (outside.length > 0) throw new Error(`Not in the temporary folder: ${outside.join(', ')}`);
  // userInfo() asks the operating system and not the environment.
  if (isInside(os.userInfo().homedir)) throw new Error('The temporary folder contains the real home folder');
  if (port === EH_PORT) throw new Error('The port belongs to the real session');
}

function createWindow(config: WindowConfig) {
  const { windowId, commonDir, storageDir, folder, port } = config;
  const listener = () => ({ dispose: () => {} });
  Object.assign(vscode.workspace, {
    onDidChangeConfiguration: listener,
    onDidChangeWorkspaceFolders: listener,
    findFiles: () => Promise.resolve([]),
    workspaceFolders: [{ uri: vscode.Uri.file(folder), name: path.basename(folder), index: 0 }],
  });
  Object.assign(vscode.window, {
    showErrorMessage: (text: string) => {
      console.error(text);
      return Promise.resolve(undefined);
    },
  });

  const managers: SharedManagers = {
    agents: new AgentStateManager(),
    metrics: new MetricsEngine(),
    plans: server.planBoardManager,
    messages: server.messageQueue,
    locks: server.lockManager,
    roles: server.roleManager,
    profiles: server.agentProfiler,
    knowledge: server.sharedKnowledge,
    sessions: server.sessionStore,
    heartbeats: server.heartbeatManager,
    worktrees: server.worktreeManager,
    budgets: server.budgetManager,
    modelTiers: server.modelTierManager,
    traces: server.traceStore,
    tokens: server.tokenAnalyzer,
    costs: new CostTracker(),
    workers: server.spawnRegistry,
    fileActivity: server.fileActivityTracker,
    hostMemory: new HostMemory(),
    verifyApprovals: new StateHolder(NO_VERIFY_APPROVALS),
    mcpClients: new StateHolder(NO_MCP_CLIENTS),
    medals: new StateHolder(readMedals(null)),
    singularity: new StateHolder<Record<string, unknown> | null>(null),
    signingToken: new StateHolder<string | null>(null),
  };
  const bus = new WebviewBus({ windowId, show: () => {} });
  server.initMcpServer({ agentStateManager: managers.agents, metricsEngine: managers.metrics });

  /** Written at once, because this process may be killed at any time. */
  let hasPort = false;
  const record = (event: HostRecord['event']): void => {
    hasPort = event === 'bound';
    fs.appendFileSync(config.hostLog, `${JSON.stringify({ windowId, event, at: now() } satisfies HostRecord)}\n`);
  };
  const session: SharedSession = new SharedSession({
    window: { windowId, editorName: path.basename(storageDir), extensionVersion: '3.5.0', folders: [folder] },
    commonDir,
    port,
    managers,
    bus,
    server: {
      ...server,
      startEventServer: async (...args) => {
        const bound = await server.startEventServer(...args);
        record('bound');
        return bound;
      },
      stopEventServer: () => {
        if (hasPort) record('released');
        return server.stopEventServer();
      },
    },
    createServices: (parts) => createHostServices({
      ...parts,
      managers,
      globalState: { get: () => undefined, update: () => Promise.resolve() } as never,
      folders: () => parts.windows.allFolders(),
      bus,
      server: { broadcast: server.wsBroadcast, setEventSearch: () => {}, setProjectGraph: () => {}, setGraphBridge: () => {} },
      fileReadCache: new FileReadCache(),
      hooks: {
        agents: [], writeLockScripts: async () => {}, writeSkills: async () => {}, findUnconfigured: async () => [], nudgeAgents: async () => {},
      },
      watchPlanFile: () => ({ onDidChange: () => {}, onDidCreate: () => {}, onDidDelete: () => {}, dispose: () => {} }),
      readTelemetryBackup: async () => null,
    }),
    legacySource: () => collectLegacySource((key) => config.savedState[key], storageDir),
    applySettings: () => {},
  });
  server.setMcpOnEvent(session.services.onAgentEvent);
  serveTabs(bus, managers, session.services);
  return { session, managers };
}

function main(): void {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) as WindowConfig;
  assertIsolated(config);
  const { session, managers } = createWindow(config);

  const commands: { [K in keyof WindowCommands]: (params: WindowCommands[K]['params']) => WindowCommands[K]['result'] | Promise<WindowCommands[K]['result']> } = {
    start: () => session.start(),
    status: () => {
      const { coordinator, hub } = session;
      return {
        role: coordinator.role,
        problem: coordinator.blockedReason && `${coordinator.blockedReason} ${coordinator.blockedDetail ?? ''}`.trim(),
        epoch: hub.epoch,
        seq: hub.seq,
        lastEvent: (session as unknown as { journal: EventJournal }).journal.last,
        windows: session.registry.all().map((window) => window.windowId).sort(),
        databaseOpen: session.services.database !== null,
        token: managers.signingToken.get(),
        toolCalls: Object.fromEntries(managers.metrics.getAllMetrics().map((m) => [m.agentId, m.toolCalls])),
      };
    },
    state: () => session.hub.snapshot(),
    storedTools: (since) =>
      session.services.database!.queryEvents({ type: 'tool.call', limit: 100_000, since }).map((event) => String(event.payload.toolName)),
    storedEvents: () =>
      session.services.database!.queryEvents({ limit: 100_000 }).filter((event) => event.type !== 'tool.call').map((event) => event.id),
    close: () => session.stop(),
    hang: (file) => {
      const deadline = Date.now() + MAX_HANG_MS;
      const cell = new Int32Array(new SharedArrayBuffer(4));
      // After the answer has left.
      setTimeout(() => { while (fs.existsSync(file) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 5); }, 20);
    },
  };

  process.on('message', ({ id, command, params }: CommandMessage) => {
    void (async () => {
      const answer: CommandAnswer = { id };
      try {
        answer.result = await commands[command](params as never);
      } catch (err) {
        answer.error = err instanceof Error ? err.stack ?? err.message : String(err);
      }
      process.send!(answer, () => { if (command === 'close') process.exit(0); });
    })();
  });
  // The test run has ended without closing this window.
  process.on('disconnect', () => process.exit(1));
}

main();
