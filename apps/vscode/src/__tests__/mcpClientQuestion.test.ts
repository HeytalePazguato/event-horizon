import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { askAboutClient, createClientKey } from '../mcpClientQuestion.js';

vi.mock('vscode', async (original) => ({ ...await original<object>() }));

const warn = vi.fn();
const info = vi.fn();
const input = vi.fn();
const writeText = vi.fn();

beforeEach(() => {
  for (const mock of [warn, info, input, writeText]) mock.mockReset();
  Object.assign(vscode.window, { showWarningMessage: warn, showInformationMessage: info, showInputBox: input });
  Object.assign(vscode, { env: { clipboard: { writeText } } });
});

const question = { signInId: 'x', clientId: 'c', name: 'Claude Code', redirectUri: 'http://localhost:3118/callback', code: 'K7QM' };

describe('the question about a program', () => {
  it.each([['Allow', 'allow'], ['Refuse', 'refuse'], ['Stop Asking', 'stop'], [undefined, null]])('%s gives %s', async (choice, answer) => {
    warn.mockResolvedValue(choice);
    expect(await askAboutClient(question)).toBe(answer);
    const [message, ...buttons] = warn.mock.calls[0];
    for (const part of ['"Claude Code"', 'comes from the program itself', 'just started', 'K7QM', 'http://localhost:3118/callback']) expect(message).toContain(part);
    expect(buttons).toEqual(['Allow', 'Refuse', 'Stop Asking']);
  });

  it('shows an address without characters that mislead, and keeps its start', async () => {
    await askAboutClient({ ...question, name: '', redirectUri: `http://localhost:1/[x](command:y)\u202e${'z'.repeat(500)}` });
    const [message] = warn.mock.calls[0];
    expect(message).toContain('A program without a name');
    expect(message).toContain('http://localhost:1/x(command:y)<U+202E>');
    expect(message).not.toMatch(/[[\]\u202e]/);
    expect(message.length).toBeLessThan(500);
  });
});

describe('a new key', () => {
  it('is shown once and copied', async () => {
    input.mockResolvedValue(' my-agent ');
    info.mockResolvedValue('Copy Key');
    const create = vi.fn(async () => 'eh_key_abc');
    await createClientKey(create);
    expect(create).toHaveBeenCalledExactlyOnceWith('my-agent');
    expect(info.mock.calls[0][1]).toMatchObject({ modal: true, detail: expect.stringContaining('eh_key_abc') });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('eh_key_abc');
  });

  it('is not made without a name', async () => {
    input.mockResolvedValue(undefined);
    const create = vi.fn();
    await createClientKey(create);
    expect(create).not.toHaveBeenCalled();
  });
});
