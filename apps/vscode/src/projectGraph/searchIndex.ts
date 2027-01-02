/**
 * Finds the nodes of a graph by words. sql.js comes without full-text search, so
 * this keeps an index in memory. Names are split at capital letters and
 * underscores, so `read cache` finds `FileReadCache`.
 */

import type { GraphNode, GraphNodeType } from './index.js';
import { forwardSlashes } from './graphPaths.js';
import { refText } from './typeChain.js';

/** How much a word counts, by the place where a node has it. */
const IN_NAME = 1;
const IN_CASE = 0.9;
const IN_FILE_NAME = 0.55;
const IN_OWNER = 0.5;
const IN_TEXT = 0.35;
const IN_FOLDER = 0.25;

/** How much a word of the query counts, by how close the word of the node is. */
const SAME = 1;
const SIMILAR = 0.7;
const CONTAINED = 0.4;

const TYPE_FACTOR: Partial<Record<GraphNodeType, number>> = { doc_section: 0.5, rationale: 0.6, concept: 0.8, knowledge: 0.8, agent_activity: 0.2 };
const MARKDOWN_FACTOR = 0.6;
const TEST_FACTOR = 0.4;
const PLACEHOLDER_FACTOR = 0.05;
const EXACT_NAME_FACTOR = 3;
const EXACT_NAME_IN_TEST_FACTOR = 1.5;
/** Nodes with a smaller part of the best score share only side words of the query. */
const RELEVANT = 0.25;

const STOP_WORDS = new Set((
  'the a an of in on to for and or is are be was were do does did how what which who whose where when why that this these those '
  + 'it its with from by as at into than then there can could should would will must may not no if so we you i me my our your '
  + 'add make fix change use used using bug code file files function class'
).split(' '));
const TEST_FILE = /(?:^|\/)(?:__tests__|__mocks__|tests?|spec|fixtures)\/|[._-](?:test|spec)s?\.[^/]+$|(?:^|\/)test_[^/]+$/i;

export const isTestFile = (file: string): boolean => TEST_FILE.test(forwardSlashes(file));

