/**
 * Finds what the placeholders of the extractors stand for, once all files of a
 * project are in the graph.
 *
 * An extractor reads one file. For an import, a base class or a call it writes an
 * edge to a placeholder such as `module_ref:./store.js`, `class_ref:Base` or
 * `func_ref:Session.store.save`, a text of `typeChain`. The same placeholder can
 * mean other things in other files, so each edge is looked up on its own, with
 * the names of the file it comes from:
 *
 *   1. imports, which need only the paths of the files
 *   2. base classes and interfaces, by the imports
 *   3. calls: the start of the text is looked up in the class or file, and each
 *      further step in the fields, methods and return types of what was found
 *
 * A call whose receiver stays unknown gets the only method of that name, if the
 * name has several words and is none of JavaScript. Such an edge is INFERRED.
 * Everything else keeps its placeholder, which says so honestly.
 *
 * Running the pass again changes nothing unless a file was scanned in between.
 */

import * as path from 'path';
import type { GraphEdge, GraphNode, GraphTag } from './index.js';
import { ModuleFiles, type PackageEntries } from './moduleFiles.js';
import type { ProjectGraphStore } from './store.js';
import { UNKNOWN, parseChain, refText, step, type FileNames, type RefText } from './typeChain.js';

/** Names that unrelated files share, so that even the only match may be wrong. */
const GENERIC_NAMES = new Set([
  'init', 'process', 'handle', 'get', 'set', 'value', 'update',
  'delete', 'add', 'run', 'parse', 'build', 'main', 'start', 'stop',
  'create', 'exec', 'apply', 'load', 'save', 'render', 'reset',
]);

const BUILT_IN_NAMES = new Set(
  [Object, Array, String, Number, Function, Map, Set, WeakMap, Promise, Date, RegExp, Uint8Array].flatMap((type) =>
    [...Object.getOwnPropertyNames(type), ...Object.getOwnPropertyNames(type.prototype)]),
);

const SELF = new Set(['this', 'self', 'cls', 'static']);
const PARENT = new Set(['super', 'base', 'parent']);
const MAX_ANCESTORS = 10;
const MAX_INDIRECTIONS = 12;

export interface ResolutionResult {
  /** Placeholders that are gone, because all edges have their real target. */
  merged: number;
  unresolved: number;
  totalRefs: number;
}

/** What a part of a text stands for. */
type Found =
  | { kind: 'node'; node: GraphNode }
  | { kind: 'type'; type: string; file: string | undefined }
  | { kind: 'module'; file: string }
  /** From a library, so nothing in this project. */
  | { kind: 'external' };

const EXTERNAL: Found = { kind: 'external' };

const RESOLVED_RELATIONS = new Set<string>(['calls', 'imports', 'extends', 'implements']);

const isType = (node: GraphNode): boolean => node.type === 'class' || node.type === 'interface';

