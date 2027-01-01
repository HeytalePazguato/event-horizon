/**
 * Python walker for the project-graph tree-sitter extractor.
 *
 * Node coverage: `function_definition` (with `properties.async = true` for
 * `async def`), `class_definition`, `decorated_definition` (decorators
 * attached as `properties.decorators`), `import_statement` and
 * `import_from_statement` (one `imports` edge per imported name), `call`
 * (calls edge). Triple-quoted string as the first body statement of a
 * function/class becomes `properties.docstring`. `# TODO:`, `# FIXME:`,
 * `# WHY:` line comments produce a `rationale` node with a `rationale_for`
 * edge to the nearest enclosing function/class.
 */

import type { Node as TSNode } from 'web-tree-sitter';
import type { GraphNode } from './index.js';
import type { ExtractionContext } from './treeSitterExtractor.js';
import { UNKNOWN, chainOfSource } from './typeChain.js';

const RATIONALE_MARKERS = /^\s*#\s*(TODO|FIXME|WHY|HACK|XXX)[:\s]/i;

interface ScopeRange {
  startLine: number; // 1-indexed
  endLine: number; // 1-indexed, inclusive
  node: GraphNode;
}

export function walkPython(root: TSNode, ctx: ExtractionContext, source: string): void {
  const ranges: ScopeRange[] = [];
  walkPyNode(root, ctx, ctx.moduleNode, null, ranges);
  scanPyRationale(source, ctx, ranges);
}

function walkPyNode(
  node: TSNode,
  ctx: ExtractionContext,
  scope: GraphNode,
  classScope: GraphNode | null,
  ranges: ScopeRange[],
): void {
  switch (node.type) {
    case 'function_definition': {
      const fn = makePyFunctionNode(node, ctx, false);
      if (fn) {
        ctx.pushNode(fn);
        if (classScope) {
          ctx.addMember(fn, classScope);
        }
        ranges.push({
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          node: fn,
        });
        const body = node.childForFieldName('body');
        if (body) walkPyFunction(node, body, ctx, fn, classScope, ranges);
      }
      return;
    }
    case 'class_definition': {
      const cls = makePyClassNode(node, ctx);
      if (cls) {
        ctx.pushNode(cls);
        ranges.push({
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          node: cls,
        });
        processPyClassHeritage(node, ctx, cls);
        const body = node.childForFieldName('body');
        // Functions defined directly in this class body get a member_of
        // edge to the class via the classScope arg.
        if (body) walkPyNode(body, ctx, cls, cls, ranges);
      }
      return;
    }
    case 'decorated_definition': {
      // Wraps a function_definition or class_definition. Pull out the
      // decorators, attach them to the inner node's properties.
      const decorators = extractPyDecorators(node);
      const innerFn = firstChildOfType(node, 'function_definition');
      const innerCls = firstChildOfType(node, 'class_definition');
      if (innerFn) {
        const fn = makePyFunctionNode(innerFn, ctx, false, decorators);
        if (fn) {
          ctx.pushNode(fn);
          if (classScope) {
            ctx.addMember(fn, classScope);
          }
          ranges.push({
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            node: fn,
          });
          const body = innerFn.childForFieldName('body');
          if (body) walkPyFunction(innerFn, body, ctx, fn, classScope, ranges);
        }
        return;
      }
      if (innerCls) {
        const cls = makePyClassNode(innerCls, ctx, decorators);
        if (cls) {
          ctx.pushNode(cls);
          ranges.push({
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            node: cls,
          });
          processPyClassHeritage(innerCls, ctx, cls);
          const body = innerCls.childForFieldName('body');
          if (body) walkPyNode(body, ctx, cls, cls, ranges);
        }
        return;
      }
      // Fall through if neither shape — defensive.
      break;
    }
    case 'import_statement': {
      processPyImport(node, ctx, false);
      return;
    }
    case 'import_from_statement': {
      processPyImport(node, ctx, true);
      return;
    }
    case 'call': {
      processPyCall(node, ctx, scope);
      for (const c of node.namedChildren) if (c) walkPyNode(c, ctx, scope, classScope, ranges);
      return;
    }
    case 'assignment': {
      // `x: Foo = ...`, `x = Foo()` and the same for `self.x` tell a type.
      const left = node.childForFieldName('left');
      const type = pyTypeName(node.childForFieldName('type')) ?? pyChain(node.childForFieldName('right'), ctx);
      if (left?.type === 'identifier' && scope === classScope) {
        ctx.setField(classScope, left.text, type);
      } else if (left?.type === 'identifier') {
        // A name of the module keeps what it means for the other functions.
        if (scope !== ctx.moduleNode || type !== UNKNOWN) ctx.localTypes.set(left.text, type);
      } else if (left?.type === 'attribute' && classScope && left.childForFieldName('object')?.text === 'self') {
        ctx.setField(classScope, left.childForFieldName('attribute')?.text ?? '', type);
      }
      break;
    }
  }

  for (const c of node.namedChildren) if (c) walkPyNode(c, ctx, scope, classScope, ranges);
}

