import { describe, expect, it } from 'vitest';
import type { GraphNode } from '../../projectGraph/index';
import { SearchIndex, wordsOf } from '../../projectGraph/searchIndex';

function node(label: string, sourceFile: string, more: Partial<GraphNode> = {}): GraphNode {
  return { id: `${sourceFile}:${label}`, label, type: 'function', sourceFile, properties: {}, tag: 'EXTRACTED', confidence: 1, createdAt: 0, updatedAt: 0, ...more };
}
const indexOf = (...nodes: GraphNode[]): SearchIndex => {
  const index = new SearchIndex();
  for (const each of nodes) index.add(each);
  return index;
};

describe('wordsOf', () => {
  it('splits names of all styles alike', () => {
    for (const name of ['readGraphFile', 'read_graph_file', 'ReadGraphFile', 'read-graph-file', 'READ_GRAPH_FILE']) expect(wordsOf(name)).toEqual(wordsOf('read graph file'));
    expect(wordsOf('parseJSONText')).toEqual(wordsOf('parse json text'));
  });
});

describe('a search', () => {
  it('ranks names before properties, source before tests and known nodes before placeholders', () => {
    const inText = node('other', '/a/x.ts', { properties: { docstring: 'Merges the plan.' } });
    const inTest = node('mergePlan', '/a/__tests__/x.test.ts');
    const inSource = node('mergePlans', '/a/plans.ts');
    const unknown = node('mergePlan', '/a/y.ts', { id: 'func_ref:mergePlan', sourceFile: undefined, tag: 'INFERRED' });
    const found = indexOf(unknown, inText, inTest, inSource).search('merge the plan', {});
    expect(found.slice(0, 2)).toEqual([inSource.id, inTest.id]);
    expect(found).toContain(inText.id);
  });

  it('leaves out removed nodes and those that the filter excludes', () => {
    const a = node('mergePlan', '/a/plans.ts');
    const b = node('mergeGraph', '/a/graph.ts', { type: 'class' });
    const index = indexOf(a, b);
    expect(index.search('merge', { type: 'class' })).toEqual([b.id]);
    index.remove(a.id);
    expect(index.search('merge', {})).toEqual([b.id]);
  });
});