function languageOf(file: string | undefined): string {
  const ext = path.extname(file ?? '').toLowerCase();
  return ext === '.php' || ext === '.py' || ext === '.cs' ? ext : '';
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const isMultiWord = (name: string): boolean => /[a-z\d][A-Z]|[^_]_[^_]/.test(name);

class Resolver {
  readonly nodes = new Map<string, GraphNode>();
  private readonly files: ModuleFiles;
  private readonly modules = new Map<string, GraphNode>();
  /** Functions and types by file and name. */
  private readonly declared = new Map<string, GraphNode[]>();
  /** Functions and types of the whole project by language and name. */
  private readonly named = new Map<string, GraphNode[]>();
  private readonly memberOf = new Map<string, string>();
  private readonly members = new Map<string, GraphNode[]>();
  private readonly parents = new Map<string, string[]>();
  private readonly implementers = new Map<string, string[]>();

  constructor(nodes: GraphNode[], edges: GraphEdge[], packages: PackageEntries) {
    for (const node of nodes) {
      this.nodes.set(node.id, node);
      if (node.tag !== 'EXTRACTED') continue;
      if (node.type === 'module' && node.sourceFile) this.modules.set(node.sourceFile, node);
      if (node.type === 'function' || isType(node)) {
        push(this.declared, `${node.sourceFile}\n${node.label}`, node);
        push(this.named, `${languageOf(node.sourceFile)}\n${node.label}`, node);
      }
    }
    for (const edge of edges) {
      const member = edge.relationType === 'member_of' ? this.nodes.get(edge.sourceId) : undefined;
      if (!member) continue;
      this.memberOf.set(edge.sourceId, edge.targetId);
      push(this.members, edge.targetId, member);
    }
    this.files = new ModuleFiles([...this.modules.keys()], packages);
  }

  /** The file that an import means. */
  imported(edge: GraphEdge, module: string): GraphNode | null {
    const file = edge.sourceFile && this.files.find(module, edge.sourceFile);
    return (file && this.modules.get(file)) || null;
  }

  /** The class or interface that another one is based on. */
  base(edge: GraphEdge, name: string): GraphNode | null {
    const found = this.evaluate(name, edge.sourceFile, null);
    return found?.kind === 'node' && isType(found.node) && found.node.id !== edge.sourceId ? found.node : null;
  }

  addBase(edge: GraphEdge): void {
    push(this.parents, edge.sourceId, edge.targetId);
    if (edge.relationType === 'implements') push(this.implementers, edge.targetId, edge.sourceId);
  }

  called(chain: string, file: string | undefined, callerId: string | null): { node: GraphNode; tag: GraphTag } | null {
    const scope = callerId === null ? null : this.classOf(callerId);
    const parsed = parseChain(chain);
    const language = languageOf(file);
    if (parsed && parsed.steps.length === 0) {
      const found = this.name(parsed.root, file, scope);
      if (found) return found.kind === 'node' && found.node.tag === 'EXTRACTED' ? { node: found.node, tag: 'EXTRACTED' } : null;
      // A module of TypeScript or Python says where its names come from.
      if (file && this.namesOf(file) && language !== '.php' && language !== '.cs') return null;
      if (GENERIC_NAMES.has(parsed.root)) return null;
      const all = (this.named.get(`${language}\n${parsed.root}`) ?? []).filter((node) => node.type === 'function');
      return all.length === 1 ? { node: all[0], tag: 'EXTRACTED' } : null;
    }

    const method = chain.slice(chain.lastIndexOf('.') + 1);
    const owner = this.evaluate(chain.slice(0, -method.length - 1), file, scope);
    if (owner?.kind === 'external' || owner?.kind === 'type') return null;
    const target = owner && this.member(owner, method);
    if (target?.kind === 'node' && target.node.type === 'function') return { node: target.node, tag: 'EXTRACTED' };
    if (owner?.kind === 'node') {
      // An interface: the class that implements it, if there is one only.
      const implementations = (this.implementers.get(owner.node.id) ?? []).flatMap((id) => this.ownMember(id, method) ?? []);
      if (implementations.length === 1) return { node: implementations[0], tag: 'EXTRACTED' };
      // A class without that method is not the right one, and neither is a guess.
      if (owner.node.type === 'class') return null;
    }
    if (chain.startsWith('[]') || !isMultiWord(method) || BUILT_IN_NAMES.has(method)) return null;
    const methods = (this.named.get(`${language}\n${method}`) ?? []).filter((node) => node.type === 'function' && this.memberOf.has(node.id));
    return methods.length === 1 ? { node: methods[0], tag: 'INFERRED' } : null;
  }

  private classOf(id: string): string | null {
    const node = this.nodes.get(id);
    return node && isType(node) ? id : this.memberOf.get(id) ?? null;
  }

  private namesOf(file: string): FileNames | undefined {
    return this.modules.get(file)?.properties.names as FileNames | undefined;
  }

  /** Follows a text from its first name on. `scope` is the class around it. */
  private evaluate(chain: string, file: string | undefined, scope: string | null, depth = 0): Found | null {
    if (chain.startsWith('()') || chain.startsWith('[]')) return { kind: 'type', type: chain, file };
    const parsed = depth < MAX_INDIRECTIONS ? parseChain(chain) : null;
    if (!parsed || parsed.root === UNKNOWN) return null;
    const { steps } = parsed;
    let found = this.name(parsed.root, file, scope, depth);
    // `super().save()` in Python
    const isParentCall = PARENT.has(parsed.root) && steps[0] === '()';
    for (const next of isParentCall ? steps.slice(1) : steps) {
      if (!found || found.kind === 'external') return found;
      if (found.kind === 'type') {
        const type: string = step(found.type, next);
        found = type === UNKNOWN ? null : this.evaluate(type, found.file, null, depth + 1);
      } else if (next === '()') {
        found = this.result(found, depth);
      } else {
        found = next === '[]' ? null : this.member(found, next.slice(1), depth);
      }
      // A getter gives its value without a call.
      if (found?.kind === 'node' && found.node.properties.getter) found = this.result(found, depth);
    }
    return found;
  }

  private result(called: Found, depth: number): Found | null {
    if (called.kind !== 'node') return null;
    // `Store()` in Python
    if (isType(called.node)) return called;
    const { returns } = called.node.properties;
    return typeof returns === 'string'
      ? this.evaluate(returns, called.node.sourceFile, this.classOf(called.node.id), depth + 1)
      : null;
  }

  /** What a name means in a file, or in one of its classes. */
  private name(name: string, file: string | undefined, scope: string | null, depth = 0): Found | null {
    if (depth > MAX_INDIRECTIONS) return null;
    const own = scope === null ? undefined : this.nodes.get(scope);
    if (SELF.has(name)) return own ? { kind: 'node', node: own } : null;
    if (PARENT.has(name)) return own ? this.parentsOf(own.id).map((node): Found => ({ kind: 'node', node }))[0] ?? null : null;
    const language = languageOf(file);
    if (name.startsWith('<')) {
      const target = file && this.files.find(name.slice(1, -1), file);
      return target ? { kind: 'module', file: target } : EXTERNAL;
    }
    // C# needs no `this` for the members of a class.
    const member = own && language === '.cs' ? this.member({ kind: 'node', node: own }, name, depth) : null;
    if (member) return member;
    if (file) {
      const found = this.inFile(name, file, depth);
      if (found) return found;
      if (language === '' && this.namesOf(file)) return null;
    }
    const types = (this.named.get(`${language}\n${name}`) ?? []).filter(isType);
    return types.length === 1 ? { kind: 'node', node: types[0] } : null;
  }

  private inFile(name: string, file: string, depth: number): Found | null {
    const nodes = this.declared.get(`${file}\n${name}`)?.filter((node) => !this.memberOf.has(node.id));
    // Functions in functions can share a name. A wrong one would be worse than none.
    if (nodes?.length === 1 || (nodes?.length && nodes.every(isType))) return { kind: 'node', node: nodes[0] };
    const names = this.namesOf(file);
    if (!names || nodes?.length) return null;
    const source = own(names.imports, name);
    if (source) return this.exported(source, file, depth);
    const type = own(names.variables, name);
    return type && type !== name ? this.evaluate(type, file, null, depth + 1) : null;
  }

  /** Follows `module#name` to where the name is declared. */
  private exported(source: string, file: string, depth: number): Found | null {
    const at = source.lastIndexOf('#');
    const [module, name] = [source.slice(0, at), source.slice(at + 1)];
    const target = module ? this.files.find(module, file) : file;
    if (!target) return languageOf(file) === '' ? EXTERNAL : null;
    if (name === '*') return { kind: 'module', file: target };
    const found = this.exportOf(target, name, depth);
    if (found) return found;
    // `from package import module` in Python
    const inside = languageOf(file) === '.py' ? this.files.find(`${module}${module.endsWith('.') ? '' : '.'}${name}`, file) : null;
    return inside ? { kind: 'module', file: inside } : null;
  }

  private exportOf(file: string, name: string, depth: number): Found | null {
    if (depth > MAX_INDIRECTIONS) return null;
    const names = this.namesOf(file);
    const source = own(names?.exports, name);
    if (source) return source.startsWith('#') ? this.inFile(source.slice(1), file, depth + 1) : this.exported(source, file, depth + 1);
    const here = this.inFile(name, file, depth + 1);
    if (here) return here;
    for (const module of names?.exportsAllOf ?? []) {
      const target = this.files.find(module, file);
      const found = target && target !== file ? this.exportOf(target, name, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }

  private parentsOf(id: string): GraphNode[] {
    return (this.parents.get(id) ?? []).flatMap((parent) => this.nodes.get(parent) ?? []);
  }

  private ownMember(type: string, name: string): GraphNode | undefined {
    return this.members.get(type)?.find((member) => member.label === name && member.tag === 'EXTRACTED');
  }

  /** A method, or what a field holds, also of a base class. */
  private member(owner: Found, name: string, depth = 0): Found | null {
    if (owner.kind === 'module') return this.exportOf(owner.file, name, depth);
    if (owner.kind !== 'node') return null;
    const queue = [owner.node];
    for (let i = 0; i < queue.length && i < MAX_ANCESTORS; i++) {
      const type = queue[i];
      const method = this.ownMember(type.id, name);
      if (method) return { kind: 'node', node: method };
      const field = own(type.properties.fields as Record<string, string> | undefined, name);
      if (field) return this.evaluate(field, type.sourceFile, type.id, depth + 1);
      const { alias } = type.properties;
      const meant = typeof alias === 'string' ? this.evaluate(alias, type.sourceFile, null, depth + 1) : null;
      if (meant?.kind === 'node') queue.push(meant.node);
      queue.push(...this.parentsOf(type.id));
    }
    return null;
  }
}

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  (record && Object.hasOwn(record, key) ? record[key] : undefined);

export function runResolution(store: ProjectGraphStore, packages: PackageEntries = new Map()): ResolutionResult {
  const nodes = store.allNodes();
  const edges = store.allEdges();
  const refs = new Map<string, RefText>();
  for (const node of nodes) {
    const ref = node.tag === 'INFERRED' ? refText(node.id) : null;
    if (ref) refs.set(node.id, ref);
  }
  const resolver = new Resolver(nodes, edges, packages);

  const pending = new Map<string, GraphEdge[]>();
  for (const edge of edges) if (refs.has(edge.targetId)) push(pending, edge.relationType, edge);
  const changes: Array<{ edgeId: string; ref: string; targetId: string; tag: GraphTag }> = [];
  const resolve = (edge: GraphEdge, target: GraphNode | null, tag: GraphTag = edge.tag): void => {
    if (!target) return;
    changes.push({ edgeId: edge.id, ref: edge.targetId, targetId: target.id, tag });
    edge.targetId = target.id;
  };
  const textOf = (edge: GraphEdge): string => refs.get(edge.targetId)?.text ?? '';

  for (const edge of pending.get('imports') ?? []) resolve(edge, resolver.imported(edge, textOf(edge)));
  for (const relation of ['extends', 'implements']) {
    for (const edge of pending.get(relation) ?? []) resolve(edge, resolver.base(edge, textOf(edge)));
  }
  for (const edge of edges) if (edge.relationType === 'extends' || edge.relationType === 'implements') resolver.addBase(edge);
  for (const edge of pending.get('calls') ?? []) {
    const called = resolver.called(textOf(edge), edge.sourceFile, edge.sourceId);
    if (called) resolve(edge, called.node, called.tag);
  }
  store.retargetEdges(changes);

  const waiting = new Set<string>();
  const touched = new Set<string>();
  for (const edge of edges) {
    if (refs.has(edge.targetId)) (RESOLVED_RELATIONS.has(edge.relationType) ? waiting : touched).add(edge.targetId);
    if (refs.has(edge.sourceId)) touched.add(edge.sourceId);
  }
  const resolved = new Set(changes.map((change) => change.ref));
  let merged = 0;
  let unresolved = 0;
  for (const [id, { kind, text, language }] of refs) {
    if (waiting.has(id)) {
      unresolved++;
      continue;
    }
    // Other edges, such as a link from a document, can follow only what the name means everywhere.
    const target = kind === 'func' && (touched.has(id) || !resolved.has(id)) ? resolver.called(text, `?${language}`, null) : null;
    if (target) store.mergeNodes(id, target.node.id);
    else if (touched.has(id)) {
      unresolved++;
      continue;
    } else store.deleteNode(id);
    if (target || resolved.has(id)) merged++;
  }

  return { merged, unresolved, totalRefs: refs.size };
}
