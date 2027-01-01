/**
 * Messages of the window link between the host window and the replica windows.
 *
 * Handshake: replica `hello` → host `challenge` → replica `proof` → host
 * `welcome`, then `snapshot` and `change`. The host answers `reject` instead
 * when the versions differ or a proof is wrong.
 */
import type { SessionSnapshot, StateChange } from './stateHub';

export const PROTOCOL_VERSION = 1;

export interface WindowInfo {
  windowId: string;
  editorName: string;
  extensionVersion: string;
  folders: string[];
}

export type RejectReason = 'incompatible-version' | 'bad-proof' | 'timeout' | 'bad-message';

/** A message between the tab and the extension; its fields depend on `type`. */
export interface WebviewPayload {
  type: string;
  [key: string]: unknown;
}

export type LinkMessage =
  | { type: 'hello'; protocolVersion: number; window: WindowInfo; lastEpoch: number; lastSeq: number; nonce: string }
  | { type: 'challenge'; nonce: string; proof: string }
  | { type: 'proof'; proof: string }
  | { type: 'welcome'; window: WindowInfo }
  // `protocolVersion` and `editorName` are the sender's, to name the editor that needs the update.
  | { type: 'reject'; reason: RejectReason; protocolVersion: number; editorName?: string }
  | { type: 'snapshot'; snapshot: SessionSnapshot }
  /** With `more`, the next change belongs to the same moment, and both are applied together. */
  | { type: 'change'; change: StateChange; more?: boolean }
  | { type: 'ack'; epoch: number; seq: number; needSnapshot?: boolean }
  | { type: 'event'; name: string; data?: unknown }
  /** Host to tab. */
  | { type: 'webview'; message: WebviewPayload }
  /** Tab to host. */
  | { type: 'action'; message: WebviewPayload }
  // A replica sends its own window; the host sends all windows.
  | { type: 'windowInfo'; windows: WindowInfo[] }
  | { type: 'request'; id: string; method: string; params?: unknown }
  | { type: 'response'; id: string; result?: unknown; error?: string };

type Fields = Record<string, unknown>;

const REJECT_REASONS: readonly string[] = ['incompatible-version', 'bad-proof', 'timeout', 'bad-message'];
// Nonces and proofs are 32 bytes in hex.
const HEX_32 = /^[0-9a-f]{64}$/;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
// Names are used as lookup keys by the receiver, so inherited member names are refused.
const isName = (v: unknown): v is string => isText(v) && v !== '__proto__' && v !== 'constructor' && v !== 'prototype';
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX_32.test(v);

function windowInfo(v: unknown): WindowInfo | null {
  if (!isObject(v)) return null;
  const { windowId, editorName, extensionVersion, folders } = v;
  if (!isName(windowId) || !isText(editorName) || !isText(extensionVersion)) return null;
  if (!Array.isArray(folders) || !folders.every(isText)) return null;
  return { windowId, editorName, extensionVersion, folders };
}

function webviewPayload(v: unknown): WebviewPayload | null {
  return isObject(v) && isName(v.type) ? (v as WebviewPayload) : null;
}

/** Only the known fields are copied, so extra ones never reach the receiver. */
function toMessage(m: Fields): LinkMessage | null {
  switch (m.type) {
    case 'hello': {
      const window = windowInfo(m.window);
      const { protocolVersion, lastEpoch, lastSeq, nonce } = m;
      if (!window || !isCount(protocolVersion) || !isCount(lastEpoch) || !isCount(lastSeq) || !isHex(nonce)) return null;
      return { type: 'hello', protocolVersion, window, lastEpoch, lastSeq, nonce };
    }
    case 'challenge':
      return isHex(m.nonce) && isHex(m.proof) ? { type: 'challenge', nonce: m.nonce, proof: m.proof } : null;
    case 'proof':
      return isHex(m.proof) ? { type: 'proof', proof: m.proof } : null;
    case 'welcome': {
      const window = windowInfo(m.window);
      return window ? { type: 'welcome', window } : null;
    }
    case 'reject': {
      const { reason, protocolVersion, editorName } = m;
      if (typeof reason !== 'string' || !REJECT_REASONS.includes(reason) || !isCount(protocolVersion)) return null;
      if (editorName !== undefined && !isText(editorName)) return null;
      return { type: 'reject', reason: reason as RejectReason, protocolVersion, ...(editorName !== undefined && { editorName }) };
    }
    case 'snapshot': {
      const s = m.snapshot;
      if (!isObject(s) || !isCount(s.epoch) || !isCount(s.seq) || !isObject(s.slices)) return null;
      return { type: 'snapshot', snapshot: { epoch: s.epoch, seq: s.seq, slices: s.slices } };
    }
    case 'change': {
      const c = m.change;
      if (!isObject(c) || !isCount(c.epoch) || !isCount(c.seq) || !isName(c.sliceId)) return null;
      if ((c.kind !== 'replace' && c.kind !== 'patch') || c.data === undefined) return null;
      if (m.more !== undefined && typeof m.more !== 'boolean') return null;
      const change: StateChange = { epoch: c.epoch, seq: c.seq, sliceId: c.sliceId, kind: c.kind, data: c.data };
      return { type: 'change', change, ...(m.more !== undefined && { more: m.more }) };
    }
    case 'ack': {
      const { epoch, seq, needSnapshot } = m;
      if (!isCount(epoch) || !isCount(seq)) return null;
      if (needSnapshot !== undefined && typeof needSnapshot !== 'boolean') return null;
      return { type: 'ack', epoch, seq, ...(needSnapshot !== undefined && { needSnapshot }) };
    }
    case 'event':
      return isName(m.name) ? { type: 'event', name: m.name, ...(m.data !== undefined && { data: m.data }) } : null;
    case 'webview':
    case 'action': {
      const message = webviewPayload(m.message);
      return message ? { type: m.type, message } : null;
    }
    case 'windowInfo': {
      if (!Array.isArray(m.windows)) return null;
      const windows = m.windows.map(windowInfo);
      return windows.every((w): w is WindowInfo => w !== null) ? { type: 'windowInfo', windows } : null;
    }
    case 'request':
      if (!isName(m.id) || !isName(m.method)) return null;
      return { type: 'request', id: m.id, method: m.method, ...(m.params !== undefined && { params: m.params }) };
    case 'response': {
      const { id, result, error } = m;
      if (!isName(id)) return null;
      if (error === undefined) return { type: 'response', id, ...(result !== undefined && { result }) };
      return typeof error === 'string' && result === undefined ? { type: 'response', id, error } : null;
    }
    default:
      return null;
  }
}

/** The message in `raw`, or null when it is not a complete, well typed one. Never throws. */
export function parseLinkMessage(raw: string): LinkMessage | null {
  try {
    let finite = true;
    const parsed: unknown = JSON.parse(raw, (key, value: unknown) => {
      // `1e400` parses to Infinity, which no sender can produce with JSON.stringify.
      if (typeof value === 'number' && !Number.isFinite(value)) finite = false;
      // Dropped, not refused: one odd key in agent data must not block a whole snapshot.
      return key === '__proto__' ? undefined : value;
    });
    return finite && isObject(parsed) ? toMessage(parsed) : null;
  } catch {
    return null;
  }
}
