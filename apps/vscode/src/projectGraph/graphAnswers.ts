/**
 * The answers of `eh_query_graph`. Agents pay for each token of them, so paths
 * count from the project folder and are stated once, and what an agent did not
 * ask for is only counted.
 */

import { AnswerBase } from '../compactAnswer.js';
import { findModule } from './graphPaths.js';
import type { GraphNode, GraphNodeType, GraphTag, RelationType } from './index.js';
import { NodeRows, findNamed, isPlaceholder, nameOf } from './nodeNames.js';
import type { Direction, GraphQueryEngine, NeighborEntry } from './queryEngine.js';
import { isTestFile } from './searchIndex.js';
import type { ProjectGraphStore } from './store.js';

const MAX_LIMIT = 200;
const MAX_SUGGESTIONS = 3;
const MAX_MEANINGS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the nodes at the other end of an edge are for the node in question. */
const SECTIONS: Record<string, string> = {
  'calls in': 'callers', 'calls out': 'callees',
  'member_of in': 'members', 'member_of out': 'memberOf',
  'imports in': 'importedBy', 'imports out': 'imports',
  'extends in': 'extendedBy', 'extends out': 'extends',
  'implements in': 'implementedBy', 'implements out': 'implements',
  'references in': 'mentionedIn', 'references out': 'mentions',
  'rationale_for in': 'reasons', 'authored in': 'changedBy', 'touched in': 'readBy',
};

export interface GraphQuestion {
  op: string;
  query?: string;
  nodeId?: string;
  sourceId?: string;
  targetId?: string;
  filePath?: string;
  sinceMs?: number;
  depth?: number;
  type?: GraphNodeType;
  tag?: GraphTag;
  limit?: number;
  offset?: number;
  relationTypes?: RelationType[];
  direction?: Direction;
}

export interface GraphAnswer {
  answer: Record<string, unknown>;
  /** The files it names, for a note about changed ones. */
  files: Array<{ file: string; label: string }>;
}

/** Source before tests, otherwise as they are. */
function sourceFirst<T>(items: T[], nodeOf: (item: T) => GraphNode): T[] {
  const isTest = (item: T): number => Number(isTestFile(nodeOf(item).sourceFile ?? ''));
  return [...items].sort((a, b) => isTest(a) - isTest(b));
}

export function answerGraphQuestion(store: ProjectGraphStore, engine: GraphQueryEngine, root: string, question: GraphQuestion): GraphAnswer {
  return new Answerer(store, engine, root, question).answer();
}

class Answerer {
  private readonly base: AnswerBase;
  private readonly files = new Map<string, string>();

  constructor(
    private readonly store: ProjectGraphStore,
    private readonly engine: GraphQueryEngine,
    private readonly root: string,
    private readonly question: GraphQuestion,
  ) {
    this.base = new AnswerBase(root);
  }

  answer(): GraphAnswer {
    const answer = this.forOp();
    return {
      answer: { ...this.base.header(), ...answer },
      files: [...this.files].map(([file, label]) => ({ file, label })),
    };
  }

  private forOp(): Record<string, unknown> {
    const { op, query, nodeId, sourceId, targetId, filePath } = this.question;
    const needs = (name: string): Record<string, unknown> => ({ error: `${name} is required for op=${op}` });
    switch (op) {
      case 'search':
        return query ? this.search(query) : needs('query');
      case 'callers':
      case 'callees':
        return nodeId ? this.about(nodeId, (node) => this.calls(node, op === 'callers' ? 'in' : 'out')) : needs('node_id');
      case 'neighbors':
      case 'explain':
        return nodeId ? this.about(nodeId, (node) => (op === 'explain' ? this.explain(node) : this.neighbors(node))) : needs('node_id');
      case 'path':
        if (!sourceId) return needs('source_id');
        if (!targetId) return needs('target_id');
        return this.about(sourceId, (from) => this.about(targetId, (to) => this.path(from, to)));
      case 'recent_activity':
        return filePath ? this.recentActivity(filePath) : needs('file_path');
      default:
        return { error: `Unknown op: ${op}` };
    }
  }

  private rows(add: (rows: NodeRows) => void): NodeRows {
    const rows = new NodeRows(this.store, this.base);
    add(rows);
    for (const [file, label] of rows.files) this.files.set(file, label);
    return rows;
  }

