/**
 * TypeScript and JavaScript walker for the project-graph tree-sitter extractor.
 *
 * Nodes: functions, arrow functions with a name, methods, classes, interfaces
 * and type aliases (interfaces with `kind: 'type_alias'`). Edges: calls,
 * imports (also `import()`, `require()` and `export from`), extends, implements
 * and member_of. Calls carry what the file tells about their receiver, see
 * `typeChain`.
 */

import type { Node as TSNode } from 'web-tree-sitter';
import type { GraphNode } from './index.js';
import type { ExtractionContext } from './treeSitterExtractor.js';
import { UNKNOWN, step } from './typeChain.js';
import { bindPattern, chainOf, importedModule, importedNames, typeOf, unquote } from './typescriptTypes.js';

const FUNCTION_DECLARATIONS = new Set(['function_declaration', 'generator_function_declaration']);
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'generator_function', 'function']);
const CLASSES = new Set(['class_declaration', 'abstract_class_declaration']);
/** Methods of a collection that hand each element to their first argument. */
const PER_ELEMENT = new Set(['forEach', 'map', 'flatMap', 'filter', 'find', 'findIndex', 'findLast', 'some', 'every']);
const MAX_CASES = 300;

/** What surrounds a syntax node. */
interface Place {
  /** The node that calls belong to. */
  scope: GraphNode;
  /** The class that `this` means. */
  self: GraphNode | null;
  /** The function that a `return` ends, if the graph has it. */
  returnsFrom: GraphNode | null;
}

const childrenOf = (node: TSNode | null): TSNode[] => (node?.namedChildren ?? []).filter((c): c is TSNode => c !== null);

export function walkTypescript(root: TSNode, ctx: ExtractionContext): void {
  const first = root.firstNamedChild;
  if (first?.type === 'comment' && first.text.startsWith('/*')) ctx.describe(ctx.moduleNode, first.text);
  new Walker(ctx).block(root, { scope: ctx.moduleNode, self: null, returnsFrom: null });
}

class Walker {
  constructor(private readonly ctx: ExtractionContext) {}

  /** Walks statements that see each other's functions, whatever their order. */
  block(node: TSNode, place: Place): void {
    for (const child of childrenOf(node)) {
      const statement = child.type === 'export_statement' ? child.childForFieldName('declaration') ?? child : child;
      if (FUNCTION_DECLARATIONS.has(statement.type)) this.announce(statement);
      for (const declarator of statement.type === 'lexical_declaration' ? childrenOf(statement) : []) {
        if (FUNCTION_VALUES.has(declarator.childForFieldName('value')?.type ?? '')) this.announce(declarator);
      }
    }
    for (const child of childrenOf(node)) this.walk(child, place);
  }

  private announce(declaration: TSNode): void {
    const name = declaration.childForFieldName('name');
    if (name?.type === 'identifier') this.ctx.localTypes.set(name.text, `@${this.ctx.functionId(declaration, name.text)}`);
  }

  private chain(node: TSNode | null, place: Place): string {
    return chainOf(node, this.ctx.localTypes, place.self?.label ?? null);
  }

