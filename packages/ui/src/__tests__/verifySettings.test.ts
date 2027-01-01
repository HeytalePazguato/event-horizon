/** Verify commands in the settings window: the switch and the list of allowed commands. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useCommandCenterStore } from '../store.js';
import { VerifyApprovalList } from '../panels/SettingsModal.js';

const approvals = [
  { project: '/work/shop', command: 'pnpm test', shown: '   1: pnpm test' },
  { project: '/work/bank', command: 'a\u202eb', shown: '   1: a<U+202E>b' },
];

type Element = ReactElement<{ children?: ReactNode; onClick?: () => void }>;

/** All buttons below an element that needs no hooks. */
function buttonsIn(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(buttonsIn);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [...(element.type === 'button' ? [element] : []), ...buttonsIn(element.props.children)];
}

beforeEach(() => useCommandCenterStore.setState(useCommandCenterStore.getInitialState()));

describe('the store', () => {
  it('asks by default and keeps what the extension sends', () => {
    const { setAskBeforeVerify, setVerifyApprovals, askBeforeVerify } = useCommandCenterStore.getState();
    expect(askBeforeVerify).toBe(true);
    setAskBeforeVerify(false);
    setVerifyApprovals(approvals);
    expect(useCommandCenterStore.getState()).toMatchObject({ askBeforeVerify: false, verifyApprovals: approvals });
  });
});

describe('the list of allowed commands', () => {
  it('shows project and readable command', () => {
    const markup = renderToStaticMarkup(createElement(VerifyApprovalList, { approvals }));
    expect(markup).toContain('/work/shop');
    expect(markup).toContain('a&lt;U+202E&gt;b');
    expect(markup).not.toContain('\u202e');
    expect(markup).not.toContain('title=');
  });

  it('takes back the command of its row', () => {
    const onRemove = vi.fn();
    const buttons = buttonsIn(VerifyApprovalList({ approvals, onRemove }) as ReactElement);
    expect(buttons).toHaveLength(2);
    buttons[1].props.onClick!();
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('/work/bank', 'a\u202eb');
  });

  it('is not there without commands', () => {
    expect(renderToStaticMarkup(createElement(VerifyApprovalList, { approvals: [] }))).toBe('');
  });
});
