/**
 * The window key lets two windows prove to each other that they run as the same
 * user, without ever sending it. Windows that start together agree on one key.
 */
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';

const KEY_FILE = 'window.key';
const KEY_BYTES = 32;
const READ_DEADLINE_MS = 5000;

const errorCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

async function createExclusive(file: string, data: Buffer): Promise<void> {
  const handle = await fsp.open(file, 'wx', 0o600);
  try {
    await handle.chmod(0o600).catch(() => { /* not supported here */ });
    await handle.writeFile(data);
    // Without this a power loss can leave a published but empty key.
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The complete key, or null when there is no key file. */
async function readKey(file: string): Promise<Buffer | null> {
  const deadline = Date.now() + READ_DEADLINE_MS;
  for (;;) {
    let key: Buffer;
    try {
      key = await fsp.readFile(file);
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return null;
      throw e;
    }
    if (key.length === KEY_BYTES) return key;
    // Without hard links the creator may still be writing.
    if (Date.now() > deadline) {
      throw new Error(`Damaged window key: ${file}. Delete the file and reload all windows.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function publishKey(dir: string, file: string): Promise<void> {
  const key = crypto.randomBytes(KEY_BYTES);
  const temp = path.join(dir, `${KEY_FILE}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await createExclusive(temp, key);
    try {
      // A hard link appears complete and fails when the key exists.
      await fsp.link(temp, file);
    } catch (e) {
      if (errorCode(e) === 'EEXIST') return;
      await createExclusive(file, key).catch((err) => {
        if (errorCode(err) !== 'EEXIST') throw err;
      });
    }
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => { /* a leftover temp file is harmless */ });
  }
}

export async function loadOrCreateWindowKey(dir: string): Promise<Buffer> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, KEY_FILE);
  const existing = await readKey(file);
  if (existing) return existing;
  await publishKey(dir, file);
  const key = await readKey(file);
  if (!key) throw new Error(`Could not create the window key: ${file}`);
  return key;
}

/** A fresh nonce for one handshake. */
export function createNonce(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** Proof that the sender, in `role`, knows the key. `ownNonce` is the sender's. */
export function createProof(key: Buffer, role: 'host' | 'replica', ownNonce: string, peerNonce: string): string {
  // JSON keeps the field borders, so no two inputs give the same text.
  const text = JSON.stringify(['event-horizon-window-link', role, ownNonce, peerNonce]);
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

/** `role`, `ownNonce` and `peerNonce` are those the other side passed to `createProof`. */
export function verifyProof(
  key: Buffer,
  proof: string,
  role: 'host' | 'replica',
  ownNonce: string,
  peerNonce: string,
): boolean {
  const expected = Buffer.from(createProof(key, role, ownNonce, peerNonce));
  const actual = Buffer.from(String(proof));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