/** The words of a text in lower case: `readCache` gives `read` and `cache`. */
export function wordsOf(text: string): string[] {
  return text
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Names as they are written, such as `eh_query_graph`, in lower case. */
const wholeNames = (text: string): string[] =>
  (text.match(/[\p{L}\p{N}_$]+/gu) ?? []).map((name) => name.toLowerCase());

/** Whether two words have the same stem: `interceptor` and `interception`, `file` and `files`. */
function isSimilar(a: string, b: string): boolean {
  const longer = Math.max(a.length, b.length);
  let same = 0;
  while (same < longer && a[same] === b[same]) same++;
  return same >= 3 && longer - same <= (longer > 5 ? 0.35 * longer : 1);
}

interface Entry {
  id: string;
  type: GraphNodeType;
  tag: string;
  name: string;
  /** For what applies to all words of the node. */
  factor: number;
  isTest: boolean;
  isPlaceholder: boolean;
}

export type IndexedNode = Pick<GraphNode, 'id' | 'label' | 'type' | 'tag' | 'sourceFile' | 'properties'>;

export interface NodeFilter {
  type?: string;
  tag?: string;
  /** Without what the extractors could not resolve, such as the functions of libraries. */
  onlyKnown?: boolean;
}

export class SearchIndex {
  private entries: Array<Entry | null> = [];
  private readonly positions = new Map<string, number>();
  /** For each word, positions in `entries`, each followed by how much the word counts there. */
  private readonly postings = new Map<string, number[]>();

  add(node: IndexedNode): void {
    this.remove(node.id);
    const position = this.entries.length;
    const isPlaceholder = node.tag === 'INFERRED' && refText(node.id) !== null;
    const file = forwardSlashes(node.sourceFile ?? '');
    this.positions.set(node.id, position);
    this.entries.push({
      id: node.id,
      type: node.type,
      tag: node.tag,
      name: node.label.toLowerCase(),
      factor: isPlaceholder ? PLACEHOLDER_FACTOR
        : (TYPE_FACTOR[node.type] ?? 1) * (node.type === 'module' && /\.mdx?$/i.test(file) ? MARKDOWN_FACTOR : 1),
      isTest: TEST_FILE.test(file),
      isPlaceholder,
    });
    for (const [word, weight] of this.weigh(node, file, isPlaceholder)) {
      const list = this.postings.get(word);
      if (list) list.push(position, weight);
      else this.postings.set(word, [position, weight]);
    }
  }

  remove(id: string): void {
    const position = this.positions.get(id);
    if (position === undefined) return;
    // The postings keep it until the index is built again.
    this.entries[position] = null;
    this.positions.delete(id);
  }

  /** Whether so much was removed that a new index would be much smaller. */
  get isWorn(): boolean {
    return this.entries.length > 1000 && this.positions.size < this.entries.length / 2;
  }

  /** The ids of matching nodes, best first. */
  search(query: string, filter: NodeFilter = {}): string[] {
    const terms = termsOf(query);
    if (terms.size === 0) return [];
    const total = [...terms.values()].reduce((sum, weight) => sum + weight, 0);
    const scores = new Map<number, { score: number; matched: number }>();
    for (const [term, weight] of terms) {
      const best = this.match(term);
      const rarity = Math.log(1 + this.positions.size / Math.max(best.size, 1));
      for (const [position, value] of best) {
        const sum = scores.get(position);
        if (sum) {
          sum.score += weight * rarity * value;
          sum.matched += weight;
        } else {
          scores.set(position, { score: weight * rarity * value, matched: weight });
        }
      }
    }

    const wanted = query.trim().toLowerCase();
    const wantsTests = /\btests?\b/i.test(query);
    const found: Array<{ id: string; score: number }> = [];
    for (const [position, { score, matched }] of scores) {
      const entry = this.entries[position];
      if (!entry || (filter.type && entry.type !== filter.type) || (filter.tag && entry.tag !== filter.tag)) continue;
      if (filter.onlyKnown && entry.isPlaceholder) continue;
      found.push({
        id: entry.id,
        score: score * entry.factor * (0.3 + 0.7 * (matched / total))
          * (entry.isTest && !wantsTests ? TEST_FACTOR : 1)
          * (entry.name === wanted ? (entry.isTest ? EXACT_NAME_IN_TEST_FACTOR : EXACT_NAME_FACTOR) : 1),
      });
    }
    found.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const least = (found[0]?.score ?? 0) * RELEVANT;
    // Something the user typed a part of is a match, however common the word is.
    return (terms.size === 1 ? found : found.filter(({ score }) => score >= least)).map(({ id }) => id);
  }

  /** For each node with a word like this one, how much it counts. */
  private match(term: string): Map<number, number> {
    const best = new Map<number, number>();
    const take = (word: string, closeness: number): void => {
      const list = this.postings.get(word) ?? [];
      for (let i = 0; i < list.length; i += 2) {
        const value = list[i + 1] * closeness;
        if (this.entries[list[i]] && value > (best.get(list[i]) ?? 0)) best.set(list[i], value);
      }
    };
    take(term, SAME);
    for (const word of this.postings.keys()) if (word !== term && isSimilar(word, term)) take(word, SIMILAR);
    if (best.size === 0 && term.length >= 2) {
      for (const word of this.postings.keys()) if (word.includes(term)) take(word, CONTAINED);
    }
    return best;
  }

  private weigh(node: IndexedNode, file: string, isPlaceholder: boolean): Map<string, number> {
    const weights = new Map<string, number>();
    const put = (words: string[], weight: number): void => {
      for (const word of words) if (weight > (weights.get(word) ?? 0)) weights.set(word, weight);
    };
    const nameWords = wordsOf(node.label);
    put(wholeNames(node.label), IN_NAME);
    // Two of two words say more than two of eight.
    put(nameWords, IN_NAME / Math.max(nameWords.length, 1) ** 0.25);
    if (isPlaceholder) return weights;

    const folders = file.split('/');
    put(wordsOf(folders.pop() ?? ''), IN_FILE_NAME);
    put(folders.flatMap(wordsOf), IN_FOLDER);
    const { cases, names: _names, fields: _fields, parent: _parent, parentLabel, returns: _returns, alias: _alias, ...rest } = node.properties ?? {};
    for (const name of Object.keys(cases ?? {})) put([...wholeNames(name), ...wordsOf(name)], IN_CASE);
    if (typeof parentLabel === 'string') put(wordsOf(parentLabel), IN_OWNER);
    for (const value of Object.values(rest)) {
      for (const text of Array.isArray(value) ? value : [value]) if (typeof text === 'string') put(wordsOf(text), IN_TEXT);
    }
    return weights;
  }
}

/** The words to look for and how much each counts. */
function termsOf(query: string): Map<string, number> {
  const terms = new Map<string, number>();
  for (const word of wordsOf(query)) terms.set(word, 1);
  for (const name of wholeNames(query)) if (!terms.has(name)) terms.set(name, 2);
  const telling = [...terms].filter(([word]) => !STOP_WORDS.has(word));
  return telling.length > 0 ? new Map(telling) : terms;
}
