/**
 * Context curator: the part of a project graph that matters for a task, as one
 * answer for an agent.
 *
 * It starts with the nodes that the words of the task find, adds what they call,
 * what calls them and the classes they belong to, and then recent agent activity
 * and shared knowledge. The best of it goes into the answer until the budget is
 * used. The budget counts the whole answer as it is sent, with all names and
 * paths, and the answer says how much did not fit.
 */

import { AnswerBase } from '../compactAnswer.js';
import type { FileReadCache } from '../fileReadCache.js';
import { findModule } from './graphPaths.js';
import type { GraphNode, RelationType } from './index.js';
import { isPlaceholder, nameOf } from './nodeNames.js';
import type { GraphQueryEngine } from './queryEngine.js';
import { isTestFile } from './searchIndex.js';
import type { ProjectGraphStore } from './store.js';

const RELATIONS: RelationType[] = ['calls', 'member_of', 'extends', 'implements', 'references'];
const MAX_FOUND = 15;
const MAX_NEIGHBORS = 40;
const MAX_CALLS = 20;
const MAX_ACTIVE_FILES = 5;
const MAX_KNOWLEDGE = 5;
const MAX_ACTIVITY = 5;
const ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CHARS_PER_TOKEN = 4;
/** Less does not hold the frame of an answer. */
export const MIN_BUDGET = 200;

/** How much a node counts that the task names or finds, and one next to it. */
const NAMED = 1.5;
const NEIGHBOR = 0.3;
const TEST_FACTOR = 0.4;
/** Nodes that count less are noise, even if they would fit. */
const MIN_SCORE = 0.1;

export interface CurateInput {
  taskDescription: string;
  /** In tokens of four characters. */
  tokenBudget: number;
  seedFiles?: string[];
  includeActivity?: boolean;
  includeKnowledge?: boolean;
  /** Something the answer has to say, which counts too. */
  note?: (files: Array<{ file: string; label: string }>) => string | undefined;
}

export interface CuratedContext {
  relativeTo?: string;
  note?: string;
  /** Names with their lines by file. The first files matter most. */
  files: Record<string, string[]>;
  /** Calls between them. */
  calls?: string[];
  knowledge?: string[];
  activity?: Record<string, string>;
  /** Files of the answer that `eh_get_cached_read` has, with their tokens. */
  cached?: Record<string, number>;
  /** How much did not fit. */
  cut?: Record<string, number>;
  /** The size of this answer. */
  tokens: number;
}

const tokensOf = (answer: CuratedContext): number => Math.ceil(JSON.stringify(answer).length / CHARS_PER_TOKEN);

export class ContextCurator {
  constructor(
    private readonly engine: GraphQueryEngine,
    private readonly store: ProjectGraphStore,
    private readonly root: string,
    private readonly fileReadCache?: FileReadCache,
  ) {}

  curate(input: CurateInput): CuratedContext {
    const budget = Math.max(Math.floor(input.tokenBudget), MIN_BUDGET);
    const base = new AnswerBase(this.root);
    const { scores, calls } = this.collect(input);
    const byFile = this.rank(scores);

    const files: CuratedContext['files'] = {};
    // The frame is there from the start, so that it is never what does not fit.
    const reserved: CuratedContext = {
      relativeTo: this.root, files, cut: { nodes: 9999, calls: 99, knowledge: 99, activity: 99, cached: 99 }, tokens: 99999,
    };
    const answer: CuratedContext = { ...reserved };
    const cut: Record<string, number> = {};
    /** Undoes an addition that does not fit, and counts it. */
    const fits = (what: string, undo: () => void): boolean => {
      if (tokensOf(answer) <= budget) return true;
      undo();
      cut[what] = (cut[what] ?? 0) + 1;
      return false;
    };

    const addRows = (key: 'calls' | 'knowledge', rows: string[]): void => {
      for (const row of rows) {
        const list = (answer[key] ??= []);
        list.push(row);
        fits(key, () => {
          list.pop();
          if (list.length === 0) delete answer[key];
        });
      }
    };
    // It is short, and nothing else can tell it.
    if (input.includeKnowledge !== false) addRows('knowledge', this.knowledge(input.taskDescription));

    const labels = new Map<string, string>();
    const included = new Set<string>();
    const note = (): string | undefined => input.note?.([...labels].map(([file, label]) => ({ file, label })));
    for (const { file, nodes } of byFile) {
      const label = base.path(file);
      for (const node of nodes) {
        const isNew = files[label] === undefined;
        const list = (files[label] ??= []);
        labels.set(file, label);
        if (node.type !== 'module') list.push(`${nameOf(this.store, node)}${node.sourceLocation ? `:${node.sourceLocation}` : ''}`);
        answer.note = note();
        const isIn = fits('nodes', () => {
          if (node.type !== 'module') list.pop();
          if (isNew) {
            delete files[label];
            labels.delete(file);
          }
        });
        if (isIn) included.add(node.id);
      }
    }
    answer.note = note();

    addRows('calls', [...new Set(calls
      .filter(({ from, to }) => included.has(from.id) && included.has(to.id))
      .map(({ from, to }) => `${from.label} > ${to.label}`))].slice(0, MAX_CALLS));

    const addEntries = <T extends string | number>(key: 'activity' | 'cached', entries: Array<[string, T]>): void => {
      for (const [name, value] of entries) {
        const group = (answer[key] ??= {}) as Record<string, string | number>;
        group[name] = value;
        fits(key, () => {
          delete group[name];
          if (Object.keys(group).length === 0) delete answer[key];
        });
      }
    };
    if (input.includeActivity !== false) addEntries('activity', this.activity([...labels].slice(0, MAX_ACTIVE_FILES)));
    addEntries('cached', [...labels].flatMap(([file, label]) => {
      const entry = this.fileReadCache?.get(file);
      return entry ? [[label, entry.tokenEstimate] as [string, number]] : [];
    }));

    delete answer.cut;
    const { tokens: _, ...rest } = { ...answer, ...base.header(), ...(Object.keys(cut).length > 0 && { cut }) } as CuratedContext;
    if (rest.note === undefined) delete rest.note;
    const result: CuratedContext = { ...rest, tokens: 0 };
    result.tokens = tokensOf({ ...result, tokens: tokensOf(result) });
    return result;
  }

