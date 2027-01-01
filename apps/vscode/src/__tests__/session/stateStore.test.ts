import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCommonFolder,
  SessionStateStore,
  writeFileAtomic,
  writeFileAtomicSync,
} from '../../session/stateStore';
import type { SessionSnapshot } from '../../session/stateHub';

const hooks = vi.hoisted(() => ({
  beforeRename: undefined as undefined | ((from: string, to: string) => void),
}));

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      hooks.beforeRename?.(from, to);
      real.renameSync(from, to);
    },
  };
});

const snapshot = (seq: number): SessionSnapshot => ({ epoch: 1, seq, slices: { plans: { seq } } });

const locked = (code: string) => Object.assign(new Error(code), { code });

let dir: string;
let host: boolean;
let store: SessionStateStore;

const main = () => path.join(dir, 'session-state.json');
const backup = () => path.join(dir, 'session-state.bak.json');
const saved = (file = main()) => JSON.parse(fs.readFileSync(file, 'utf8')) as SessionSnapshot;
const files = () => fs.readdirSync(dir).sort();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-store-'));
  host = true;
  store = new SessionStateStore(dir, () => host);
});

afterEach(() => {
  hooks.beforeRename = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('creates the common folder and replaces files without leftovers', async () => {
    const folder = path.join(dir, 'a', 'b');
    await ensureCommonFolder(folder);
    await ensureCommonFolder(folder);
    const file = path.join(folder, 'file');

    await writeFileAtomic(file, 'one');
    writeFileAtomicSync(file, new Uint8Array([116, 119, 111]));

    expect(fs.readFileSync(file, 'utf8')).toBe('two');
    expect(fs.readdirSync(folder)).toEqual(['file']);
    if (process.platform !== 'win32') expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  });

  it.each(['EPERM', 'EBUSY'])('retries a rename that fails with %s', async (code) => {
    let failures = 0;
    hooks.beforeRename = () => {
      if (failures++ < 5) throw locked(code);
    };
    await writeFileAtomic(path.join(dir, 'async'), 'x');
    failures = 0;
    writeFileAtomicSync(path.join(dir, 'sync'), 'x');
    expect(files()).toEqual(['async', 'sync']);
  });

  it('gives up after 5 retries, and at once for other errors', async () => {
    let attempts = 0;
    let code = 'EBUSY';
    hooks.beforeRename = () => {
      attempts++;
      throw locked(code);
    };
    await expect(writeFileAtomic(path.join(dir, 'f'), 'x')).rejects.toThrow('EBUSY');
    expect(attempts).toBe(6);

    attempts = 0;
    code = 'ENOSPC';
    expect(() => writeFileAtomicSync(path.join(dir, 'f'), 'x')).toThrow('ENOSPC');
    expect(attempts).toBe(1);
    expect(files()).toEqual([]);
  });
});

