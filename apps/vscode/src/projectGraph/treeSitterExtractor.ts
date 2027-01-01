/**
 * Tree-sitter extractor for source files. One walker per language reads the
 * parsed AST and emits typed graph nodes (module, function, class, interface)
 * plus relations (imports, calls, extends, implements). Targets that cannot be
 * resolved within the file (imported modules, called functions defined
 * elsewhere, extended classes) are emitted as INFERRED placeholder ref nodes so
 * that the resolution pass can find their real definitions.
 *
 * Lazy-loaded so the WASM runtime is only paid for when graph extraction
 * actually runs (project graph builds are user-initiated, never on activation).
 */

import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import type {
  Language as TSLanguage,
  Node as TSNode,
  Parser as TSParser,
} from 'web-tree-sitter';
import type { GraphEdge, GraphNode, GraphNodeType, RelationType } from './index.js';
import { moduleId } from './graphPaths.js';
import { ORIGINAL_TARGET } from './schema.js';
import { LocalTypes, UNKNOWN, makePlaceholder, refText, type FileNames } from './typeChain.js';
import { walkTypescript } from './treeSitterTypescript.js';
import { walkPhp } from './treeSitterPhp.js';
import { walkPython } from './treeSitterPython.js';
import { walkCsharp } from './treeSitterCsharp.js';

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB
const MAX_DOCSTRING = 240;

export type TreeSitterLanguageKey =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'php'
  | 'python'
  | 'csharp';

export interface ExtractResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  contentHash: string;
  skipped?: boolean;
}

/**
 * Resolve the path to a tree-sitter WASM binary.
 *
 * Tried in order:
 *   1. Alongside the compiled extension output (`<out>/<file>`) — populated by
 *      `copy-tree-sitter-wasm.mjs` and shipped in the VSIX.
 *   2. `node_modules/<pkg>/<file>` via `require.resolve` — used in dev (tsc)
 *      and unit tests (vitest) where node_modules is reachable.
 *   3. The bare filename — last-resort fallback.
 */
function locateWasm(file: string): string {
  // web-tree-sitter 0.26 renamed the core runtime WASM to 'web-tree-sitter.wasm'.
  // Emscripten asks locateFile() for whichever name its own build was compiled
  // with, so the request differs by version even though it means the same file.
  // We ship it as 'tree-sitter.wasm', so normalize here — otherwise 0.26 asks
  // for a name nothing below knows about, falls through to the bare filename,
  // and Parser.init() dies with "failed to asynchronously prepare wasm".
  if (file === 'web-tree-sitter.wasm') file = 'tree-sitter.wasm';

  // Compiled location is `apps/vscode/out/projectGraph/treeSitterExtractor.js`,
  // so __dirname is .../out/projectGraph/ — but copy-tree-sitter-wasm.mjs writes
  // the WASMs to .../out/. Check the parent dir first.
  const oneUp = path.join(__dirname, '..', file);
  if (fs.existsSync(oneUp)) return oneUp;
  const nearby = path.join(__dirname, file);
  if (fs.existsSync(nearby)) return nearby;
  try {
    if (file === 'tree-sitter.wasm') {
      // 0.26 renamed this export to './web-tree-sitter.wasm' and removed the
      // old subpath, so resolving the old name throws. Try the new one first
      // and fall back, keeping dev/test working on either version.
      try {
        return require.resolve('web-tree-sitter/web-tree-sitter.wasm');
      } catch {
        return require.resolve(`web-tree-sitter/${file}`);
      }
    }
    if (file === 'tree-sitter-typescript.wasm' || file === 'tree-sitter-tsx.wasm') {
      return require.resolve(`tree-sitter-typescript/${file}`);
    }
    if (file === 'tree-sitter-javascript.wasm') {
      return require.resolve(`tree-sitter-javascript/${file}`);
    }
    // PHP ships two grammars (full PHP w/ HTML embedding, and PHP-only). We
    // use the PHP-only one and rename it on copy; in dev/test, fall back to
    // resolving the upstream filename.
    if (file === 'tree-sitter-php.wasm') {
      return require.resolve(`tree-sitter-php/tree-sitter-php_only.wasm`);
    }
    if (file === 'tree-sitter-python.wasm') {
      return require.resolve(`tree-sitter-python/${file}`);
    }
    if (file === 'tree-sitter-c-sharp.wasm') {
      return require.resolve(`tree-sitter-c-sharp/tree-sitter-c_sharp.wasm`);
    }
  } catch {
    /* fall through */
  }
  return file;
}