  /** The part of the results that the agent gets, and how it gets more. */
  private part<T>(items: T[], standard: number): { shown: T[]; rest: Record<string, number> } {
    const limit = Math.min(Math.max(Math.floor(this.question.limit ?? standard), 1), MAX_LIMIT);
    const offset = Math.max(Math.floor(this.question.offset ?? 0), 0);
    const end = offset + limit;
    return { shown: items.slice(offset, end), rest: end < items.length ? { total: items.length, nextOffset: end } : {} };
  }

  private about(given: string, tell: (node: GraphNode) => Record<string, unknown>): Record<string, unknown> {
    const nodes = findNamed(this.store, given, this.root);
    if (nodes.length === 1) return tell(nodes[0]);
    if (nodes.length > 1) {
      return {
        error: `${nodes.length} nodes have the name ${given}. Pass one as path:line.`,
        nodes: this.rows((rows) => nodes.slice(0, MAX_MEANINGS).forEach((node) => rows.add(node))),
      };
    }
    const similar = this.store.searchNodes(given, { onlyKnown: true, limit: MAX_SUGGESTIONS });
    return {
      error: `Not in the graph: ${given}. Constants, components in JSX and text are not: use grep for them.`,
      ...(similar.length > 0 && { similar: this.rows((rows) => similar.forEach((node) => rows.add(node))) }),
    };
  }

  private search(query: string): Record<string, unknown> {
    const { type, tag, limit = 10, offset = 0 } = this.question;
    const { nodes, total } = this.store.findNodes(query, {
      type, tag, onlyKnown: tag !== 'INFERRED', limit: Math.min(Math.max(limit, 1), MAX_LIMIT), offset: Math.max(offset, 0),
    });
    if (nodes.length === 0) return { found: {}, note: 'Nothing found. Constants and text are not in the graph: use grep for them.' };
    const names = query.match(/[\w$.:/-]+/g) ?? [];
    const end = offset + nodes.length;
    return {
      found: this.rows((rows) => {
        for (const node of nodes) {
          // Where a switch handles the name that was searched.
          const cases = (node.properties.cases ?? {}) as Record<string, number>;
          const handled = names.find((name) => Object.hasOwn(cases, name));
          rows.add(node, handled ? { suffix: ` case ${handled}`, lines: [cases[handled]] } : {});
        }
      }),
      ...(end < total && { total, nextOffset: end }),
    };
  }

  private calls(node: GraphNode, direction: 'in' | 'out'): Record<string, unknown> {
    const { depth = 1, tag } = this.question;
    const levels = this.engine.callLevels(node.id, Math.min(Math.max(Math.floor(depth), 1), 6), direction);
    const all = levels.flatMap((calls, i) => sourceFirst(calls, (call) => call.node).map((call) => ({ ...call, level: i + 1 })));
    const unknown = all.filter((call) => isPlaceholder(call.node));
    const { shown, rest } = this.part(tag === 'INFERRED' ? unknown : all.filter((call) => !isPlaceholder(call.node)), 40);
    const byLevel: Record<string, NodeRows> = {};
    for (let level = 1; level <= levels.length; level++) {
      const calls = shown.filter((call) => call.level === level);
      if (calls.length === 0) continue;
      const key = level === 1 ? (direction === 'in' ? 'callers' : 'callees') : `depth ${level}`;
      byLevel[key] = this.rows((rows) => calls.forEach((call) =>
        rows.add(call.node, { isGuess: call.isGuess, ...(direction === 'in' && { lines: call.lines }) })));
    }
    return {
      of: this.place(node),
      ...(shown.length === 0 && { [direction === 'in' ? 'callers' : 'callees']: {} }),
      ...(all.length === 0 && direction === 'in' && { note: `None found. Calls through interfaces or callbacks can be missing: grep ${node.label} to be sure.` }),
      ...byLevel,
      ...rest,
      ...(tag !== 'INFERRED' && direction === 'out' && unknown.length > 0 && { unresolved: unknown.length }),
    };
  }

  private place(node: GraphNode): string {
    if (!node.sourceFile) return node.id;
    const label = this.base.path(node.sourceFile);
    this.files.set(node.sourceFile, label);
    const where = `${label}${node.sourceLocation ? `:${node.sourceLocation}` : ''}`;
    return node.type === 'module' ? where : `${nameOf(this.store, node)} ${where}`;
  }

