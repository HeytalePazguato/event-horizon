/** Programs with access in the settings window. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useCommandCenterStore, type McpClient } from '../store.js';
import { McpClientList } from '../panels/SettingsModal.js';

const clients: McpClient[] = [
  { id: 'a', kind: 'login', name: 'Claude Code', since: 1_000_000_000_000, lastUsed: 1_100_000_000_000 },
  { id: 'b', kind: 'key', name: 'my-agent', since: 1_000_000_000_000, lastUsed: null },
  { id: 'c', kind: 'refused', name: '', since: 1_000_000_000_000, lastUsed: null },
];

type Element = ReactElement<{ children?: ReactNode; onClick?: () => void }>;

function buttonsIn(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(buttonsIn);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [...(element.type === 'button' ? [element] : []), ...buttonsIn(element.props.children)];
}

beforeEach(() => useCommandCenterStore.setState(useCommandCenterStore.getInitialState()));

describe('the list of connected programs', () => {
  it('shows name, kind, since when and the last use', () => {
    const markup = renderToStaticMarkup(createElement(McpClientList, { clients, ask: true }));
    expect(markup).toMatch(/Claude Code.*signed in/);
    expect(markup).toMatch(/my-agent.*key/);
    expect(markup).toMatch(/Program without a name.*refused/);
    expect(markup).toContain('2001');
    expect(markup).toMatch(/last used [^<]*2004/);
    expect(markup).toContain('not used yet');
    expect(markup).not.toContain('title=');
  });

  it('removes the program of its row, switches the questions and asks for a key', () => {
    const [onRemove, onAsk, onCreateKey] = [vi.fn(), vi.fn(), vi.fn()];
    const buttons = buttonsIn(McpClientList({ clients, ask: false, onRemove, onAsk, onCreateKey }) as ReactElement);
    expect(buttons).toHaveLength(5);
    for (const button of buttons) button.props.onClick!();
    expect(onRemove.mock.calls).toEqual([['a'], ['b'], ['c']]);
    expect(onAsk).toHaveBeenCalledExactlyOnceWith(true);
    expect(onCreateKey).toHaveBeenCalledOnce();
  });

  it('comes from the extension', () => {
    useCommandCenterStore.getState().setMcpClients(clients, false);
    expect(useCommandCenterStore.getState()).toMatchObject({ mcpClients: clients, askAboutClients: false });
  });
});