/** The parameters and variables of a function are not known outside of it. */
function walkPyFunction(
  node: TSNode,
  body: TSNode,
  ctx: ExtractionContext,
  fn: GraphNode,
  classScope: GraphNode | null,
  ranges: ScopeRange[],
): void {
  const returns = pyTypeName(node.childForFieldName('return_type'));
  if (returns) fn.properties.returns = returns;
  ctx.localTypes.inBlock(() => {
    for (const param of node.childForFieldName('parameters')?.namedChildren ?? []) {
      const name = param?.type === 'identifier' ? param : param && firstChildOfType(param, 'identifier');
      if (!name || name.text === 'self' || name.text === 'cls') continue;
      ctx.localTypes.set(name.text, pyTypeName(param?.childForFieldName('type') ?? null) ?? UNKNOWN);
    }
    walkPyNode(body, ctx, fn, classScope, ranges);
  });
}

/** What a value is, as a text of `typeChain`. */
function pyChain(value: TSNode | null, ctx: ExtractionContext): string {
  if (value?.type !== 'call' && value?.type !== 'identifier' && value?.type !== 'attribute') return UNKNOWN;
  return chainOfSource(value.text, (name) => ctx.localTypes.get(name));
}

/**
 * Source-text rationale pass — tree-sitter-python's `comment` nodes don't
 * always surface in `namedChildren` because comments are extras. Scanning
 * the source by line is simpler and language-version-proof. Each match
 * attaches to the deepest enclosing function/class (by line range), or
 * to the module when no function/class encloses the line.
 */
function scanPyRationale(source: string, ctx: ExtractionContext, ranges: ScopeRange[]): void {
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!RATIONALE_MARKERS.test(line)) continue;
    const lineNum = i + 1;
    // Pick the smallest range (= deepest scope) that contains this line.
    let scope: GraphNode = ctx.moduleNode;
    let bestSpan = Infinity;
    for (const r of ranges) {
      if (r.startLine <= lineNum && lineNum <= r.endLine) {
        const span = r.endLine - r.startLine;
        if (span < bestSpan) {
          bestSpan = span;
          scope = r.node;
        }
      }
    }
    const rationaleId = `py:rationale:${ctx.relPath}:${lineNum}`;
    const trimmed = line.replace(/^\s*#\s*/, '').trim();
    ctx.pushNode({
      id: rationaleId,
      label: trimmed.slice(0, 80),
      type: 'rationale',
      sourceFile: ctx.filePath,
      sourceLocation: String(lineNum),
      properties: { text: line.trim() },
      tag: 'INFERRED',
      confidence: 0.7,
      contentHash: ctx.contentHash,
      createdAt: ctx.now,
      updatedAt: ctx.now,
    });
    ctx.pushEdge({
      id: `rationale_for:${rationaleId}:${scope.id}`,
      sourceId: rationaleId,
      targetId: scope.id,
      relationType: 'rationale_for',
      tag: 'INFERRED',
      confidence: 0.7,
      sourceFile: ctx.filePath,
      sourceLocation: String(lineNum),
      createdAt: ctx.now,
    });
  }
}

