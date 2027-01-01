import * as path from 'path';
import type { AgentEvent } from '@event-horizon/core';
import { pathKey, realPath } from '../projectRoot.js';
import type { ProjectGraphLifecycle, ProjectGraphStore } from './index.js';
import type { KnowledgeEntry } from '../sharedKnowledge.js';

/** Takes agent events and changes of the shared knowledge. */
export interface GraphSink {
  ingestEvent(event: AgentEvent): void;
  ingestKnowledge(entry: KnowledgeEntry, op: 'write' | 'delete'): void;
}

const INGESTED_EVENTS = new Set<AgentEvent['type']>(['task.complete', 'task.fail', 'file.write', 'file.read']);

export interface ProjectEventBridgeDeps {
  graphs: Pick<ProjectGraphLifecycle, 'attachIfExists' | 'getStore'>;
  /** The project root, or null if it is unknown. */
  projectOfEvent(event: AgentEvent): Promise<string | null>;
  projectOfEntry(entry: KnowledgeEntry): Promise<string | null>;
}

/**
 * Writes each event and each knowledge entry to the graph of its own project
 * only, one after another. Without a known project or a graph it does nothing.
 */
export class ProjectEventBridge implements GraphSink {
  private readonly bridges = new Map<string, EventBridge>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ProjectEventBridgeDeps) {}

  ingestEvent(event: AgentEvent): void {
    if (INGESTED_EVENTS.has(event.type)) this.write(this.deps.projectOfEvent(event), (bridge) => bridge.ingestEvent(event));
  }

  ingestKnowledge(entry: KnowledgeEntry, op: 'write' | 'delete'): void {
    this.write(this.deps.projectOfEntry(entry), (bridge) => bridge.ingestKnowledge(entry, op));
  }

  private write(project: Promise<string | null>, ingest: (bridge: EventBridge) => void): void {
    const known = project.catch(() => null);
    this.queue = this.queue.then(async () => {
      const root = await known;
      if (root && (await this.deps.graphs.attachIfExists(root))) ingest(this.bridgeOf(root));
    }).catch((err: unknown) => console.warn('[Event Horizon] Could not add to a project graph:', err));
  }

  private bridgeOf(root: string): EventBridge {
    const key = pathKey(root);
    let bridge = this.bridges.get(key);
    if (!bridge) {
      bridge = new EventBridge(() => this.deps.graphs.getStore(root), { workspaceFolder: root });
      this.bridges.set(key, bridge);
    }
    return bridge;
  }
}

const KNOWLEDGE_NODE = 'knowledge:';

/** Makes the knowledge nodes of a graph match `entries`, which may have changed while it was closed. */
export function syncKnowledge(store: ProjectGraphStore, root: string, entries: KnowledgeEntry[]): void {
  const missing = new Map(entries.map((entry) => [`${KNOWLEDGE_NODE}${entry.key}`, entry]));
  const { nodes } = store.listNodes({ type: 'knowledge', offset: 0, limit: Number.MAX_SAFE_INTEGER });
  const bridge = new EventBridge(store, { workspaceFolder: root });
  for (const { id } of nodes) {
    if (!missing.delete(id) && id.startsWith(KNOWLEDGE_NODE)) bridge.deleteKnowledgeNode(store, id);
  }
  for (const entry of missing.values()) bridge.ingestKnowledge(entry, 'write');
}

/**
 * Writes live runtime data (agent events, shared knowledge mutations) into the
 * graph of one project. Looks up the store each time, because the graph can be
 * closed and opened again; without one it does nothing.
 */
export class EventBridge implements GraphSink {
  private getStore: () => ProjectGraphStore | null;
  private workspaceFolder: string;
  private agentLastActivity = new Map<string, { id: string; timestamp: number }>();
  private agentSessionStart = new Map<string, number>();

  /**
   * @param storeOrResolver A store, or a function that returns the open one.
   */
  constructor(
    storeOrResolver: ProjectGraphStore | (() => ProjectGraphStore | null),
    opts: { workspaceFolder: string },
  ) {
    this.getStore =
      typeof storeOrResolver === 'function'
        ? storeOrResolver
        : (): ProjectGraphStore | null => storeOrResolver;
    this.workspaceFolder = opts.workspaceFolder;
  }

  ingestEvent(event: AgentEvent): void {
    const store = this.getStore();
    if (!store) return;
    try {
      if (event.type === 'task.complete' || event.type === 'task.fail') {
        this.handleTaskEvent(store, event);
      } else if (event.type === 'file.write' || event.type === 'file.read') {
        this.handleFileEvent(store, event);
      }
    } catch {
      // Never crash the event pipeline
    }
  }

  ingestKnowledge(entry: KnowledgeEntry, op: 'write' | 'delete'): void {
    const store = this.getStore();
    if (!store) return;
    try {
      const nodeId = `${KNOWLEDGE_NODE}${entry.key}`;
      if (op === 'delete') {
        this.deleteKnowledgeNode(store, nodeId);
      } else {
        this.writeKnowledgeNode(store, nodeId, entry);
      }
    } catch {
      // Never crash
    }
  }

