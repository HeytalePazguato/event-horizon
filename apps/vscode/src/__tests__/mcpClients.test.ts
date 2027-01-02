/** Who may use the MCP tools: the question, its limits, and keys. Two windows in one process. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentKey, createKey, listClients, McpClients, NO_MCP_CLIENTS, programName, removeClient, setAskAboutClients,
  type McpClientsState, type SignInAnswer, type SignInQuestion,
} from '../mcpClients.js';
import type { SignInRequest } from '../mcpOAuth.js';
import { StateHolder } from '../session/slices.js';
import { WindowRegistry } from '../session/windowRegistry.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Shown extends SignInQuestion {
  windowId: string;
  answer(answer: SignInAnswer | null): void;
}

interface Window {
  state: StateHolder<McpClientsState>;
  clients: McpClients;
  handlers: Map<string, (params: unknown, windowId: string) => unknown>;
  inWindow: Map<string, (params: unknown) => unknown>;
  open: boolean;
}

let windows: WindowRegistry;
let parts: Map<string, Window>;
let host: string | null;
let shown: Shown[];
let late: string[];

function addWindow(windowId: string): void {
  const handlers: Window['handlers'] = new Map();
  const inWindow: Window['inWindow'] = new Map();
  const state = new StateHolder(NO_MCP_CLIENTS);
  windows.set({ windowId, editorName: 'Editor', extensionVersion: '1', folders: [] });
  const clients = new McpClients({
    windowId, state, windows,
    isHost: () => host === windowId,
    secret: () => 'shared secret',
    ask: (question) => new Promise((resolve) => { shown.push({ ...question, windowId, answer: resolve }); }),
    tellLate: (question) => { late.push(question.name); },
    requests: {
      handle: (method, run) => { handlers.set(method, run); },
      handleInWindow: (method, run) => { inWindow.set(method, run); },
      requestWindow: async (target, method, params) => {
        const window = parts.get(target);
        if (!window?.open) throw new Error('The window is not connected');
        return window.inWindow.get(method)!(JSON.parse(JSON.stringify(params)));
      },
      request: async (method, params) => {
        if (!host) throw new Error('not connected');
        return parts.get(host)!.handlers.get(method)!(params === undefined ? undefined : JSON.parse(JSON.stringify(params)), windowId);
      },
    },
  });
  parts.set(windowId, { state, clients, handlers, inWindow, open: true });
}

const hostWindow = (): Window => parts.get(host!)!;
const state = (): StateHolder<McpClientsState> => hostWindow().state;

const request = (name: string, more: Partial<SignInRequest> = {}): SignInRequest =>
  ({ clientId: `id-${name}`, name, redirectUri: 'http://localhost:1/cb', codeChallenge: `challenge-${name}`, state: 's', ...more });
const signIn = (name: string, more?: Partial<SignInRequest>) => hostWindow().clients.signIn(request(name, more));
const outcome = async (name: string, more?: Partial<SignInRequest>) => (await signIn(name, more)).outcome;

/** Lets everything run that waits for no timer. */
const settle = () => vi.advanceTimersByTimeAsync(0);

async function answer(number: number, choice: SignInAnswer | null): Promise<void> {
  shown[number].answer(choice);
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  windows = new WindowRegistry();
  parts = new Map();
  shown = [];
  late = [];
  host = 'host';
  addWindow('host');
  addWindow('other');
});
afterEach(() => vi.useRealTimers());