function makePyFunctionNode(
  node: TSNode,
  ctx: ExtractionContext,
  _placeholder: boolean,
  decorators?: string[],
): GraphNode | null {
  const nameField = node.childForFieldName('name');
  if (!nameField) return null;
  const name = nameField.text;
  const startLine = node.startPosition.row + 1;
  const params = extractPyParams(node.childForFieldName('parameters'));
  const isAsync = nodeHasAsync(node);
  const docstring = extractPyDocstring(node);

  const properties: Record<string, unknown> = { params, kind: 'function_definition' };
  if (isAsync) properties.async = true;
  if (decorators && decorators.length > 0) properties.decorators = decorators;
  if (docstring) properties.docstring = docstring;

  return {
    id: `py:func:${ctx.relPath}:${startLine}:${name}`,
    label: name,
    type: 'function',
    sourceFile: ctx.filePath,
    sourceLocation: String(startLine),
    properties,
    tag: 'EXTRACTED',
    confidence: 1.0,
    contentHash: ctx.contentHash,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
}

function makePyClassNode(
  node: TSNode,
  ctx: ExtractionContext,
  decorators?: string[],
): GraphNode | null {
  const nameField = node.childForFieldName('name');
  if (!nameField) return null;
  const name = nameField.text;
  const startLine = node.startPosition.row + 1;
  const docstring = extractPyDocstring(node);

  const properties: Record<string, unknown> = {};
  if (decorators && decorators.length > 0) properties.decorators = decorators;
  if (docstring) properties.docstring = docstring;

  return {
    id: `py:class:${ctx.relPath}:${startLine}:${name}`,
    label: name,
    type: 'class',
    sourceFile: ctx.filePath,
    sourceLocation: String(startLine),
    properties,
    tag: 'EXTRACTED',
    confidence: 1.0,
    contentHash: ctx.contentHash,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
}

function processPyClassHeritage(decl: TSNode, ctx: ExtractionContext, owner: GraphNode): void {
  // Python `class Foo(Base, Mixin):` exposes its bases via the `superclasses`
  // field, which is an `argument_list` containing identifier / attribute nodes.
  const supers = decl.childForFieldName('superclasses');
  if (!supers) return;
  for (const c of supers.namedChildren) {
    if (!c) continue;
    const name = pyAttributeName(c);
    if (!name) continue;
    ctx.addHeritage(owner, name, 'extends', 'class_ref');
  }
}

function processPyImport(node: TSNode, ctx: ExtractionContext, isFromImport: boolean): void {
  const fromNode = isFromImport ? node.childForFieldName('module_name') : null;
  const from = fromNode?.text.replace(/\s+/g, '');
  const imports = (ctx.names.imports ??= {});
  for (const c of node.namedChildren) {
    // import_from_statement also has the from-module as a child; skip it.
    if (!c || c.id === fromNode?.id) continue;
    if (c.type === 'wildcard_import' && from) {
      ctx.addImport(joinPyModule(from, '*'), node);
      (ctx.names.exportsAllOf ??= []).push(from);
      continue;
    }
    const name = (c.type === 'aliased_import' ? c.childForFieldName('name') : c)?.text;
    if (!name || (c.type !== 'aliased_import' && c.type !== 'dotted_name')) continue;
    const alias = c.childForFieldName('alias')?.text;
    // One edge per imported name, so that queries can see which ones were brought in.
    ctx.addImport(from ? joinPyModule(from, name) : name, node);
    if (from) imports[alias ?? name] = `${from}#${name}`;
    // `import a.b` declares `a`, which is the package.
    else if (alias || !name.includes('.')) imports[alias ?? name] = `${name}#*`;
  }
}

const joinPyModule = (module: string, name: string): string => `${module}${module.endsWith('.') ? '' : '.'}${name}`;

function processPyCall(node: TSNode, ctx: ExtractionContext, scope: GraphNode): void {
  const fn = node.childForFieldName('function');
  if (fn?.type === 'identifier') {
    const local = ctx.localTypes.get(fn.text);
    if (local === undefined) ctx.addCall(scope, fn.text, node);
    else if (local !== UNKNOWN) ctx.addCall(scope, local, node);
  } else if (fn?.type === 'attribute') {
    const method = fn.childForFieldName('attribute')?.text;
    const owner = fn.childForFieldName('object');
    if (method && owner) ctx.addMethodCall(scope, chainOfSource(owner.text, (name) => ctx.localTypes.get(name)), method, node);
  }
}

function extractPyParams(paramsNode: TSNode | null): string[] {
  if (!paramsNode) return [];
  const out: string[] = [];
  for (const c of paramsNode.namedChildren) {
    if (!c) continue;
    if (c.type === 'identifier') out.push(c.text);
    else if (c.type === 'typed_parameter' || c.type === 'default_parameter' || c.type === 'typed_default_parameter') {
      const name = firstChildOfType(c, 'identifier');
      if (name) out.push(name.text);
    } else if (c.type === 'list_splat_pattern' || c.type === 'dictionary_splat_pattern') {
      const name = firstChildOfType(c, 'identifier');
      if (name) out.push((c.type === 'list_splat_pattern' ? '*' : '**') + name.text);
    }
  }
  return out;
}

function extractPyDocstring(defNode: TSNode): string | undefined {
  const body = defNode.childForFieldName('body');
  if (!body) return undefined;
  const first = body.firstNamedChild;
  if (!first || first.type !== 'expression_statement') return undefined;
  const expr = first.firstNamedChild;
  if (!expr || expr.type !== 'string') return undefined;
  return expr.text;
}

function extractPyDecorators(decorated: TSNode): string[] {
  const out: string[] = [];
  for (const c of decorated.namedChildren) {
    if (!c || c.type !== 'decorator') continue;
    // Decorator children: `@`, `expression`. Drop the leading `@` from text.
    const expr = c.namedChildren.find((x) => x !== null);
    if (expr) {
      out.push(expr.text);
    } else {
      out.push(c.text.replace(/^@/, '').trim());
    }
  }
  return out;
}

function nodeHasAsync(fn: TSNode): boolean {
  for (const c of fn.children) {
    if (c && c.type === 'async') return true;
  }
  return false;
}

/**
 * Phase 12 Tier 2: extract the type name from a Python annotation node.
 * `x: Foo` → "Foo". Generics like `Optional[Foo]` / `List[Foo]` are not
 * unwrapped — that's borderline type inference and stays out of scope.
 */
function pyTypeName(node: TSNode | null): string | null {
  if (!node) return null;
  if (node.type === 'identifier') return node.text;
  // tree-sitter-python wraps the type in `type` for newer grammars,
  // and exposes the inner identifier directly via firstNamedChild.
  if (node.type === 'type') {
    const first = node.firstNamedChild;
    if (first && first.type === 'identifier') return first.text;
  }
  // attribute (`module.Class`) → take the rightmost segment.
  if (node.type === 'attribute') {
    const attr = node.childForFieldName('attribute');
    if (attr) return attr.text;
  }
  return null;
}

function pyAttributeName(node: TSNode | null): string | null {
  if (!node) return null;
  if (node.type === 'identifier') return node.text;
  if (node.type === 'attribute') {
    const attr = node.childForFieldName('attribute');
    if (attr) return attr.text;
  }
  if (node.type === 'call') {
    const fn = node.childForFieldName('function');
    if (fn) return pyAttributeName(fn);
  }
  if (node.type === 'subscript') {
    const value = node.childForFieldName('value');
    if (value) return pyAttributeName(value);
  }
  const first = node.firstNamedChild;
  if (first) return pyAttributeName(first);
  return null;
}

function firstChildOfType(node: TSNode, type: string): TSNode | null {
  for (const c of node.namedChildren) {
    if (c && c.type === type) return c;
  }
  return null;
}
