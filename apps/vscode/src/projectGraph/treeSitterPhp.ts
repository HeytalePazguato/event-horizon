/**
 * PHP walker for the project-graph tree-sitter extractor.
 *
 * Targets the PHP-only grammar (`tree-sitter-php_only.wasm`), which assumes
 * pure `<?php ... ?>` files — Blade / `.phtml` mixed-mode templates are
 * out of scope and skipped at the scanner level for this iteration.
 *
 * Node coverage: `function_definition`, `class_declaration`,
 * `interface_declaration`, `trait_declaration` (kind=trait),
 * `enum_declaration` (kind=enum), `method_declaration`,
 * `function_call_expression`, `member_call_expression` (incl. nullsafe),
 * `scoped_call_expression`, `namespace_use_declaration`, plus
 * `base_clause` / `class_interface_clause` for extends/implements. PHPDoc
 * block comments immediately preceding a node are attached as
 * `properties.docstring`.
 */

import type { Node as TSNode } from 'web-tree-sitter';
import type { GraphNode } from './index.js';
import type { ExtractionContext } from './treeSitterExtractor.js';
import { UNKNOWN, chainOfSource } from './typeChain.js';

export function walkPhp(root: TSNode, ctx: ExtractionContext): void {
  walkPhpNode(root, ctx, ctx.moduleNode, null);
}

function walkPhpNode(
  node: TSNode,
  ctx: ExtractionContext,
  scope: GraphNode,
  classScope: GraphNode | null,
): void {
  switch (node.type) {
    case 'function_definition': {
      const fn = makePhpFunctionNode(node, ctx, 'function_definition', null);
      if (fn) {
        ctx.pushNode(fn);
        const body = node.childForFieldName('body');
        walkPhpFunction(node, body, ctx, fn, classScope);
      }
      return;
    }
    case 'class_declaration': {
      const cls = makePhpClassishNode(node, ctx, 'class', 'class');
      if (cls) {
        ctx.pushNode(cls);
        processPhpHeritage(node, ctx, cls);
        const body = node.childForFieldName('body');
        if (body) walkPhpNode(body, ctx, cls, cls);
      }
      return;
    }
    case 'interface_declaration': {
      const iface = makePhpClassishNode(node, ctx, 'interface', 'iface');
      if (iface) {
        ctx.pushNode(iface);
        processPhpHeritage(node, ctx, iface);
        const body = node.childForFieldName('body');
        if (body) walkPhpNode(body, ctx, iface, iface);
      }
      return;
    }
    case 'trait_declaration': {
      const trait = makePhpClassishNode(node, ctx, 'class', 'trait', 'trait');
      if (trait) {
        ctx.pushNode(trait);
        const body = node.childForFieldName('body');
        if (body) walkPhpNode(body, ctx, trait, trait);
      }
      return;
    }
    case 'enum_declaration': {
      const en = makePhpClassishNode(node, ctx, 'class', 'enum', 'enum');
      if (en) {
        ctx.pushNode(en);
        const body = node.childForFieldName('body');
        if (body) walkPhpNode(body, ctx, en, en);
      }
      return;
    }
    case 'method_declaration': {
      const method = makePhpFunctionNode(node, ctx, 'method_declaration', classScope);
      if (method) {
        ctx.pushNode(method);
        if (classScope) {
          ctx.addMember(method, classScope);
        }
        const body = node.childForFieldName('body');
        walkPhpFunction(node, body, ctx, method, classScope);
      }
      return;
    }
    case 'property_declaration': {
      const type = phpTypeName(node.childForFieldName('type'));
      for (const c of node.namedChildren) {
        const name = c?.type === 'property_element' ? c.childForFieldName('name')?.text.slice(1) : undefined;
        if (classScope && name && type) ctx.setField(classScope, name, type);
      }
      break;
    }
    case 'assignment_expression': {
      // `$x = new Foo()` and `$this->x = new Foo()` tell a type.
      const left = node.childForFieldName('left');
      const type = phpChain(node.childForFieldName('right'), ctx);
      if (left?.type === 'variable_name') {
        ctx.localTypes.set(left.text.slice(1), type);
      } else if (left?.type === 'member_access_expression' && classScope && left.childForFieldName('object')?.text === '$this') {
        ctx.setField(classScope, left.childForFieldName('name')?.text ?? '', type);
      }
      break;
    }
    case 'namespace_use_declaration': {
      processPhpUseDeclaration(node, ctx);
      return;
    }
    case 'function_call_expression':
    case 'member_call_expression':
    case 'nullsafe_member_call_expression':
    case 'scoped_call_expression': {
      processPhpCall(node, ctx, scope);
      // Walk into arguments so nested calls are captured.
      for (const c of node.namedChildren) if (c) walkPhpNode(c, ctx, scope, classScope);
      return;
    }
  }

  for (const c of node.namedChildren) if (c) walkPhpNode(c, ctx, scope, classScope);
}

