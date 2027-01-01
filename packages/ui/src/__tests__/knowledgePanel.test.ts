/**
 * Knowledge tab: which entries a project shows, how they are marked and what
 * choosing a project in the menu sends.
 */

import { describe, it, expect, vi } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AssignMenu,
  KnowledgePanel,
  entriesOfProject,
  knowledgeAssignMessage,
  projectLabels,
  type KnowledgeEntry,
  type KnowledgePanelProps,
} from '../panels/KnowledgePanel.js';

const ALPHA = '/work/alpha';
const BETA = '/work/beta';

const entry = (key: string, more: Partial<KnowledgeEntry> = {}): KnowledgeEntry =>
  ({ key, value: 'v', scope: 'workspace', author: 'user', authorId: 'user', createdAt: 1, updatedAt: 1, ...more });

const workspace = [
  entry('of-alpha', { assignment: 'project', projectRoot: ALPHA }),
  entry('of-beta', { assignment: 'project', projectRoot: BETA }),
  entry('for-all', { assignment: 'all' }),
  entry('from-before'),
];

const html = (props: Partial<KnowledgePanelProps> = {}) => renderToStaticMarkup(createElement(KnowledgePanel, {
  workspace, plan: [], onAdd: () => {}, onEdit: () => {}, onDelete: () => {}, onAssign: () => {}, ...props,
}));
const keys = (markup: string) => workspace.map((e) => e.key).filter((key) => markup.includes(`>${key}<`));

describe('project filter', () => {
  it('shows the entries of a project with those for all projects', () => {
    const of = (filter: string) => entriesOfProject(workspace, filter).map((e) => e.key);
    expect(of(ALPHA)).toEqual(['of-alpha', 'for-all']);
    expect(of('unassigned')).toEqual(['from-before']);
    expect(of('every')).toHaveLength(4);
  });

  it('ignores the case of Windows paths only', () => {
    const at = (root: string) => [entry('k', { assignment: 'project', projectRoot: root })];
    expect(entriesOfProject(at('C:\\Work\\App'), 'c:/work/app')).toHaveLength(1);
    expect(entriesOfProject(at('/Work/App'), '/work/app')).toHaveLength(0);
  });

  it('has the project of the window selected first', () => {
    const markup = html({ currentProject: BETA, projects: [ALPHA, BETA] });
    expect(keys(markup)).toEqual(['of-beta', 'for-all']);
    expect(markup).toMatch(/<option value="\/work\/beta" selected="">beta \(this window\)<\/option>/);
    expect(markup.indexOf('>beta (this window)<')).toBeLessThan(markup.indexOf('>alpha<'));
  });

  it('shows everything in a window without a project', () => {
    expect(keys(html())).toEqual(['of-alpha', 'of-beta', 'for-all', 'from-before']);
  });

  it('names folders by as much of the path as tells them apart', () => {
    expect([...projectLabels(['/a/client/app', '/a/server/app', '/a/docs']).values()]).toEqual(['client/app', 'server/app', 'docs']);
  });
});

describe('entries without a project', () => {
  it('are marked, and the panel says why no agent gets them', () => {
    const markup = html();
    expect(markup).toContain('>No project</span>');
    expect(markup).toContain('1 entry has no project. No agent gets it until you assign it.');
    expect(markup).toContain('>All projects</span>');
    expect(markup).not.toContain('title="');
  });

  it('are counted while the project of the window is shown', () => {
    expect(html({ currentProject: ALPHA })).toContain('1 entry has no project.');
  });
});

describe('assign menu', () => {
  const projects = [{ root: ALPHA, label: 'alpha' }, { root: BETA, label: 'beta' }];
  type Select = ReactElement<{ onChange(e: { target: { value: string } }): void }>;
  const menu = (of: KnowledgeEntry, onAssign: (key: string, target: string, from: string) => void = () => {}) => AssignMenu({ entry: of, projects, onAssign }) as Select;

  it('lists the other projects and All projects', () => {
    const markup = renderToStaticMarkup(menu(workspace[0]));
    expect(markup).toContain('>beta</option>');
    expect(markup).toContain('>All projects</option>');
    expect(markup).not.toContain('>alpha</option>');
  });

  it('sends the entry, the chosen project and where the entry is now', () => {
    const post = vi.fn();
    const onAssign = (key: string, target: string, from: string) => post(knowledgeAssignMessage(key, target, from));
    menu(workspace[3], onAssign).props.onChange({ target: { value: BETA } });
    menu(workspace[0], onAssign).props.onChange({ target: { value: 'all' } });
    menu(workspace[0], onAssign).props.onChange({ target: { value: '' } });
    expect(post.mock.calls).toEqual([
      [{ type: 'knowledge-assign', key: 'from-before', target: BETA, from: 'unassigned' }],
      [{ type: 'knowledge-assign', key: 'of-alpha', target: 'all', from: ALPHA }],
    ]);
  });
});

describe('result of assigning', () => {
  it('explains why an entry was not moved', () => {
    const shown = (result: 'not-found' | 'key-exists') => html({ projects: [BETA], assignOutcome: { key: 'k', target: BETA, result } });
    expect(shown('key-exists')).toContain('beta already has an entry with this key.');
    expect(shown('not-found')).toContain('It no longer exists where it was.');
  });
});
