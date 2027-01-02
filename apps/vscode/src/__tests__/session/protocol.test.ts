import { describe, it, expect } from 'vitest';
import { PROTOCOL_VERSION, parseLinkMessage, type LinkMessage } from '../../session/protocol';

const hex = 'ab'.repeat(32);
const win = { windowId: 'w1', editorName: 'Cursor', extensionVersion: '3.5.0', folders: ['/a'] };

const valid: LinkMessage[] = [
  { type: 'hello', protocolVersion: PROTOCOL_VERSION, window: win, lastEpoch: 0, lastSeq: 0, nonce: hex },
  { type: 'challenge', nonce: hex, proof: hex },
  { type: 'proof', proof: hex },
  { type: 'welcome', window: win },
  { type: 'reject', reason: 'incompatible-version', protocolVersion: 2, editorName: 'Code' },
  { type: 'snapshot', snapshot: { epoch: 1, seq: 4, slices: { agents: [] } } },
  { type: 'change', change: { epoch: 1, seq: 5, sliceId: 'agents', kind: 'patch', data: null } },
  { type: 'change', change: { epoch: 1, seq: 5, sliceId: 'agents', kind: 'patch', data: null }, more: true },
  { type: 'ack', epoch: 1, seq: 5, needSnapshot: true },
  { type: 'event', name: 'terminal-closed', data: { agentId: 'a' } },
  { type: 'webview', message: { type: 'state', agents: [] } },
  { type: 'action', message: { type: 'ready' } },
  { type: 'windowInfo', windows: [win] },
  { type: 'request', id: '1', method: 'spawn', params: { cwd: '/a' } },
  { type: 'response', id: '1', result: { ok: true } },
  { type: 'response', id: '2', error: 'no window' },
  { type: 'response', id: '3' },
];

const parse = (value: unknown) => parseLinkMessage(JSON.stringify(value));
// Fields that may be left out without making the message invalid.
const optional = new Set(['reject.editorName', 'ack.needSnapshot', 'change.more', 'event.data', 'request.params', 'response.result', 'response.error']);

describe('parseLinkMessage', () => {
  it('returns every valid message unchanged', () => {
    for (const message of valid) expect(parse(message)).toEqual(message);
  });

  it('returns null when a required field is missing or wrongly typed', () => {
    for (const message of valid) {
      for (const key of Object.keys(message)) {
        const name = `${message.type}.${key}`;
        if (key !== 'type' && !optional.has(name)) {
          const rest: Record<string, unknown> = { ...message };
          delete rest[key];
          expect(parse(rest), `without ${name}`).toBeNull();
        }
        // `data`, `params` and `result` may be any JSON value.
        if (['event.data', 'request.params', 'response.result'].includes(name)) continue;
        expect(parse({ ...message, [key]: key === 'needSnapshot' || key === 'more' ? 'yes' : true }), `wrong ${name}`).toBeNull();
      }
    }
  });

  it('checks nested fields', () => {
    const bad: unknown[] = [
      { type: 'welcome', window: { ...win, folders: [1] } },
      { type: 'windowInfo', windows: [win, {}] },
      { type: 'snapshot', snapshot: { epoch: 1, seq: -1, slices: {} } },
      { type: 'snapshot', snapshot: { epoch: 1, seq: 1, slices: [] } },
      { type: 'change', change: { epoch: 1, seq: 1.5, sliceId: 'a', kind: 'patch', data: 1 } },
      { type: 'change', change: { epoch: 1, seq: 1, sliceId: 'a', kind: 'merge', data: 1 } },
      { type: 'change', change: { epoch: 1, seq: 1, sliceId: 'a', kind: 'patch' } },
      { type: 'change', change: { epoch: 1, seq: 1, sliceId: 'constructor', kind: 'patch', data: 1 } },
      { type: 'action', message: {} },
      { type: 'request', id: '1', method: '__proto__' },
      { type: 'response', id: '1', result: 1, error: 'both' },
      { type: 'proof', proof: 'ab' },
    ];
    for (const value of bad) expect(parse(value), JSON.stringify(value)).toBeNull();
  });

  it('returns null for unknown types and other text', () => {
    for (const raw of ['', 'null', '[]', '1', '"hello"', '{', '{"type":"shutdown"}', '{"type":"toString"}']) {
      expect(parseLinkMessage(raw), raw).toBeNull();
    }
    expect(parseLinkMessage('['.repeat(200_000) + ']'.repeat(200_000))).toBeNull();
  });

  it('drops unknown fields', () => {
    expect(parse({ type: 'proof', proof: hex, extra: 1 })).toEqual({ type: 'proof', proof: hex });
  });

  it('drops __proto__ keys at every depth', () => {
    const message = parseLinkMessage('{"type":"request","id":"1","method":"m","__proto__":{"a":1},"params":{"x":[{"__proto__":{"polluted":true}}]}}');
    expect(message?.type).toBe('request');
    const params = (message as { params: { x: object[] } }).params;
    expect(Object.keys(params.x[0])).toEqual([]);
    expect(Object.getPrototypeOf(params.x[0])).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    // The type of a message cannot come from a prototype.
    expect(parseLinkMessage(`{"__proto__":{"type":"proof","proof":"${hex}"}}`)).toBeNull();
  });

  it('refuses numbers that are not finite', () => {
    expect(parseLinkMessage('{"type":"ack","epoch":1e400,"seq":1}')).toBeNull();
    expect(parseLinkMessage('{"type":"event","name":"n","data":[{"v":-1e400}]}')).toBeNull();
  });
});