/** The parameters and variables of a function are not known outside of it. */
function walkPhpFunction(
  node: TSNode,
  body: TSNode | null,
  ctx: ExtractionContext,
  fn: GraphNode,
  classScope: GraphNode | null,
): void {
  const returns = phpTypeName(node.childForFieldName('return_type'));
  if (returns) fn.properties.returns = returns;
  ctx.localTypes.inBlock(() => {
    for (const param of node.childForFieldName('parameters')?.namedChildren ?? []) {
      const name = param?.childForFieldName('name')?.text.slice(1);
      if (!param || !name) continue;
      const type = phpTypeName(param.childForFieldName('type')) ?? UNKNOWN;
      ctx.localTypes.set(name, type);
      if (param.type === 'property_promotion_parameter' && classScope) ctx.setField(classScope, name, type);
    }
    if (body) walkPhpNode(body, ctx, fn, classScope);
  });
}

/** What a value is, as a text of `typeChain`. */
function phpChain(value: TSNode | null, ctx: ExtractionContext): string {
  if (value?.type === 'object_creation_expression') return phpTypeName(value.firstNamedChild) ?? UNKNOWN;
  if (!value || !/^(variable_name|member_|nullsafe_|scoped_|function_call)/.test(value.type)) return UNKNOWN;
  return chainOfSource(value.text, (name) => ctx.localTypes.get(name));
}

/** A class name without its namespace. Null for `string`, `self` and the like. */
function phpTypeName(node: TSNode | null): string | null {
  if (!node) return null;
  if (node.type === 'name' || node.type === 'qualified_name') return lastSegmentOfQualifiedName(node.text);
  for (const c of node.namedChildren) {
    const name = c && c.type !== 'primitive_type' ? phpTypeName(c) : null;
    if (name) return name;
  }
  return null;
}