  private neighbors(node: GraphNode): Record<string, unknown> {
    const { relationTypes, direction } = this.question;
    return { of: this.place(node), ...this.sections(this.engine.neighbors(node.id, { relationTypes, direction, limit: Infinity }), 20) };
  }

  private explain(node: GraphNode): Record<string, unknown> {
    const { docstring, params, decorators, kind, text } = node.properties;
    const told = { docstring, params, decorators, kind: node.type === 'class' ? kind : undefined, text };
    const declared = node.type === 'module' && node.sourceFile
      ? this.store.getNodesByFile(node.sourceFile).filter((other) => other.id !== node.id && !isPlaceholder(other)) : [];
    const top = declared.filter((other) => !this.store.getEdges({ sourceId: other.id, relationType: 'member_of', limit: 1 }).length);
    const { shown, rest } = this.part(top, 30);
    return {
      node: this.place(node),
      ...Object.fromEntries(Object.entries(told).filter(([, value]) => value && !(Array.isArray(value) && value.length === 0))),
      ...(top.length > 0 && { declares: shown.map((other) => `${nameOf(this.store, other)}:${other.sourceLocation}`), ...rest }),
      ...this.sections(this.engine.neighbors(node.id, { limit: Infinity }), 10),
    };
  }

  /** Groups what is around a node by what it is for the node. */
  private sections(entries: NeighborEntry[], standard: number): Record<string, unknown> {
    const groups = new Map<string, NeighborEntry[]>();
    for (const entry of entries) {
      const key = `${entry.edge.relationType} ${entry.direction}`;
      const name = SECTIONS[key] ?? key;
      const group = groups.get(name);
      if (group) group.push(entry);
      else groups.set(name, [entry]);
    }
    const sections: Record<string, unknown> = {};
    let unresolved = 0;
    let more: Record<string, number> = {};
    for (const [name, group] of groups) {
      const byNode = new Map<string, { node: GraphNode; lines: number[]; isGuess: boolean }>();
      for (const { node, edge } of group) {
        const line = parseInt(edge.sourceLocation ?? '', 10);
        const known = byNode.get(node.id);
        if (known) known.lines.push(line);
        else byNode.set(node.id, { node, lines: line ? [line] : [], isGuess: edge.relationType === 'calls' && edge.tag === 'INFERRED' });
      }
      const all = [...byNode.values()];
      const known = this.question.tag === 'INFERRED' ? all : all.filter(({ node }) => !isPlaceholder(node));
      unresolved += all.length - known.length;
      if (known.length === 0) continue;
      const { shown, rest } = this.part(sourceFirst(known, ({ node }) => node), standard);
      const rows = this.rows((to) => shown.forEach(({ node, lines, isGuess }) =>
        to.add(node, { isGuess, ...(name === 'callers' && { lines }) })));
      sections[name] = rows;
      if (rest.total) {
        sections[`${name}Total`] = rest.total;
        more = { nextOffset: rest.nextOffset };
      }
    }
    return { ...sections, ...more, ...(unresolved > 0 && { unresolved }) };
  }

  private path(from: GraphNode, to: GraphNode): Record<string, unknown> {
    const maxDepth = Math.min(Math.max(Math.floor(this.question.depth ?? 6), 1), 12);
    const nodes = this.engine.shortestPath(from.id, to.id, { maxDepth, relationTypes: this.question.relationTypes });
    if (nodes) return { path: nodes.map((node) => this.place(node)) };
    return { path: null, note: `No path of at most ${maxDepth} steps in this direction. Calls through interfaces or callbacks can be missing.` };
  }

  private recentActivity(file: string): Record<string, unknown> {
    const module = findModule(this.store, file, this.root);
    if (!module?.sourceFile) return { error: `Not in the graph: ${file}` };
    const { activities } = this.engine.recentActivity(module.sourceFile, this.question.sinceMs ?? Date.now() - DAY_MS);
    const { shown, rest } = this.part(activities, 20);
    return {
      of: this.place(module),
      activities: shown.map(({ properties: { agentId, timestamp, kind, status, taskId, note } }) =>
        Object.fromEntries(Object.entries({ agent: agentId, timestamp, what: kind ?? status, taskId, note }).filter(([, value]) => value))),
      ...rest,
    };
  }
}
