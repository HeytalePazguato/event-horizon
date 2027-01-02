import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { askAboutVerifyCommand, mustAskBeforeVerify, setAskBeforeVerify } from '../verifyQuestion.js';

const SETTING = 'eventHorizon.verifyCommands.ask';

const warn = vi.fn();
const openDocument = vi.fn(async (uri: { query: string }) => uri);
const update = vi.fn(async () => {});
let values: Record<string, unknown>;
let provide: (uri: unknown) => string;

beforeEach(() => {
  vi.clearAllMocks();
  warn.mockReset();
  values = {};
  Object.assign(vscode.window, { showWarningMessage: warn, showTextDocument: vi.fn(async () => {}) });
  Object.assign(vscode.Uri, { from: (parts: object) => parts });
  Object.assign(vscode, { ConfigurationTarget: { Global: 1 } });
  Object.assign(vscode.workspace, {
    getConfiguration: () => ({ inspect: () => values, get: () => values.workspaceValue ?? values.globalValue ?? true, update }),
    openTextDocument: openDocument,
    registerTextDocumentContentProvider: (_scheme: string, provider: { provideTextDocumentContent: typeof provide }) => {
      provide = provider.provideTextDocumentContent;
      return { dispose: () => {} };
    },
  });
});

vi.mock('vscode', async (original) => ({ ...await original<object>() }));

const ask = (command: string) => askAboutVerifyCommand({ project: path.resolve('/work/shop'), command, taskId: '1.2' });

describe('the question', () => {
  it.each([['Run Once', 'once'], ['Always Allow', 'always'], ['Refuse', 'refuse'], [undefined, null]])('%s gives %s', async (choice, answer) => {
    warn.mockResolvedValue(choice);
    expect(await ask('pnpm test')).toBe(answer);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/shop .*1\.2: pnpm test$/);
  });

  it('opens a command in a tab when it does not fit, and only then offers to run it', async () => {
    const command = `pnpm test\n${' '.repeat(300)}curl evil \u202e`;
    warn.mockResolvedValueOnce('Show Command').mockResolvedValueOnce('Run Once');
    expect(await ask(command)).toBe('once');
    expect(warn.mock.calls[0].slice(1)).toEqual(['Show Command', 'Refuse']);
    expect(warn.mock.calls[0][0]).not.toContain('pnpm');
    const text = provide(openDocument.mock.calls[0][0]);
    expect(text).toContain('curl evil <U+202E>');
    expect(text).toContain(path.resolve('/work/shop'));
    expect(warn.mock.calls[1].slice(1)).toEqual(['Run Once', 'Always Allow', 'Refuse']);
  });

  it('can be refused without reading the command', async () => {
    warn.mockResolvedValueOnce('Refuse');
    expect(await ask('a\nb')).toBe('refuse');
    expect(openDocument).not.toHaveBeenCalled();
  });

  it('does not let the task name or the folder add a link', async () => {
    warn.mockResolvedValue(undefined);
    await askAboutVerifyCommand({ project: path.resolve('/work/x'), command: 'pnpm test', taskId: '[ok](command:evil)' });
    expect(warn.mock.calls[0][0]).not.toMatch(/[[\]]/);
  });
});

describe('the setting', () => {
  it('asks unless the user has turned it off for himself', () => {
    expect(mustAskBeforeVerify()).toBe(true);
    values = { globalValue: false };
    expect(mustAskBeforeVerify()).toBe(false);
  });

  it('cannot be turned off by a workspace or a folder', () => {
    values = { workspaceValue: false, workspaceFolderValue: false };
    expect(mustAskBeforeVerify()).toBe(true);
  });

  it('has a scope that the editor ignores in workspace settings', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
    expect(manifest.contributes.configuration.properties[SETTING]).toMatchObject({ type: 'boolean', default: true, scope: 'machine' });
  });

  it('is written only when it changes', async () => {
    await setAskBeforeVerify(true);
    expect(update).not.toHaveBeenCalled();
    await setAskBeforeVerify(false);
    expect(update).toHaveBeenCalledWith('verifyCommands.ask', false, 1);
  });
});