describe('SessionStateStore', () => {
  it('returns null when nothing is saved', async () => {
    expect(await store.load()).toBeNull();
  });

  it('round trips and keeps the previous version', async () => {
    store.flushSync(snapshot(1));
    store.flushSync(snapshot(2));

    expect(await store.load()).toEqual(snapshot(2));
    expect(saved(backup())).toEqual(snapshot(1));
    expect(files()).toEqual(['session-state.bak.json', 'session-state.json']);
  });

  it.each(['{"epoch":1,"se', 'null', '[]', '{"epoch":1,"seq":-1,"slices":{}}', '{"epoch":1,"seq":1,"slices":[]}'])(
    'uses the backup when the main file holds %s, and keeps that backup',
    async (damage) => {
      store.flushSync(snapshot(1));
      store.flushSync(snapshot(2));
      fs.writeFileSync(main(), damage);

      expect(await store.load()).toEqual(snapshot(1));

      store.flushSync(snapshot(3));
      expect(saved(backup())).toEqual(snapshot(1));
      expect(saved()).toEqual(snapshot(3));
    },
  );

  it('returns null when both files are damaged', async () => {
    fs.writeFileSync(main(), 'x');
    fs.writeFileSync(backup(), '{}');
    expect(await store.load()).toBeNull();
  });

  it('keeps a loadable state when a window dies between write and rename', async () => {
    store.flushSync(snapshot(1));
    fs.writeFileSync(`${main()}.123-abc.tmp`, '{"epo');
    fs.writeFileSync(`${backup()}.123-abc.tmp`, '');
    fs.writeFileSync(path.join(dir, 'window.key.tmp'), 'not ours');

    expect(await store.load()).toEqual(snapshot(1));
    expect(files()).toEqual(['session-state.json', 'window.key.tmp']);
  });

  it.each(['session-state.bak.json', 'session-state.json'])(
    'leaves a loadable state when the rename to %s fails',
    async (name) => {
      store.flushSync(snapshot(1));
      store.flushSync(snapshot(2));
      hooks.beforeRename = (_from, to) => {
        if (path.basename(to) === name) throw locked('EIO');
      };

      expect(() => store.flushSync(snapshot(3))).toThrow('EIO');

      expect(await store.load()).toEqual(snapshot(2));
      expect(files()).toEqual(['session-state.bak.json', 'session-state.json']);
    },
  );

  it('does not write without the host role', () => {
    host = false;
    store.flushSync(snapshot(1));
    expect(files()).toEqual([]);
  });

  it('does not rename when the host role is lost after writing', () => {
    store.flushSync(snapshot(1));
    let checks = 0;
    const losing = new SessionStateStore(dir, () => ++checks < 3);

    losing.flushSync(snapshot(2));

    expect(saved()).toEqual(snapshot(1));
    expect(files().some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('stops retrying a scheduled save once the host role is lost', async () => {
    let attempts = 0;
    hooks.beforeRename = () => {
      attempts++;
      host = false;
      throw locked('EPERM');
    };
    store.scheduleSave(() => snapshot(1));
    await vi.waitFor(() => {
      expect(attempts).toBe(1);
      expect(files()).toEqual([]);
    });
    expect(attempts).toBe(1);
  });

  it('saves a file that is briefly locked', async () => {
    let failures = 0;
    hooks.beforeRename = () => {
      if (failures++ < 3) throw locked('EBUSY');
    };
    store.scheduleSave(() => snapshot(1));
    await vi.waitFor(() => expect(saved()).toEqual(snapshot(1)));
  });

  it('saves at most once per second, with the latest snapshot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const get = vi.fn((seq: number) => snapshot(seq));

    store.scheduleSave(() => get(1));
    store.scheduleSave(() => get(2));
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(saved()).toEqual(snapshot(2)), { interval: 1 });

    store.scheduleSave(() => get(3));
    await vi.advanceTimersByTimeAsync(900);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(saved()).toEqual(snapshot(3)), { interval: 1 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('cancels a scheduled save on flushSync', () => {
    vi.useFakeTimers();
    const get = vi.fn(() => snapshot(1));
    store.scheduleSave(get);

    store.flushSync(snapshot(2));

    expect(vi.getTimerCount()).toBe(0);
    expect(get).not.toHaveBeenCalled();
    expect(saved()).toEqual(snapshot(2));
  });

  it('does not let a running save overwrite a newer flushSync', async () => {
    store.flushSync(snapshot(1));
    let started = false;
    store.scheduleSave(() => {
      started = true;
      // Runs once the save has read the snapshot and is waiting for the disk.
      queueMicrotask(() => store.flushSync(snapshot(3)));
      return snapshot(2);
    });
    await vi.waitFor(() => expect(started).toBe(true));

    // A later save finishes only after the running one has ended.
    store.scheduleSave(() => snapshot(4));
    await vi.waitFor(() => expect(saved()).toEqual(snapshot(4)), { timeout: 5000 });
    expect(saved(backup())).toEqual(snapshot(3));
    expect(files()).toEqual(['session-state.bak.json', 'session-state.json']);
  });
});
