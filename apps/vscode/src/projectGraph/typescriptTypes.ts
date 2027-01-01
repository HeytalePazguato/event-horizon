/** Reads types and receivers of TypeScript and JavaScript syntax as texts of `typeChain`. */

import type { Node as TSNode } from 'web-tree-sitter';
import { UNKNOWN, step, type LocalTypes } from './typeChain.js';

/** Types that stand for their first argument. */
const WRAPPERS = new Set(['Promise', 'PromiseLike', 'Awaited', 'Readonly', 'Partial', 'Required', 'NonNullable', 'Pick', 'Omit']);
const COLLECTIONS = new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet', 'Iterable', 'IterableIterator', 'AsyncIterable']);
const MAPS = new Set(['Map', 'ReadonlyMap', 'WeakMap', 'Record']);

export function unquote(s: string): string {
  const isQuoted = s.length >= 2 && (s[0] === '"' || s[0] === "'" || s[0] === '`') && s.endsWith(s[0]);
  return isQuoted ? s.slice(1, -1) : s;
}

function collectionOf(name: string, args: TSNode[]): string | null {
  const item = typeOf((MAPS.has(name) ? args[1] : args[0]) ?? null);
  return item && `[]${item}`;
}

/** The type that an annotation or a type names. Null for strings, numbers, object types and the like. */
export function typeOf(node: TSNode | null): string | null {
  if (!node) return null;
  const children = node.namedChildren.filter((c): c is TSNode => c !== null);
  const first = (): string | null => children.map(typeOf).find((type) => type !== null) ?? null;
  switch (node.type) {
    case 'type_identifier':
    case 'identifier':
    case 'nested_type_identifier':
    case 'nested_identifier':
      return node.text.replace(/\s+/g, '');
    case 'type_annotation':
    case 'parenthesized_type':
    case 'readonly_type':
    case 'union_type':
    case 'intersection_type':
      return first();
    case 'array_type': {
      const item = first();
      return item && `[]${item}`;
    }
    case 'generic_type': {
      const name = node.childForFieldName('name')?.text ?? '';
      const args = (node.childForFieldName('type_arguments')?.namedChildren ?? []).filter((c): c is TSNode => c !== null);
      if (WRAPPERS.has(name)) return typeOf(args[0] ?? null);
      if (name === 'ReturnType') {
        const called = typeOf(args[0] ?? null);
        return called && step(called, '()');
      }
      return COLLECTIONS.has(name) || MAPS.has(name) ? collectionOf(name, args) : name || null;
    }
    case 'function_type':
      return `()${typeOf(node.childForFieldName('return_type')) ?? UNKNOWN}`;
    case 'type_query':
      return children[0] && /^[\w$.]+$/.test(children[0].text) ? children[0].text : null;
    case 'lookup_type': {
      const key = children[1]?.type === 'literal_type' ? unquote(children[1].text) : '';
      const owner = typeOf(children[0] ?? null);
      return owner && /^[\w$]+$/.test(key) ? step(owner, `.${key}`) : null;
    }
    default:
      return null;
  }
}

/** The module that `import('./x.js')` or `require('./x.js')` names. */
export function importedModule(call: TSNode): string | null {
  const called = call.childForFieldName('function');
  if (called?.type !== 'import' && !(called?.type === 'identifier' && called.text === 'require')) return null;
  const name = call.childForFieldName('arguments')?.firstNamedChild;
  return name?.type === 'string' ? unquote(name.text) || null : null;
}