function makePhpFunctionNode(
  node: TSNode,
  ctx: ExtractionContext,
  kind: 'function_definition' | 'method_declaration',
  classScope: GraphNode | null,
): GraphNode | null {
  const nameField = node.childForFieldName('name');
  if (!nameField) return null;
  const name = nameField.text;
  const startLine = node.startPosition.row + 1;
  const params = extractPhpParams(node.childForFieldName('parameters'));
  const docstring = extractPhpDocstring(node);

  const properties: Record<string, unknown> = { params, kind };
  if (classScope) {
    properties.parent = classScope.id;
    properties.parentLabel = classScope.label;
  }
  if (docstring) properties.docstring = docstring;

  return {
    id: `php:func:${ctx.relPath}:${startLine}:${name}`,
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

function makePhpClassishNode(
  node: TSNode,
  ctx: ExtractionContext,
  type: 'class' | 'interface',
  idPrefix: 'class' | 'iface' | 'trait' | 'enum',
  kind?: 'trait' | 'enum',
): GraphNode | null {
  const nameField = node.childForFieldName('name');
  if (!nameField) return null;
  const name = nameField.text;
  const startLine = node.startPosition.row + 1;
  const docstring = extractPhpDocstring(node);
  const properties: Record<string, unknown> = {};
  if (kind) properties.kind = kind;
  if (docstring) properties.docstring = docstring;

  return {
    id: `php:${idPrefix}:${ctx.relPath}:${startLine}:${name}`,
    label: name,
    type,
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

function processPhpHeritage(decl: TSNode, ctx: ExtractionContext, owner: GraphNode): void {
  for (const child of decl.children) {
    if (!child) continue;
    if (child.type === 'base_clause') {
      // `extends X[, Y, ...]` — for classes this is single, for interfaces multi.
      for (const c of child.namedChildren) {
        if (!c) continue;
        const name = phpQualifiedName(c);
        if (!name) continue;
        ctx.addHeritage(owner, name, 'extends', owner.type === 'interface' ? 'iface_ref' : 'class_ref');
      }
    } else if (child.type === 'class_interface_clause') {
      // `implements X, Y, Z` — class only.
      for (const c of child.namedChildren) {
        if (!c) continue;
        const name = phpQualifiedName(c);
        if (!name) continue;
        ctx.addHeritage(owner, name, 'implements', 'iface_ref');
      }
    }
  }
}

function processPhpUseDeclaration(node: TSNode, ctx: ExtractionContext): void {
  const imports = (ctx.names.imports ??= {});
  // Single-line `use Foo\Bar;` and grouped `use Foo\{Bar, Baz};`.
  const group = node.childForFieldName('body');
  const prefix = group ? `${firstChildOfTypes(node, ['namespace_name'])?.text ?? ''}\\` : '';
  for (const child of (group ?? node).namedChildren) {
    if (child?.type !== 'namespace_use_clause') continue;
    const name = firstChildOfTypes(child, ['qualified_name', 'name', 'namespace_name'])?.text;
    if (!name) continue;
    const fullName = prefix + name;
    ctx.addImport(fullName, node);
    imports[child.childForFieldName('alias')?.text ?? lastSegmentOfQualifiedName(name)] = `${fullName}#${lastSegmentOfQualifiedName(name)}`;
  }
}

function processPhpCall(node: TSNode, ctx: ExtractionContext, scope: GraphNode): void {
  if (node.type === 'function_call_expression') {
    const fn = node.childForFieldName('function');
    if (fn?.type === 'name' || fn?.type === 'qualified_name') ctx.addCall(scope, lastSegmentOfQualifiedName(fn.text), node);
    return;
  }
  const name = node.childForFieldName('name');
  const owner = node.childForFieldName('object') ?? node.childForFieldName('scope');
  if (name?.type !== 'name' || !owner) return;
  ctx.addMethodCall(scope, chainOfSource(owner.text, (local) => ctx.localTypes.get(local)), name.text, node);
}

function extractPhpParams(paramsNode: TSNode | null): string[] {
  if (!paramsNode) return [];
  const out: string[] = [];
  for (const c of paramsNode.namedChildren) {
    if (!c) continue;
    // `simple_parameter`, `variadic_parameter`, `property_promotion_parameter`
    const nameField = c.childForFieldName('name');
    if (nameField) out.push(nameField.text);
    else out.push(c.text.split(/\s/)[0]);
  }
  return out;
}

function extractPhpDocstring(node: TSNode): string | undefined {
  const prev = node.previousSibling;
  if (prev && prev.type === 'comment' && prev.text.startsWith('/**')) {
    return prev.text;
  }
  return undefined;
}

function phpQualifiedName(node: TSNode | null): string | null {
  if (!node) return null;
  // qualified_name nests namespace_name; named_type for newer grammars.
  if (node.type === 'qualified_name' || node.type === 'namespace_name' || node.type === 'name') {
    return node.text;
  }
  const first = node.firstNamedChild;
  if (first) return phpQualifiedName(first);
  return node.text || null;
}

function lastSegmentOfQualifiedName(s: string): string {
  // PHP namespaces use `\` as the separator; we only care about the unqualified
  // function name for the calls graph.
  const idx = s.lastIndexOf('\\');
  return idx === -1 ? s : s.slice(idx + 1);
}

function firstChildOfTypes(node: TSNode, types: string[]): TSNode | null {
  for (const c of node.namedChildren) {
    if (c && types.includes(c.type)) return c;
  }
  return null;
}