export function detectLanguage(filePath: string): TreeSitterLanguageKey | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx' || ext === '.mjs' || ext === '.cjs' || ext === '.js') return 'javascript';
  if (ext === '.php') return 'php';
  if (ext === '.py') return 'python';
  if (ext === '.cs') return 'csharp';
  return null;
}

function wasmFileFor(key: TreeSitterLanguageKey): string {
  switch (key) {
    case 'typescript': return 'tree-sitter-typescript.wasm';
    case 'tsx': return 'tree-sitter-tsx.wasm';
    case 'javascript': return 'tree-sitter-javascript.wasm';
    case 'php': return 'tree-sitter-php.wasm';
    case 'python': return 'tree-sitter-python.wasm';
    case 'csharp': return 'tree-sitter-c-sharp.wasm';
  }
}

type WebTreeSitterModule = typeof import('web-tree-sitter');

export class TreeSitterExtractor {
  private modulePromise: Promise<WebTreeSitterModule> | null = null;
  private initPromise: Promise<void> | null = null;
  private parsers = new Map<TreeSitterLanguageKey, TSParser>();
  private languages = new Map<TreeSitterLanguageKey, TSLanguage>();

  async extract(filePath: string, source: string): Promise<ExtractResult> {
    const contentHash = createHash('sha256').update(source).digest('hex');

    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) {
      return { nodes: [], edges: [], contentHash, skipped: true };
    }

    const langKey = detectLanguage(filePath);
    if (!langKey) {
      return { nodes: [], edges: [], contentHash, skipped: true };
    }

    const parser = await this.getParser(langKey);
    const tree = parser.parse(source);
    if (!tree) {
      return { nodes: [], edges: [], contentHash, skipped: true };
    }

    try {
      const ctx = new ExtractionContext(filePath, contentHash, langKey);
      switch (langKey) {
        case 'typescript':
        case 'tsx':
        case 'javascript':
          walkTypescript(tree.rootNode, ctx);
          break;
        case 'php':
          walkPhp(tree.rootNode, ctx);
          break;
        case 'python':
          walkPython(tree.rootNode, ctx, source);
          break;
        case 'csharp':
          walkCsharp(tree.rootNode, ctx);
          break;
      }
      return {
        nodes: ctx.allNodes(),
        edges: ctx.edges,
        contentHash,
      };
    } finally {
      tree.delete();
    }
  }

  private async loadModule(): Promise<WebTreeSitterModule> {
    if (!this.modulePromise) {
      this.modulePromise = import('web-tree-sitter');
    }
    return this.modulePromise;
  }

  private async ensureInit(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const mod = await this.loadModule();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await mod.Parser.init({ locateFile: (file: string) => locateWasm(file) } as any);
      })();
    }
    return this.initPromise;
  }

  private async getLanguage(key: TreeSitterLanguageKey): Promise<TSLanguage> {
    const cached = this.languages.get(key);
    if (cached) return cached;
    await this.ensureInit();
    const mod = await this.loadModule();
    // Load the grammar WASM as raw bytes ourselves and hand the buffer
    // to Language.load. The string-path overload routes through
    // Emscripten's virtual FS, which isn't initialised in VS Code's
    // extension host — every grammar load throws
    // "Filename arg requires Emscripten FS". Buffers work in both
    // standalone Node and extension contexts.
    const wasmPath = locateWasm(wasmFileFor(key));
    const wasmBuffer = await fs.promises.readFile(wasmPath);
    const lang = await mod.Language.load(wasmBuffer);
    this.languages.set(key, lang);
    return lang;
  }

  async getParser(key: TreeSitterLanguageKey): Promise<TSParser> {
    const cached = this.parsers.get(key);
    if (cached) return cached;
    const mod = await this.loadModule();
    const lang = await this.getLanguage(key);
    const parser = new mod.Parser();
    parser.setLanguage(lang);
    this.parsers.set(key, parser);
    return parser;
  }
}