describe('a new program', () => {
  it('gets an answer at once, waits at its next request, and is in only after Allow', async () => {
    const first = await signIn('Claude Code');
    expect(first).toMatchObject({ outcome: 'waiting', name: 'Claude Code', code: expect.stringMatching(/^[A-Z2-9]{4}$/) });
    await settle();
    expect(shown).toMatchObject([{ name: 'Claude Code', code: first.code, redirectUri: 'http://localhost:1/cb' }]);

    let result: string | null = null;
    void outcome('Claude Code').then((o) => { result = o; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(result).toBeNull();
    expect(hostWindow().clients.redeem(first.signInId)).toBeNull();
    await answer(0, 'allow');
    expect(result).toBe('allowed');

    const { clients } = hostWindow();
    const program = clients.redeem(first.signInId)!;
    expect(clients.use(program)).toBe(true);
    expect(clients.redeem(first.signInId)).toBeNull();
    expect(listClients(state())).toMatchObject([{ id: program, name: 'Claude Code', kind: 'login' }]);
  });

  it('a request ends after some time, and the next one does not ask again', async () => {
    await signIn('A');
    const waiting = outcome('A');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await waiting).toBe('waiting');
    void signIn('A');
    await settle();
    expect(shown).toHaveLength(1);
  });

  it.each([['refuse', 'refused'], [null, 'waiting']] as const)('the answer %j ends this sign-in, and the next one is %s', async (choice, next) => {
    await signIn('A');
    const waiting = outcome('A');
    await settle();
    await answer(0, choice);
    expect(await waiting).toBe('denied');
    // Reloading the page asks nobody.
    expect(await outcome('A')).toBe('denied');
    expect(await outcome('A', { codeChallenge: 'new' })).toBe(next);
    expect(shown).toHaveLength(next === 'waiting' ? 2 : 1);
  });

  it('that was refused is asked about again when the user removes it from the list', async () => {
    await signIn('A');
    await answer(0, 'refuse');
    const [row] = listClients(state());
    expect(row).toMatchObject({ kind: 'refused', name: 'A' });
    removeClient(state(), row.id);
    expect(await outcome('A', { codeChallenge: 'new' })).toBe('waiting');
  });
});

describe('a permission', () => {
  async function allow(): Promise<string> {
    const { signInId } = await signIn('Claude Code');
    await settle();
    await answer(0, 'allow');
    return signInId;
  }

  it.each([
    ['the same name', { clientId: 'id-of-another-user' }],
    ['the same client ID', { codeChallenge: 'challenge-of-another-user' }],
    ['the same client ID and challenge, but another address', { redirectUri: 'http://localhost:2/cb' }],
  ])('does not count for another program with %s, before and after the first use', async (_what, more) => {
    const signInId = await allow();
    expect(await outcome('Claude Code', more)).toBe('waiting');
    hostWindow().clients.redeem(signInId);
    expect(await outcome('Claude Code', { ...more, state: 'later' })).toBe('waiting');
  });

  it('given to another program does not count for one with the same name that waits', async () => {
    const other = await signIn('Claude Code', { codeChallenge: 'x' });
    const own = await signIn('Claude Code');
    expect(own.code).not.toBe(other.code);
    await settle();
    expect(shown).toHaveLength(1);
    await answer(0, 'refuse');
    expect(shown.map((q) => q.code)).toEqual([other.code, own.code]);
  });

  it('is not needed again for a program that renews its tokens', async () => {
    const { clients } = hostWindow();
    const program = clients.redeem(await allow())!;
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(20 * DAY);
      expect(clients.use(program)).toBe(true);
    }
    expect(shown).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(32 * DAY);
    expect(listClients(state())).toEqual([]);
  });

  it('given late still counts for the page that is open', async () => {
    const { signInId } = await signIn('A');
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(await outcome('A')).toBe('late');
    await answer(0, 'allow');
    expect(await outcome('A')).toBe('allowed');
    expect(hostWindow().clients.redeem(signInId)).not.toBeNull();
  });

  it('for a program that has gone tells the user so, and ends after some time', async () => {
    await signIn('A');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await answer(0, 'allow');
    expect(late).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(await outcome('A')).not.toBe('allowed');
  });
});

describe('many sign-ins', () => {
  it('show one question at a time, and only a few wait', async () => {
    const outcomes = [];
    for (let i = 0; i < 20; i++) outcomes.push(await outcome(`P${i}`));
    await settle();
    expect(outcomes.filter((o) => o === 'waiting')).toHaveLength(5);
    expect(outcomes.slice(5).every((o) => o === 'busy')).toBe(true);
    expect(shown).toHaveLength(1);
    await answer(0, 'allow');
    expect(shown.map((q) => q.name)).toEqual(['P0', 'P1']);
  });

  it('stop asking for some minutes after three without permission', async () => {
    for (let i = 0; i < 3; i++) {
      expect(await outcome(`P${i}`)).toBe('waiting');
      await settle();
      await answer(i, i === 1 ? null : 'refuse');
    }
    expect(await outcome('P3')).toBe('busy');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await outcome('P3')).toBe('waiting');
  });

  it('that were left do not hold a place or show their question', async () => {
    for (let i = 0; i < 5; i++) await signIn(`P${i}`);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(await outcome('Mine')).toBe('waiting');
    await answer(0, 'allow');
    expect(shown.map((q) => q.name)).toEqual(['P0', 'Mine']);
  });

  it('are all refused after Stop Asking, until the user turns the questions on', async () => {
    await signIn('A');
    await signIn('B');
    const waiting = outcome('B');
    await settle();
    await answer(0, 'stop');
    expect(await waiting).toBe('off');
    expect(await outcome('C')).toBe('off');
    expect(shown).toHaveLength(1);
    setAskAboutClients(state(), true);
    expect(await outcome('C')).toBe('waiting');
  });
});

describe('the question appears', () => {
  it('in the window that the user used last', async () => {
    parts.get('other')!.clients.noteFocus();
    await signIn('A');
    await settle();
    expect(shown[0].windowId).toBe('other');
  });

  it('in the host window if none is known, or if that window does not answer', async () => {
    await signIn('A');
    await settle();
    await answer(0, 'allow');
    parts.get('other')!.clients.noteFocus();
    parts.get('other')!.open = false;
    await signIn('B');
    await settle();
    expect(shown.map((q) => q.windowId)).toEqual(['host', 'host']);
  });

  it('again in another window when its window closes', async () => {
    parts.get('other')!.clients.noteFocus();
    await signIn('A');
    await settle();
    windows.remove('other');
    await settle();
    expect(shown.map((q) => q.windowId)).toEqual(['other', 'host']);
  });
});

