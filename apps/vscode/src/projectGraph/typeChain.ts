/**
 * Where a called method belongs, as far as one file tells it. The extractors
 * write it as a short text, and the resolution pass follows that text through
 * the graph once all files are known.
 *
 * A text starts with a name of the file (a class, a function, an import), with
 * `this` or `super`, with `<./file.js>` for an imported module, or with `?` if
 * nothing is known. Then come `.member`, `()` for the result of a call and `[]`
 * for an element: `Session.graphs[].db.save`. In front of a type, `()` means a
 * function that returns it and `[]` a collection of it.
 */

import type { GraphNode, GraphNodeType } from './index.js';

export const UNKNOWN = '?';

const MAX_LENGTH = 160;
const GIVES_ELEMENT = new Set(['get', 'find', 'findLast', 'at', 'pop', 'shift']);
const GIVES_COLLECTION = new Set(['filter', 'slice', 'values', 'sort', 'reverse', 'concat', 'toSorted', 'toReversed']);

/** Goes one step further: `.member`, `()` or `[]`. */
export function step(base: string, next: string): string {
  if (base === UNKNOWN) return UNKNOWN;
  if (base.startsWith('()')) return next === '()' ? base.slice(2) : UNKNOWN;
  if (base.startsWith('[]')) {
    if (next === '[]') return base.slice(2);
    const method = next.slice(1);
    if (GIVES_ELEMENT.has(method)) return `()${base.slice(2)}`;
    return GIVES_COLLECTION.has(method) ? `()${base}` : UNKNOWN;
  }
  return base.length + next.length > MAX_LENGTH ? UNKNOWN : base + next;
}

/** The start and the steps of a text without a `()` or `[]` in front. Null if it is not one. */
export function parseChain(chain: string): { root: string; steps: string[] } | null {
  const root = /^(?:<[^>]*>|[^.()[\]<>\s]+)/.exec(chain)?.[0];
  if (!root) return null;
  const steps = chain.slice(root.length).match(/\.[^.()[\]\s]+|\(\)|\[\]/g) ?? [];
  return root.length + steps.join('').length === chain.length ? { root, steps } : null;
}

/** The text for the source of a receiver in PHP, Python or C#. `local` gives the type of a variable. */
export function chainOfSource(source: string, local: (name: string) => string | undefined): string {
  let text = source;
  // Arguments say nothing about the result. The innermost parentheses go first.
  for (let before = ''; before !== text;) {
    before = text;
    text = text.replace(/\([^()]*[^()\s][^()]*\)/g, '()');
  }
  text = text.replace(/\s+/g, '').replace(/\?->|->|::|\?\./g, '.').replace(/\$|!/g, '').replace(/\[[^[\]]+\]/g, '[]');
  const parsed = parseChain(text);
  if (!parsed || !/^[\p{L}_][\p{L}\p{N}_\\]*$/u.test(parsed.root)) return UNKNOWN;
  return parsed.steps.reduce(step, local(parsed.root) ?? parsed.root);
}

/** The types of the local variables, by block. */
export class LocalTypes {
  private blocks: Array<Map<string, string>> = [new Map()];

  get(name: string): string | undefined {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const type = this.blocks[i].get(name);
      if (type !== undefined) return type;
    }
    return undefined;
  }

  set(name: string, type: string): void {
    this.blocks[this.blocks.length - 1].set(name, type);
  }

  /** Forgets what `work` declares. */
  inBlock(work: () => void): void {
    this.blocks.push(new Map());
    try {
      work();
    } finally {
      this.blocks.pop();
    }
  }

  get isTopLevel(): boolean {
    return this.blocks.length === 1;
  }
}

/** What the names of a file mean outside of it, in `properties.names` of its module node. */
export interface FileNames {
  /** Imported names as `module#name`. The name `*` is the module itself. */
  imports?: Record<string, string>;
  /** Exported names that are declared under another name or in another file, as `module#name` or `#name`. */
  exports?: Record<string, string>;
  /** Modules of which all names are exported. */
  exportsAllOf?: string[];
  /** The types of variables that the whole file sees. */
  variables?: Record<string, string>;
}

const PLACEHOLDER_TYPES: Record<string, GraphNodeType> = { func: 'function', class: 'class', iface: 'interface', module: 'module' };

export interface RefText {
  /** `func`, `class`, `iface` or `module`. */
  kind: string;
  /** The part of the id after its kind, such as `Store.save`. */
  text: string;
  /** File ending of a language whose names are apart from those of the others, else empty. */
  language: string;
}

/** What a placeholder id such as `py:func_ref:Store.save` says. Null for any other id. */
export function refText(id: string): RefText | null {
  const match = /^(?:(php|py|cs):)?(func|class|iface|module)_ref:(.+)$/s.exec(id);
  return match && { kind: match[2], text: match[3], language: match[1] ? `.${match[1]}` : '' };
}

/** Stands for something that an extractor cannot find in the file it reads. */
export function makePlaceholder(id: string, now: number): GraphNode {
  const { kind, text } = refText(id) ?? { kind: 'func', text: id };
  return {
    id,
    label: kind === 'func' ? text.slice(text.lastIndexOf('.') + 1) : text,
    type: PLACEHOLDER_TYPES[kind],
    properties: {},
    tag: 'INFERRED',
    confidence: 0.6,
    createdAt: now,
    updatedAt: now,
  };
}