export class ExtractionContext {
  filePath: string;
  relPath: string;
  contentHash: string;
  langKey: TreeSitterLanguageKey;
  moduleNode: GraphNode;
  realNodes: GraphNode[] = [];
  refNodes = new Map<string, GraphNode>();
  edges: GraphEdge[] = [];
  now = Date.now();
  /** What the file tells about its variables. `typeChain` explains the texts. */
  localTypes = new LocalTypes();
  /** What its names mean for other files and for the resolution pass. */
  names: FileNames = {};
  /** Stands for the path in the ids of edges, which would be very long with it. */
  private readonly fileKey: string;
  private readonly refPrefix: string;

  constructor(filePath: string, contentHash: string, langKey: TreeSitterLanguageKey) {
    this.filePath = filePath;
    this.relPath = filePath.replace(/\\/g, '/');
    this.contentHash = contentHash;
    this.langKey = langKey;
    this.fileKey = createHash('sha256').update(this.relPath).digest('hex').slice(0, 12);
    this.refPrefix = { php: 'php:', python: 'py:', csharp: 'cs:', typescript: '', tsx: '', javascript: '' }[langKey];
    this.moduleNode = this.makeNode(moduleId(filePath), path.basename(filePath), 'module', null, { language: langKey, names: this.names });
    this.realNodes.push(this.moduleNode);
  }

  allNodes(): GraphNode[] {
    return [...this.realNodes, ...this.refNodes.values()];
  }

  /** Per-language walkers use this so they don't have to know the internal storage. */
  pushNode(node: GraphNode): void {
    this.realNodes.push(node);
  }

  pushEdge(edge: GraphEdge): void {
    this.edges.push(edge);
  }

  functionId(at: TSNode, name: string): string {
    return `func:${this.relPath}:${at.startPosition.row + 1}:${name}`;
  }

  /** `at` is the whole declaration, for `const name = () => {}` the part from the name on. */
  addFunction(node: TSNode, at: TSNode, name: string, kind: string): GraphNode {
    const single = node.childForFieldName('parameter');
    const fn = this.makeNode(this.functionId(at, name), name, 'function', at, {
      params: single ? [single.text] : extractParams(node.childForFieldName('parameters')),
      async: node.children.some((c) => c?.type === 'async'),
      kind,
    });
    this.describe(fn, commentBefore(at));
    this.realNodes.push(fn);
    return fn;
  }

  addType(node: TSNode, type: 'class' | 'interface', idPrefix: 'class' | 'iface' | 'type'): GraphNode | null {
    const name = node.childForFieldName('name')?.text;
    if (!name) return null;
    const added = this.makeNode(`${idPrefix}:${this.relPath}:${node.startPosition.row + 1}:${name}`, name, type, node, {});
    this.describe(added, commentBefore(node));
    this.realNodes.push(added);
    return added;
  }

  /** Keeps the start of a comment, which a search for words can find. */
  describe(node: GraphNode, comment: string | null): void {
    const text = comment?.replace(/^\/\*+|\*+\/$/g, '').replace(/^\s*(?:\*|\/\/+)/gm, '').replace(/\s+/g, ' ').trim();
    if (text) node.properties.docstring = text.slice(0, MAX_DOCSTRING);
  }

  addMember(member: GraphNode, owner: GraphNode): void {
    this.edges.push({
      id: `member_of:${member.id}:${owner.id}`,
      sourceId: member.id,
      targetId: owner.id,
      relationType: 'member_of',
      tag: 'EXTRACTED',
      confidence: 1.0,
      sourceFile: this.filePath,
      sourceLocation: member.sourceLocation,
      createdAt: this.now,
    });
  }

