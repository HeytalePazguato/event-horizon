/** Names a node briefly for an agent, and finds the node that an agent names. */

import type { AnswerBase } from '../compactAnswer.js';
import { findModule } from './graphPaths.js';
import type { GraphNode } from './index.js';
import { isTestFile } from './searchIndex.js';
import type { ProjectGraphStore } from './store.js';
import { refText } from './typeChain.js';

const KIND_WORDS: Partial<Record<GraphNode['type'], string>> = { function: '', doc_section: '# ' };

export const isPlaceholder = (node: GraphNode): boolean => node.tag === 'INFERRED' && refText(node.id) !== null;

const lineOf = (node: GraphNode): number => parseInt(node.sourceLocation ?? '', 10) || 0;

/** The class of a method. */
function ownerOf(store: ProjectGraphStore, node: GraphNode): GraphNode | null {
  if (node.type !== 'function') return null;
  const [edge] = store.getEdges({ sourceId: node.id, relationType: 'member_of', limit: 1 });
  return edge ? store.getNodeById(edge.targetId) : null;
}

/** `save`, `Store.save` or `class Store`. */
export function nameOf(store: ProjectGraphStore, node: GraphNode): string {
  const kind = node.properties.kind === 'type_alias' ? 'type ' : KIND_WORDS[node.type] ?? `${node.type} `;
  const owner = ownerOf(store, node);
  return `${kind}${owner ? `${owner.label}.` : ''}${node.label}`;
}

/** Nodes grouped by file, each with its name and lines, so that no path is repeated. */
export class NodeRows {
  private readonly rows: Record<string, string[]> = {};
  readonly files = new Map<string, string>();

  constructor(private readonly store: ProjectGraphStore, private readonly base: AnswerBase) {}

  /** `lines` are those of the calls instead of the one of the declaration. */
  add(node: GraphNode, { lines, isGuess = false, suffix = '' }: { lines?: number[]; isGuess?: boolean; suffix?: string } = {}): this {
    const at = [...new Set(lines ?? (lineOf(node) ? [lineOf(node)] : []))];
    const shown = at.slice(0, 5).join(',') + (at.length > 5 ? `+${at.length - 5}` : '');
    const where = shown && `:${shown}`;
    if (!node.sourceFile || isPlaceholder(node)) {
      // Nodes without a file, such as knowledge, can be named only by their id.
      (this.rows[''] ??= []).push(isPlaceholder(node) ? (refText(node.id)?.text ?? node.label) : node.id);
      return this;
    }
    const file = this.base.path(node.sourceFile);
    this.files.set(node.sourceFile, file);
    const list = (this.rows[file] ??= []);
    const text = node.type === 'module' ? (lines ? `top level${where}` : '') : `${nameOf(this.store, node)}${suffix}${where}`;
    if (text) list.push(isGuess ? `${text}?` : text);
    return this;
  }

  /** Only paths if nothing else is known about the files. */
  toJSON(): Record<string, string[]> | string[] {
    const entries = Object.entries(this.rows);
    return entries.every(([, list]) => list.length === 0) ? entries.map(([file]) => file) : entries.length === 1 && entries[0][0] === '' ? entries[0][1] : this.rows;
  }
}

/** Source before tests, code before documents. */
const rankOf = (node: GraphNode): number =>
  (node.type === 'doc_section' || node.type === 'concept' ? 2 : 0) + (isTestFile(node.sourceFile ?? '') ? 1 : 0);

function inFile(store: ProjectGraphStore, file: string, part: string): GraphNode[] {
  const nodes = store.getNodesByFile(file).filter((node) => node.type !== 'module');
  const line = /^\d+/.exec(part)?.[0];
  if (!line) return nodes.filter((node) => node.label === part || nameOf(store, node).endsWith(part));
  // The line of a call belongs to the function that starts above it.
  const above = nodes.filter((node) => lineOf(node) > 0 && lineOf(node) <= Number(line));
  const nearest = Math.max(...above.map(lineOf));
  return above.filter((node) => lineOf(node) === nearest);
}

/**
 * The nodes that an agent can mean by an id of the graph, `src/store.ts`,
 * `src/store.ts:120`, `src/store.ts:save`, `Store.save` or `save`.
 */
export function findNamed(store: ProjectGraphStore, given: string, root: string): GraphNode[] {
  const exact = store.getNodeById(given) ?? findModule(store, given, root);
  if (exact) return [exact];
  for (let at = given.lastIndexOf(':'); at > 1; at = given.lastIndexOf(':', at - 1)) {
    const file = findModule(store, given.slice(0, at), root)?.sourceFile;
    if (file) return inFile(store, file, given.slice(at + 1));
  }
  const dot = given.lastIndexOf('.');
  const member = dot > 0 ? store.getNodesByLabel(given.slice(dot + 1)).filter((node) => ownerOf(store, node)?.label === given.slice(0, dot)) : [];
  const nodes = (member.length > 0 ? member : store.getNodesByLabel(given)).filter((node) => !isPlaceholder(node));
  const best = Math.min(...nodes.map(rankOf));
  return nodes.filter((node) => rankOf(node) === best);
}
