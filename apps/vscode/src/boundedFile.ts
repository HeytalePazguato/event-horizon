/** Reading files that somebody else may have put there, such as those of a repository. */

import * as fs from 'fs';

const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 20;

/** The file exists but must not be used: a folder, pipe or device, too large, or replaced. */
export class RefusedFileError extends Error {
  override readonly name = 'RefusedFileError';
}

export function requireRegularFile(file: string, stat: fs.Stats, maxBytes: number): void {
  if (!stat.isFile()) throw new RefusedFileError(`Not a regular file: ${file}`);
  if (stat.size > maxBytes) throw new RefusedFileError(`File too large (${stat.size} bytes; max ${maxBytes}): ${file}`);
}

// Opening a pipe would otherwise wait for its other end. Windows has no such flag.
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/** True for what Windows reports while another process has the file open. */
function isLocked(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  return code === 'EPERM' || code === 'EBUSY';
}

const isAbsent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

async function readOnce(file: string, maxBytes: number): Promise<Buffer> {
  // By path first, because opening a device can have effects. Then again on what was opened.
  requireRegularFile(file, await fs.promises.stat(file), maxBytes);
  const handle = await fs.promises.open(file, READ_FLAGS);
  try {
    const stat = await handle.stat();
    requireRegularFile(file, stat, maxBytes);
    const data = Buffer.allocUnsafe(stat.size);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return data.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Null only when there is no such file; any other problem is an error. */
export async function readRegularFile(file: string, maxBytes: number): Promise<Buffer | null> {
  for (let retry = 0; ; retry++) {
    try {
      return await readOnce(file, maxBytes);
    } catch (err) {
      if (isAbsent(err)) return null;
      if (!isLocked(err) || retry >= MAX_RETRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retry + 1)));
    }
  }
}

/** Like readRegularFile, without waiting for a locked file. */
export function readRegularFileSync(file: string, maxBytes: number): Buffer | null {
  try {
    requireRegularFile(file, fs.statSync(file), maxBytes);
    const fd = fs.openSync(file, READ_FLAGS);
    try {
      const stat = fs.fstatSync(fd);
      requireRegularFile(file, stat, maxBytes);
      const data = Buffer.allocUnsafe(stat.size);
      let length = 0;
      while (length < data.length) {
        const bytesRead = fs.readSync(fd, data, length, data.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return data.subarray(0, length);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (isAbsent(err)) return null;
    throw err;
  }
}