  private walk(node: TSNode, place: Place): void {
    const { ctx } = this;
    if (FUNCTION_DECLARATIONS.has(node.type)) {
      const name = node.childForFieldName('name')?.text;
      if (name) this.namedFunction(node, node, name, { ...place, self: null }, node.type);
      return;
    }
    if (FUNCTION_VALUES.has(node.type)) {
      const self = node.type === 'arrow_function' ? place.self : null;
      this.functionBody(node, { ...place, self, returnsFrom: null });
      return;
    }
    if (CLASSES.has(node.type)) {
      this.classDeclaration(node);
      return;
    }
    switch (node.type) {
      case 'method_definition': {
        const name = node.childForFieldName('name')?.text;
        // `this` in a method of an object literal is not the class around it.
        const self = place.scope === place.self ? place.self : null;
        if (name) this.namedFunction(node, node, name, { ...place, self }, node.type);
        return;
      }
      case 'variable_declarator':
        this.variable(node, place);
        return;
      case 'public_field_definition':
      case 'field_definition':
        this.field(node, place);
        return;
      case 'interface_declaration': {
        const iface = ctx.addType(node, 'interface', 'iface');
        if (!iface) return;
        for (const child of childrenOf(node)) {
          if (child.type === 'extends_type_clause') this.heritage(child, 'type', iface, 'extends', 'iface_ref');
        }
        this.memberTypes(node.childForFieldName('body'), iface);
        return;
      }
      case 'type_alias_declaration':
        this.typeAlias(node);
        return;
      case 'import_statement': {
        const module = unquote(node.childForFieldName('source')?.text ?? '');
        if (!module) return;
        ctx.addImport(module, node);
        const clause = childrenOf(node).find((child) => child.type === 'import_clause');
        if (clause) Object.assign((ctx.names.imports ??= {}), importedNames(clause, module));
        return;
      }
      case 'export_statement':
        this.exported(node, place);
        return;
      case 'return_statement':
        this.returned(node.firstNamedChild, place);
        break;
      case 'assignment_expression': {
        // `this.store = new Store()` declares a field in JavaScript.
        const left = node.childForFieldName('left');
        if (place.self && left?.type === 'member_expression' && left.childForFieldName('object')?.type === 'this') {
          ctx.setField(place.self, left.childForFieldName('property')?.text ?? '', this.chain(node.childForFieldName('right'), place));
        }
        break;
      }
      case 'statement_block':
        ctx.localTypes.inBlock(() => this.block(node, place));
        return;
      case 'for_in_statement':
        this.loop(node, place);
        return;
      case 'switch_case':
        this.switchCase(node, place.scope);
        break;
      case 'call_expression':
        this.call(node, place);
        return;
    }
    for (const child of childrenOf(node)) this.walk(child, place);
  }

  private namedFunction(node: TSNode, at: TSNode, name: string, place: Place, kind: string): void {
    const { ctx } = this;
    const fn = ctx.addFunction(node, at, name, kind);
    const isMember = place.scope === place.self;
    if (isMember && place.self) ctx.addMember(fn, place.self);
    const returns = typeOf(node.childForFieldName('return_type'));
    if (returns) fn.properties.returns = returns;
    if (node.children.some((c) => c?.type === 'get')) fn.properties.getter = true;
    this.functionBody(node, { scope: fn, self: place.self, returnsFrom: fn }, name === 'constructor' && isMember ? place.self : null);
  }

  /**
   * `fieldsOf` is the class that gets `constructor(private store: Store)` as a
   * field, `element` what the first parameter gets if it has no type.
   */
  private functionBody(node: TSNode, place: Place, fieldsOf: GraphNode | null = null, element = UNKNOWN): void {
    const { ctx } = this;
    ctx.localTypes.inBlock(() => {
      const single = node.childForFieldName('parameter');
      const params = single ? [single] : childrenOf(node.childForFieldName('parameters'));
      params.forEach((param, i) => {
        const pattern = param.childForFieldName('pattern') ?? param;
        const value = param.childForFieldName('value');
        const type = typeOf(param.childForFieldName('type')) ?? (value ? this.chain(value, place) : i === 0 ? element : UNKNOWN);
        bindPattern(pattern, type, ctx.localTypes);
        const isField = param.children.some((c) => c?.type === 'accessibility_modifier' || c?.type === 'readonly');
        if (fieldsOf && isField) ctx.setField(fieldsOf, pattern.text, type);
        if (value) this.walk(value, place);
      });
      const body = node.childForFieldName('body');
      if (body?.type === 'statement_block') {
        this.block(body, place);
      } else if (body) {
        this.returned(body, place);
        this.walk(body, place);
      }
    });
  }

  /** Without a written type, a function has that of the first value it returns. */
  private returned(value: TSNode | null, { returnsFrom, ...place }: Place): void {
    if (!returnsFrom || returnsFrom.properties.returns !== undefined) return;
    const chain = this.chain(value, { ...place, returnsFrom });
    if (chain !== UNKNOWN) returnsFrom.properties.returns = chain;
  }