  /** Remembers the type of a field. The first one that is known stays. */
  setField(owner: GraphNode, name: string, type: string): void {
    if (!name || type === UNKNOWN) return;
    const fields = (owner.properties.fields ??= {}) as Record<string, string>;
    if (!Object.hasOwn(fields, name)) fields[name] = type;
  }

  addImport(module: string, at: TSNode): void {
    this.addRefEdge('imports', this.moduleNode, `module_ref:${module}`, at);
  }

  addHeritage(owner: GraphNode, name: string, relation: 'extends' | 'implements', ref: 'class_ref' | 'iface_ref'): void {
    this.addRefEdge(relation, owner, `${this.refPrefix}${ref}:${name}`, null);
  }

  /** A call whose target is known only after all files have been read. */
  addCall(scope: GraphNode, chain: string, at: TSNode): void {
    this.addRefEdge('calls', scope, `${this.refPrefix}func_ref:${chain}`, at);
  }

  addMethodCall(scope: GraphNode, owner: string, method: string, at: TSNode): void {
    // The methods of collections and functions belong to the language.
    const isBuiltIn = owner.startsWith('[]') || owner.startsWith('()');
    this.addCall(scope, `${isBuiltIn ? '[]' : owner}.${method}`, at);
  }

  /** A call of a function in this file. */
  addDirectCall(scope: GraphNode, targetId: string, at: TSNode): void {
    if (scope.id !== targetId) this.addRefEdge('calls', scope, targetId, at);
  }

  /** The id ends with the first target, so that the edge can go back to it when its real target goes away. */
  private addRefEdge(relationType: RelationType, source: GraphNode, targetId: string, at: TSNode | null): void {
    if (refText(targetId) && !this.refNodes.has(targetId)) this.refNodes.set(targetId, makePlaceholder(targetId, this.now));
    const line = at ? String(at.startPosition.row + 1) : source.sourceLocation;
    this.edges.push({
      id: `${relationType}:${this.fileKey}:${line}:${at?.startPosition.column ?? 0}${ORIGINAL_TARGET}${targetId}`,
      sourceId: source.id,
      targetId,
      relationType,
      tag: 'EXTRACTED',
      confidence: 1.0,
      sourceFile: this.filePath,
      sourceLocation: line,
      createdAt: this.now,
    });
  }

  private makeNode(id: string, label: string, type: GraphNodeType, at: TSNode | null, properties: Record<string, unknown>): GraphNode {
    return {
      id,
      label,
      type,
      sourceFile: this.filePath,
      sourceLocation: at ? String(at.startPosition.row + 1) : undefined,
      properties,
      tag: 'EXTRACTED',
      confidence: 1.0,
      contentHash: this.contentHash,
      createdAt: this.now,
      updatedAt: this.now,
    };
  }
}

function extractParams(params: TSNode | null): string[] {
  const out: string[] = [];
  for (const c of params?.namedChildren ?? []) {
    if (c && c.type !== 'comment') out.push((c.childForFieldName('pattern') ?? c).text);
  }
  return out;
}

/** The comment that ends directly above a declaration. */
function commentBefore(node: TSNode): string | null {
  let declaration = node;
  while (declaration.parent && (declaration.type === 'variable_declarator' || declaration.parent.type === 'export_statement')) {
    declaration = declaration.parent;
  }
  const lines: string[] = [];
  let line = declaration.startPosition.row;
  for (let comment = declaration.previousNamedSibling; comment?.type === 'comment'; comment = comment.previousNamedSibling) {
    if (comment.endPosition.row !== line - 1) break;
    lines.unshift(comment.text);
    if (comment.text.startsWith('/*')) break;
    line = comment.startPosition.row;
  }
  return lines.join('\n') || null;
}

export const treeSitterExtractor = new TreeSitterExtractor();