  /** The nodes that may matter, with how much, and the calls between them. */
  private collect({ taskDescription, seedFiles = [] }: CurateInput): { scores: Map<GraphNode, number>; calls: Array<{ from: GraphNode; to: GraphNode }> } {
    const nodes = new Map<string, GraphNode>();
    const scores = new Map<GraphNode, number>();
    const raise = (node: GraphNode, score: number): GraphNode => {
      const known = nodes.get(node.id) ?? node;
      nodes.set(node.id, known);
      scores.set(known, Math.max(scores.get(known) ?? 0, score));
      return known;
    };
    const weigh = (node: GraphNode, score: number): number => score * (isTestFile(node.sourceFile ?? '') ? TEST_FACTOR : 1);
    const isCode = (node: GraphNode): boolean => node.sourceFile !== undefined && node.type !== 'agent_activity' && !isPlaceholder(node);

    for (const file of seedFiles) {
      const module = findModule(this.store, file, this.root);
      if (module) raise(module, NAMED);
    }
    for (const name of namesIn(taskDescription)) {
      for (const node of this.store.getNodesByLabel(name).filter(isCode)) raise(node, weigh(node, NAMED));
    }
    // The search has placed tests and documents behind already.
    this.store.searchNodes(taskDescription, { onlyKnown: true, limit: MAX_FOUND * 2 })
      .filter(isCode).slice(0, MAX_FOUND)
      .forEach((node, i) => raise(node, 1 - i / (MAX_FOUND * 1.5)));

    const calls: Array<{ from: GraphNode; to: GraphNode }> = [];
    for (const [seed, score] of [...scores]) {
      for (const { node, edge, direction } of this.engine.neighbors(seed.id, { relationTypes: RELATIONS, limit: MAX_NEIGHBORS })) {
        if (!isCode(node)) continue;
        const near = raise(node, weigh(node, score * NEIGHBOR));
        if (edge.relationType === 'calls') calls.push(direction === 'out' ? { from: seed, to: near } : { from: near, to: seed });
      }
    }
    return { scores, calls };
  }

  /** The nodes by file. A file counts as much as its best node and a little for the others. */
  private rank(scores: Map<GraphNode, number>): Array<{ file: string; nodes: GraphNode[] }> {
    const byFile = new Map<string, Array<{ node: GraphNode; score: number }>>();
    for (const [node, score] of scores) {
      if (!node.sourceFile || score < MIN_SCORE) continue;
      const list = byFile.get(node.sourceFile);
      if (list) list.push({ node, score });
      else byFile.set(node.sourceFile, [{ node, score }]);
    }
    return [...byFile]
      .map(([file, list]) => {
        list.sort((a, b) => b.score - a.score);
        const weight = list.reduce((sum, { score }, i) => sum + score / (i === 0 ? 1 : 10), 0);
        return { file, weight, nodes: list.map(({ node }) => node) };
      })
      .sort((a, b) => b.weight - a.weight);
  }

  private knowledge(task: string): string[] {
    return this.store.searchNodes(task, { type: 'knowledge', limit: MAX_KNOWLEDGE }).map((node) => node.label);
  }

  /** Which agents worked on a file in the last days. */
  private activity(files: Array<[string, string]>): Array<[string, string]> {
    const since = Date.now() - ACTIVITY_WINDOW_MS;
    return files.flatMap(([file, label]) => {
      const { agents } = this.engine.recentActivity(file, since);
      return agents.length > 0 ? [[label, agents.slice(0, MAX_ACTIVITY).join(', ')] as [string, string]] : [];
    });
  }
}

/** Names of code in a text: in backticks, with capital letters inside, or with underscores. */
function namesIn(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/`([^`]+)`/g)) names.add(match[1].trim().replace(/\(\)$/, ''));
  for (const match of text.matchAll(/\b(?:[a-z\d]+[A-Z]|[A-Z][a-z\d]+[A-Z])\w*\b|\b[a-zA-Z\d]+_\w+\b/g)) names.add(match[0]);
  return [...names].filter(Boolean);
}