  private classDeclaration(node: TSNode): void {
    const cls = this.ctx.addType(node, 'class', 'class');
    if (!cls) return;
    for (const heritage of childrenOf(node).filter((child) => child.type === 'class_heritage')) {
      for (const clause of childrenOf(heritage)) {
        if (clause.type === 'extends_clause') this.heritage(clause, 'value', cls, 'extends', 'class_ref');
        else if (clause.type === 'implements_clause') this.heritage(clause, 'type', cls, 'implements', 'iface_ref');
        // The JavaScript grammar has the expression itself here.
        else if (/^[\w$.]+$/.test(clause.text)) this.ctx.addHeritage(cls, clause.text, 'extends', 'class_ref');
      }
    }
    for (const member of childrenOf(node.childForFieldName('body'))) {
      if (member.type.endsWith('method_signature')) this.memberType(member, cls);
      else this.walk(member, { scope: cls, self: cls, returnsFrom: null });
    }
  }

  private heritage(clause: TSNode, field: string, owner: GraphNode, relation: 'extends' | 'implements', ref: 'class_ref' | 'iface_ref'): void {
    const named = clause.childrenForFieldName(field).filter((c): c is TSNode => c !== null);
    for (const target of named.length > 0 ? named : childrenOf(clause)) {
      const name = target.type === 'member_expression' ? target.text : typeOf(target);
      if (name && /^[\w$.]+$/.test(name)) this.ctx.addHeritage(owner, name, relation, ref);
    }
  }

  private typeAlias(node: TSNode): void {
    const alias = this.ctx.addType(node, 'interface', 'type');
    if (!alias) return;
    alias.properties.kind = 'type_alias';
    const value = node.childForFieldName('value');
    const type = typeOf(value);
    if (type) alias.properties.alias = type;
    for (const part of value?.type === 'intersection_type' ? childrenOf(value) : [value]) {
      if (part?.type === 'object_type') this.memberTypes(part, alias);
    }
  }

  private memberTypes(body: TSNode | null, owner: GraphNode): void {
    for (const member of childrenOf(body)) this.memberType(member, owner);
  }

  private memberType(member: TSNode, owner: GraphNode): void {
    const name = member.childForFieldName('name')?.text;
    if (!name) return;
    if (member.type === 'property_signature') {
      this.ctx.setField(owner, name, typeOf(member.childForFieldName('type')) ?? UNKNOWN);
    } else if (member.type.endsWith('method_signature')) {
      // Known as a method even if the graph has not what it returns.
      this.ctx.setField(owner, name, `()${typeOf(member.childForFieldName('return_type')) ?? UNKNOWN}`);
    }
  }

  private field(node: TSNode, place: Place): void {
    const name = (node.childForFieldName('name') ?? node.childForFieldName('property'))?.text;
    const value = node.childForFieldName('value');
    if (!name || !place.self) return;
    if (value && FUNCTION_VALUES.has(value.type)) {
      this.namedFunction(value, node, name, place, value.type);
      return;
    }
    this.ctx.setField(place.self, name, typeOf(node.childForFieldName('type')) ?? this.chain(value, place));
    if (value) this.walk(value, place);
  }

  private variable(node: TSNode, place: Place): void {
    const { ctx } = this;
    const name = node.childForFieldName('name');
    const value = node.childForFieldName('value');
    if (!name) return;
    const written = typeOf(node.childForFieldName('type'));
    if (name.type === 'identifier' && value && FUNCTION_VALUES.has(value.type)) {
      this.announce(node);
      const fn = ctx.addFunction(value, node, name.text, value.type);
      const returns = typeOf(value.childForFieldName('return_type')) ?? (written?.startsWith('()') ? written.slice(2) : null);
      if (returns) fn.properties.returns = returns;
      // An arrow function keeps `this`, but is no member itself.
      this.functionBody(value, { scope: fn, self: value.type === 'arrow_function' ? place.self : null, returnsFrom: fn });
      return;
    }
    const type = written ?? this.chain(value, place);
    bindPattern(name, type, ctx.localTypes);
    if (ctx.localTypes.isTopLevel && name.type === 'identifier' && type !== UNKNOWN) (ctx.names.variables ??= {})[name.text] = type;
    if (value) this.walk(value, place);
  }