describe('after a change of the host', () => {
  function takeOver(): void {
    parts.get('other')!.state.restore(JSON.parse(JSON.stringify(parts.get('host')!.state.serialize())));
    parts.get('host')!.clients.reset();
    host = 'other';
  }

  it('programs, keys and refusals are the same, and a removal too', async () => {
    const { signInId } = await signIn('A');
    await answer(0, 'allow');
    const program = hostWindow().clients.redeem(signInId)!;
    const key = createKey(state(), 'agent');
    await signIn('B');
    await settle();
    await answer(1, 'refuse');
    takeOver();
    const { clients } = hostWindow();
    expect([clients.use(program), clients.useKey(key)]).toEqual([true, true]);
    expect(await outcome('B', { codeChallenge: 'new' })).toBe('refused');
    removeClient(state(), program);
    expect(clients.use(program)).toBe(false);
  });

  it('an answer that found no host reaches the next one', async () => {
    await signIn('A');
    await settle();
    host = null;
    await answer(0, 'allow');
    host = 'host';
    takeOver();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome('A')).toBe('allowed');
  });
});

describe('a key', () => {
  it('works until it is removed, alone, and is not stored', () => {
    const { clients } = hostWindow();
    const [one, two] = [createKey(state(), 'one'), createKey(state(), 'two')];
    expect(one).toMatch(/^eh_key_[\w-]{43}$/);
    expect(JSON.stringify(state().serialize())).not.toContain(one.slice(7));
    expect(clients.useKey(one)).toBe(true);
    expect(clients.useKey(`${one}x`)).toBe(false);
    removeClient(state(), listClients(state()).find((c) => c.name === 'one')!.id);
    expect([clients.useKey(one), clients.useKey(two)]).toEqual([false, true]);
  });

  it('is not the ID of a program, and the other way round', async () => {
    const { clients } = hostWindow();
    const key = createKey(state(), 'one');
    const [{ id }] = listClients(state());
    expect([clients.use(id), clients.useKey(id), clients.use(key)]).toEqual([false, false, false]);
  });

  it('notes its use, but not at every call', async () => {
    const { clients } = hostWindow();
    const key = createKey(state(), 'one');
    const changes = vi.fn();
    state().onChange(changes);
    for (let i = 0; i < 10; i++) clients.useKey(key);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(listClients(state())[0].lastUsed).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(MINUTE);
    clients.useKey(key);
    expect(changes).toHaveBeenCalledTimes(2);
  });
});

describe('the name of a program', () => {
  it.each([
    ['Claude Code (event-horizon)', 'Claude Code (event-horizon)'],
    ['a\u202eb\u200bc\nd\u0000', 'a b c d'],
    ['[Claude](command:evil) "x"', 'Claude(command:evil) x'],
    ['\u0421laude', '<U+0421>laude'],
    ['', ''],
  ])('%j becomes %j', (name, clean) => expect(programName(name)).toBe(clean));

  it('is short', () => expect(programName('x'.repeat(1000))).toBe(`${'x'.repeat(40)}...`));
});

describe('a connected agent', () => {
  const key = (reason: 'connect' | 'refresh', secret = 'secret') => agentKey(state(), 'claude-code', reason, secret);

  it('gets in without a question, with the same key at each start', async () => {
    const first = key('refresh')!;
    expect(key('refresh')).toBe(first);
    expect(key('connect')).toBe(first);
    expect(hostWindow().clients.useKey(first)).toBe(true);
    expect(listClients(state())).toMatchObject([{ kind: 'agent', name: 'Claude Code' }]);
    expect(JSON.stringify(state().get())).not.toContain(first);
    await settle();
    expect(shown).toEqual([]);
    expect(agentKey(state(), 'cursor', 'refresh', 'secret')).not.toBe(first);
  });

  it('stays out after the user removed it, until the user connects it again', () => {
    const first = key('refresh')!;
    expect(removeClient(state(), listClients(state())[0].id)).toBe('claude-code');
    expect(hostWindow().clients.useKey(first)).toBe(false);
    expect(key('refresh')).toBeNull();
    const second = key('connect')!;
    expect(second).not.toBe(first);
    expect(key('refresh')).toBe(second);
  });

  it('gets a new key when the secret was renewed', () => {
    const first = key('refresh')!;
    const second = key('refresh', 'renewed')!;
    expect(hostWindow().clients.useKey(first)).toBe(false);
    expect(hostWindow().clients.useKey(second)).toBe(true);
    expect(listClients(state())).toHaveLength(1);
  });

  it('gets its key from the host in any window, and loses it when disconnected', async () => {
    const ask = (method: string, params: unknown) => hostWindow().handlers.get(method)!(params, 'other');
    const own = ask('mcpClients.agentKey', { agent: 'opencode', reason: 'connect' }) as string;
    expect(hostWindow().clients.useKey(own)).toBe(true);
    expect(() => ask('mcpClients.agentKey', { agent: 'toString', reason: 'connect' })).toThrow();
    ask('mcpClients.endAgent', 'opencode');
    expect(hostWindow().clients.useKey(own)).toBe(false);
  });
});