/** What an expression gives, or `?`. `self` is the name of the class around it. */
export function chainOf(node: TSNode | null, locals: LocalTypes, self: string | null): string {
  if (!node) return UNKNOWN;
  const of = (inner: TSNode | null): string => chainOf(inner, locals, self);
  switch (node.type) {
    case 'identifier': {
      const local = locals.get(node.text);
      // A function of this file is found by its name.
      return local === undefined || local.startsWith('@') ? node.text : local;
    }
    case 'this':
      return self ?? UNKNOWN;
    case 'super':
      return 'super';
    case 'member_expression': {
      const property = node.childForFieldName('property');
      return property?.type === 'property_identifier' ? step(of(node.childForFieldName('object')), `.${property.text}`) : UNKNOWN;
    }
    case 'subscript_expression':
      return step(of(node.childForFieldName('object')), '[]');
    case 'call_expression': {
      const module = importedModule(node);
      return module ? `<${module}>` : step(of(node.childForFieldName('function')), '()');
    }
    case 'new_expression': {
      const type = node.childForFieldName('constructor');
      const args = node.childForFieldName('type_arguments')?.namedChildren.filter((c): c is TSNode => c !== null);
      // `new Map<string, Store>()`
      const isCollection = type !== null && args !== undefined && (COLLECTIONS.has(type.text) || MAPS.has(type.text));
      return (isCollection && collectionOf(type.text, args)) || of(type);
    }
    case 'as_expression':
    case 'satisfies_expression': {
      const type = typeOf(node.namedChild(1));
      return type && type !== 'const' ? type : of(node.namedChild(0));
    }
    case 'await_expression':
    case 'parenthesized_expression':
    case 'non_null_expression':
      return of(node.firstNamedChild);
    case 'assignment_expression':
      return of(node.childForFieldName('right'));
    case 'binary_expression': {
      const operator = node.childForFieldName('operator')?.text;
      if (operator !== '??' && operator !== '||' && operator !== '&&') return UNKNOWN;
      const left = operator === '&&' ? UNKNOWN : of(node.childForFieldName('left'));
      return left === UNKNOWN ? of(node.childForFieldName('right')) : left;
    }
    case 'ternary_expression': {
      const yes = of(node.childForFieldName('consequence'));
      return yes === UNKNOWN ? of(node.childForFieldName('alternative')) : yes;
    }
    default:
      return UNKNOWN;
  }
}

/** Declares the names of a variable, a parameter or a destructuring of it. */
export function bindPattern(pattern: TSNode | null, chain: string, locals: LocalTypes): void {
  switch (pattern?.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      locals.set(pattern.text, chain);
      return;
    case 'assignment_pattern':
    case 'object_assignment_pattern': {
      const left = pattern.childForFieldName('left');
      bindPattern(left, left?.type === 'shorthand_property_identifier_pattern' ? step(chain, `.${left.text}`) : chain, locals);
      return;
    }
    case 'object_pattern':
      for (const child of pattern.namedChildren) {
        if (child?.type === 'pair_pattern') {
          const key = child.childForFieldName('key');
          bindPattern(child.childForFieldName('value'), key?.type === 'property_identifier' ? step(chain, `.${key.text}`) : UNKNOWN, locals);
        } else if (child?.type === 'shorthand_property_identifier_pattern') {
          bindPattern(child, step(chain, `.${child.text}`), locals);
        } else {
          bindPattern(child, child?.type === 'object_assignment_pattern' ? chain : UNKNOWN, locals);
        }
      }
      return;
    case 'array_pattern':
    case 'rest_pattern':
      for (const child of pattern.namedChildren) bindPattern(child, UNKNOWN, locals);
      return;
  }
}

/** The names of imports as in `FileNames.imports`. */
export function importedNames(clause: TSNode, module: string): Record<string, string> {
  const names: Record<string, string> = {};
  for (const child of clause.namedChildren) {
    if (child?.type === 'identifier') names[child.text] = `${module}#default`;
    else if (child?.type === 'namespace_import') names[child.firstNamedChild?.text ?? ''] = `${module}#*`;
    else if (child?.type === 'named_imports') {
      for (const specifier of child.namedChildren) {
        const name = specifier?.childForFieldName('name')?.text;
        if (name) names[specifier?.childForFieldName('alias')?.text ?? name] = `${module}#${unquote(name)}`;
      }
    }
  }
  return names;
}
