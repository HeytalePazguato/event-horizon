/** Addresses that the tab asks to open in the browser. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { WebviewBus } from '../session/webviewBus';
import { createUniverseTab } from '../webviewProvider';

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn(async (_uri: unknown) => true) }));
vi.mock('vscode', async (original) => ({
  ...await original<typeof import('vscode')>(),
  env: { openExternal },
  Uri: { parse: (address: string) => address },
}));

const warning = vi.fn(async (_text: string) => undefined);
let send: (message: { type: string } & Record<string, unknown>) => void;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(vscode.window, { showWarningMessage: warning });
  Object.assign(vscode.workspace, { onDidChangeConfiguration: () => ({ dispose: () => {} }) });
  const bus = new WebviewBus({ windowId: 'w', show: () => {} });
  createUniverseTab({ subscriptions: [] } as unknown as vscode.ExtensionContext, bus, () => [], async () => []);
  send = (message) => bus.handleAction('w', message);
});

const opened = (): unknown[] => openExternal.mock.calls.map(([uri]) => uri);

describe.each(['open-marketplace-url', 'install-skill-from-url'])('%s', (type) => {
  it('opens https', () => {
    send({ type, url: 'https://example.com/skills?q=a%20b' });
    expect(opened()).toEqual(['https://example.com/skills?q=a%20b']);
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    'file:///C:/Windows/System32/calc.exe', 'vscode://some.extension/run', 'ms-settings:privacy', 'command:workbench.action.quit',
    'javascript:alert(1)', '//server/share', '\\\\server\\share', 'C:\\tool.exe', 'text', '',
  ])('shows %j instead of opening it', (url) => {
    send({ type, url });
    expect(opened()).toEqual([]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain(url);
  });
});

describe('http', () => {
  it('opens for a marketplace that the user entered', () => {
    send({ type: 'open-marketplace-url', url: 'http://skills.local:8080/' });
    expect(opened()).toEqual(['http://skills.local:8080/']);
  });

  it('does not open for the address of a search result', () => {
    send({ type: 'install-skill-from-url', url: 'http://example.com/skill' });
    expect(opened()).toEqual([]);
    expect(warning.mock.calls[0][0]).toContain('http://example.com/skill');
  });

  it('opens for a result that has only the address of its marketplace', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    try {
      send({ type: 'marketplace-search', marketplaceUrl: 'http://skills.local', query: 'a' });
      send({ type: 'install-skill-from-url', url: 'http://skills.local' });
      expect(opened()).toEqual(['http://skills.local/']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('shows an address without making a link of it', () => {
  send({ type: 'open-marketplace-url', url: '[Open](command:workbench.action.quit)' });
  expect(warning.mock.calls[0][0]).toContain('%5BOpen%5D(command:workbench.action.quit)');
});
