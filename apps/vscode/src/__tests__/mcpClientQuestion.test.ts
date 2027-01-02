import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { askAboutClient, createClientKey } from '../mcpClientQuestion.js';

vi.mock('vscode', async (original) => ({ ...await original<object>() }));

const info = vi.fn();
const input = vi.fn();
const writeText = vi.fn();

beforeEach(() => {
  for (const mock of [info, input, writeText]) mock.mockReset();
  Object.assign(vscode.window, { showInformationMessage: info, showInputBox: input });
  Object.assign(vscode, { env: { clipboard: { writeText } } });
});

const question = { signInId: 'x', clientId: 'c', name: 'Claude Code', redirectUri: 'http://localhost:3118/callback', code: 'K7QM' };

/** The field on the screen, and what the user does with it. */
function openField(asked = question) {
  const on: Record<string, (value?: unknown) => void> = {};
  const listen = (name: string) => (run: (value?: unknown) => void) => { on[name] = run; };
  const field = {
    value: '', title: '', prompt: '', placeholder: '', ignoreFocusOut: false, validationMessage: undefined as string | undefined,
    buttons: [] as Array<{ tooltip: string }>,
    onDidChangeValue: listen('change'), onDidAccept: listen('accept'), onDidTriggerButton: listen('button'), onDidHide: listen('hide'),
    show: vi.fn(),
    // The editor reports a field that is closed by its extension as hidden, too.
    dispose: vi.fn(() => on.hide()),
  };
  class ThemeIcon { constructor(readonly id: string) {} }
  Object.assign(vscode, { ThemeIcon });
  Object.assign(vscode.window, { createInputBox: () => field });
  const answer = askAboutClient(asked);
  const type = (value: string): void => { field.value = value; on.change(value); on.accept(); };
  return { field, on, answer, type };
}

describe('the question about a program', () => {
  it('stays open and says who asks', () => {
    const { field } = openField();
    expect(field.show).toHaveBeenCalled();
    expect(field.ignoreFocusOut).toBe(true);
    expect(field.title).toContain('"Claude Code"');
    for (const part of ['chose its name itself', 'did not start this sign-in yourself', 'http://localhost:3118/callback']) expect(field.prompt).toContain(part);
    expect(JSON.stringify([field.title, field.prompt, field.placeholder])).not.toContain('K7QM');
  });

  it.each(['K7QM', ' k7qm ', 'K7-QM', 'k 7 q m'])('allows the program with the code typed as "%s"', async (typed) => {
    const { type, answer, field } = openField();
    type(typed);
    expect(await answer).toBe('allow');
    expect(field.dispose).toHaveBeenCalledOnce();
  });

  it('does not count an empty answer, and gives three tries', async () => {
    const { type, answer, field } = openField();
    type('');
    expect(field.validationMessage).toBeUndefined();
    type('AAAA');
    expect(field.validationMessage).toContain('Tries left: 2');
    type('BBBB');
    type('CCCC');
    expect(await answer).toBeNull();
    type('K7QM');
    expect(await answer).toBeNull();
    expect(info.mock.calls.flat()).toEqual([expect.stringContaining('wrong 3 times')]);
  });

  it('can be closed, refused and turned off', async () => {
    const closed = openField();
    closed.on.hide();
    expect(await closed.answer).toBeNull();
    const refused = openField();
    refused.on.button(refused.field.buttons[0]);
    expect(await refused.answer).toBe('refuse');
    const off = openField();
    off.on.button(off.field.buttons[1]);
    expect(await off.answer).toBe('stop');
  });

  it('shows an address without characters that mislead, and keeps its start', () => {
    const { field } = openField({ ...question, name: '', redirectUri: `http://localhost:1/[x](command:y)\u202e${'z'.repeat(500)}` });
    expect(field.title).toContain('A program without a name');
    expect(field.prompt).toContain('http://localhost:1/x(command:y)<U+202E>');
    expect(field.prompt).not.toMatch(/[[\]\u202e]/);
    expect(field.prompt.length).toBeLessThan(500);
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