  private loop(node: TSNode, place: Place): void {
    const { localTypes } = this.ctx;
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    localTypes.inBlock(() => {
      const element = node.childForFieldName('operator')?.text === 'of' ? step(this.chain(right, place), '[]') : UNKNOWN;
      // `for (const [key, value] of map)`
      if (left?.type === 'array_pattern') childrenOf(left).forEach((part, i) => bindPattern(part, i === 1 ? element : UNKNOWN, localTypes));
      else bindPattern(left, element, localTypes);
      if (right) this.walk(right, place);
      const body = node.childForFieldName('body');
      if (body) this.walk(body, place);
    });
  }

  /** Lets a search for a command, tool or message name find the place that handles it. */
  private switchCase(node: TSNode, scope: GraphNode): void {
    const value = node.childForFieldName('value');
    if (value?.type !== 'string') return;
    const name = unquote(value.text);
    const cases = (scope.properties.cases ??= {}) as Record<string, number>;
    if (/^[\w$.:/-]{2,80}$/.test(name) && !Object.hasOwn(cases, name) && Object.keys(cases).length < MAX_CASES) {
      cases[name] = node.startPosition.row + 1;
    }
  }

  private exported(node: TSNode, place: Place): void {
    const { names } = this.ctx;
    const module = unquote(node.childForFieldName('source')?.text ?? '');
    const declaration = node.childForFieldName('declaration');
    const value = node.childForFieldName('value');
    if (module) this.ctx.addImport(module, node);
    let exportsAll = module !== '';
    for (const child of childrenOf(node)) {
      if (child.type !== 'export_clause' && child.type !== 'namespace_export') continue;
      exportsAll = false;
      if (child.type === 'namespace_export') (names.exports ??= {})[child.firstNamedChild?.text ?? ''] = `${module}#*`;
      for (const specifier of child.type === 'export_clause' ? childrenOf(child) : []) {
        const name = specifier.childForFieldName('name')?.text;
        const alias = specifier.childForFieldName('alias')?.text ?? name;
        if (name && alias && (module || alias !== name)) (names.exports ??= {})[alias] = `${module}#${name}`;
      }
    }
    if (exportsAll) (names.exportsAllOf ??= []).push(module);
    if (node.children.some((c) => c?.type === 'default')) {
      const name = value?.type === 'identifier' ? value.text : declaration?.childForFieldName('name')?.text;
      if (name) (names.exports ??= {}).default = `#${name}`;
    }
    if (declaration) this.walk(declaration, place);
    if (value) this.walk(value, place);
  }

  private call(node: TSNode, place: Place): void {
    const called = node.childForFieldName('function');
    const module = importedModule(node);
    if (module) this.ctx.addImport(module, node);
    else this.callee(called, node, place);

    if (called) this.walk(called, place);
    const method = called?.type === 'member_expression' ? called.childForFieldName('property')?.text ?? '' : '';
    childrenOf(node.childForFieldName('arguments')).forEach((arg, i) => {
      if (i === 0 && arg.type === 'arrow_function' && PER_ELEMENT.has(method)) {
        const element = step(this.chain(called?.childForFieldName('object') ?? null, place), '[]');
        this.functionBody(arg, { ...place, returnsFrom: null }, null, element);
      } else {
        this.walk(arg, place);
      }
    });
  }

  private callee(called: TSNode | null, call: TSNode, place: Place): void {
    const { ctx } = this;
    if (called?.type === 'identifier') {
      const local = ctx.localTypes.get(called.text);
      if (local === undefined) ctx.addCall(place.scope, called.text, call);
      else if (local.startsWith('@')) ctx.addDirectCall(place.scope, local.slice(1), call);
      // A function from `const { save } = store`. Others, such as a callback parameter, have no definition to show.
      else if (/^[^([].*\.[^.()[\]]+$/.test(local)) ctx.addCall(place.scope, local, call);
    } else if (called?.type === 'super') {
      ctx.addCall(place.scope, 'super.constructor', call);
    } else if (called?.type === 'member_expression') {
      const property = called.childForFieldName('property');
      const owner = this.chain(called.childForFieldName('object'), place);
      if (property?.type === 'property_identifier') ctx.addMethodCall(place.scope, owner, property.text, call);
    } else if (called?.type === 'non_null_expression' || called?.type === 'parenthesized_expression') {
      this.callee(called.firstNamedChild, call, place);
    }
  }
}