  private handleTaskEvent(store: ProjectGraphStore, event: AgentEvent): void {
    const now = Date.now();
    const nodeId = `activity:${event.id}`;
    const payload = event.payload as Record<string, unknown>;

    store.upsertNode({
      id: nodeId,
      label: `${event.agentId} ${event.type}`,
      type: 'agent_activity',
      properties: {
        taskId: payload['taskId'] ?? null,
        agentId: event.agentId,
        agentType: event.agentType,
        status: event.type === 'task.complete' ? 'complete' : 'failed',
        timestamp: event.timestamp,
        note: payload['note'] ?? null,
      },
      tag: 'EXTRACTED',
      confidence: 1.0,
      createdAt: now,
      updatedAt: now,
    });

    const existing = this.agentLastActivity.get(event.agentId);
    if (!existing || event.timestamp > existing.timestamp) {
      this.agentLastActivity.set(event.agentId, { id: nodeId, timestamp: event.timestamp });
    }
  }

  private handleFileEvent(store: ProjectGraphStore, event: AgentEvent): void {
    const payload = event.payload as Record<string, unknown>;
    const rawPath = (payload['path'] ?? payload['file'] ?? payload['filePath']) as string | undefined;
    if (!rawPath) return;

    const absPath = path.isAbsolute(rawPath)
      ? rawPath
      : path.join(this.workspaceFolder, rawPath);

    const moduleNodeId = this.moduleNodeId(store, absPath);

    // Never create edges to non-existent nodes (covers empty-graph case too)
    if (!moduleNodeId) {
      this.ensureActivityNode(store, event);
      return;
    }

    const activityNodeId = this.ensureActivityNode(store, event);
    const relationType: 'touched' | 'authored' = event.type === 'file.read' ? 'touched' : 'authored';
    const edgeId = `edge:${activityNodeId}:${moduleNodeId}:${relationType}`;
    const now = Date.now();

    store.upsertEdge({
      id: edgeId,
      sourceId: activityNodeId,
      targetId: moduleNodeId,
      relationType,
      tag: 'EXTRACTED',
      confidence: 1.0,
      createdAt: now,
    });
  }

  /** Module IDs contain the path as the scanner found it, with forward slashes. */
  private moduleNodeId(store: ProjectGraphStore, file: string): string | undefined {
    for (const spelling of [file, realPath(file)]) {
      for (const id of [`module:${spelling}`, `module:${spelling.replace(/\\/g, '/')}`]) {
        if (store.getNodeById(id)) return id;
      }
    }
    return undefined;
  }

  private ensureActivityNode(store: ProjectGraphStore, event: AgentEvent): string {
    const lastActivity = this.agentLastActivity.get(event.agentId);
    // A new build starts with an empty graph.
    if (lastActivity && store.getNodeById(lastActivity.id)) return lastActivity.id;

    if (!this.agentSessionStart.has(event.agentId)) {
      this.agentSessionStart.set(event.agentId, event.timestamp);
    }
    const sessionStart = this.agentSessionStart.get(event.agentId)!;
    const syntheticId = `activity:session:${event.agentId}:${sessionStart}`;

    if (!store.getNodeById(syntheticId)) {
      const now = Date.now();
      store.upsertNode({
        id: syntheticId,
        label: `${event.agentId} session`,
        type: 'agent_activity',
        properties: {
          agentId: event.agentId,
          kind: 'session',
          timestamp: sessionStart,
        },
        tag: 'EXTRACTED',
        confidence: 1.0,
        createdAt: now,
        updatedAt: now,
      });
    }

    this.agentLastActivity.set(event.agentId, { id: syntheticId, timestamp: sessionStart });
    return syntheticId;
  }

  private writeKnowledgeNode(store: ProjectGraphStore, nodeId: string, entry: KnowledgeEntry): void {
    const now = Date.now();

    // Delete prior references edges before re-writing to avoid stale links
    const priorEdges = store.getEdges({ sourceId: nodeId, relationType: 'references' });
    for (const edge of priorEdges) {
      store.deleteEdge(edge.id);
    }

    store.upsertNode({
      id: nodeId,
      label: entry.key,
      type: 'knowledge',
      properties: {
        key: entry.key,
        scope: entry.scope,
        author: entry.author,
        tier: entry.tier ?? null,
        validUntil: entry.validUntil ?? null,
      },
      tag: 'EXTRACTED',
      confidence: 1.0,
      createdAt: now,
      updatedAt: now,
    });

    // Emit references edges to function nodes for each backticked identifier
    const backtickPattern = /`([^`]+)`/g;
    let match: RegExpExecArray | null;
    while ((match = backtickPattern.exec(entry.value)) !== null) {
      const identifier = match[1].trim();
      if (!identifier) continue;
      const hits = store.searchNodes(identifier, { type: 'function' });
      for (const node of hits) {
        store.upsertEdge({
          id: `edge:${nodeId}:${node.id}:references`,
          sourceId: nodeId,
          targetId: node.id,
          relationType: 'references',
          tag: 'INFERRED',
          confidence: 0.6,
          createdAt: now,
        });
      }
    }
  }

  deleteKnowledgeNode(store: ProjectGraphStore, nodeId: string): void {
    const edges = store.getEdges({ sourceId: nodeId });
    for (const edge of edges) {
      store.deleteEdge(edge.id);
    }
    store.deleteNode(nodeId);
  }
}
