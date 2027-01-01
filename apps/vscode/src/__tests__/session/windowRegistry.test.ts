import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WindowRegistry } from '../../session/windowRegistry';

const drive = process.platform === 'win32' ? 'C:\\' : '/';
const p = (...parts: string[]) => path.join(drive, ...parts);
const synapsys = p('Projects', '00_Synapsys');
const reflexos = path.join(synapsys, 'meta-reflexos');
const rpi = path.join(synapsys, 'meta-reflexos-rpi');

const info = (windowId: string, ...folders: string[]) => ({
  windowId, editorName: 'Code', extensionVersion: '3.5.0', folders,
});
const registry = (...windows: ReturnType<typeof info>[]) => {
  const r = new WindowRegistry();
  for (const w of windows) r.set(w);
  return r;
};

describe('WindowRegistry', () => {
  it('joins projects under an open parent folder', () => {
    expect(registry(info('a', synapsys)).sameWorkspace(reflexos, rpi)).toBe(true);
  });

  it('joins the folders of a multi-folder window', () => {
    expect(registry(info('a', reflexos, rpi)).sameWorkspace(reflexos, rpi)).toBe(true);
  });

  it('separates sibling projects in separate windows', () => {
    const r = registry(info('a', reflexos), info('b', rpi));
    expect(r.sameWorkspace(reflexos, rpi)).toBe(false);
    expect(r.sameWorkspace(reflexos, reflexos + path.sep)).toBe(true);
  });

  it('compares whole path segments', () => {
    const r = registry(info('a', p('proj')));
    expect(r.windowForPath(p('proj2'))).toBeNull();
    expect(r.windowForPath(p('proj', 'src'))?.windowId).toBe('a');
    expect(r.windowForPath(p('proj'))?.windowId).toBe('a');
    expect(r.sameWorkspace(p('proj'), p('proj2'))).toBe(false);
    expect(r.windowForPath('proj')).toBeNull();
  });

  it('picks the window with the deepest folder', () => {
    const r = registry(info('parent', synapsys), info('child', reflexos));
    expect(r.windowForPath(path.join(reflexos, 'src'))?.windowId).toBe('child');
    expect(r.windowForPath(rpi)?.windowId).toBe('parent');
  });

  it('matches a folder opened through a link', () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'window-registry-')));
    try {
      const real = path.join(root, 'real');
      const link = path.join(root, 'link');
      fs.mkdirSync(real);
      fs.symlinkSync(real, link, 'junction');
      const r = registry(info('a', link));
      expect(r.windowForPath(path.join(real, 'not-yet-there'))?.windowId).toBe('a');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists windows and each folder once, as copies', () => {
    const r = registry(info('a', reflexos), info('b', reflexos, rpi));
    expect(r.allFolders()).toEqual([reflexos, rpi]);
    r.all()[0].folders.push(p('other'));
    expect(r.all()).toEqual([info('a', reflexos), info('b', reflexos, rpi)]);
  });

  it('reports only real changes', () => {
    const r = new WindowRegistry();
    const listener = vi.fn();
    r.onChange(listener);
    r.set(info('a', reflexos));
    r.set(info('a', reflexos));
    r.remove('missing');
    expect(listener).toHaveBeenCalledTimes(1);
    r.set(info('a', rpi));
    r.remove('a');
    expect(listener).toHaveBeenCalledTimes(3);
    expect(r.all()).toEqual([]);
  });

  it('counts the folders of a window that has left until it can no longer return', () => {
    vi.useFakeTimers();
    try {
      const r = new WindowRegistry(1000);
      r.set(info('a', p('host')));
      r.set(info('b', reflexos, rpi));
      r.remove('b');
      const listener = vi.fn();
      r.onChange(listener);
      expect(r.all()).toEqual([info('a', p('host'))]);
      expect(r.windowForPath(rpi)).toBeNull();
      expect(r.allFolders()).toEqual([p('host'), reflexos, rpi]);
      expect(r.sameWorkspace(reflexos, rpi)).toBe(true);

      vi.advanceTimersByTime(1000);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(r.allFolders()).toEqual([p('host')]);
      expect(r.sameWorkspace(reflexos, rpi)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the new folders of a window that returns', () => {
    const r = new WindowRegistry(60_000);
    r.set(info('b', reflexos, rpi));
    r.remove('b');
    r.set(info('b', rpi));
    expect(r.allFolders()).toEqual([rpi]);
    expect(r.sameWorkspace(reflexos, rpi)).toBe(false);
    r.remove('b');
    r.close();
    expect(r.allFolders()).toEqual([]);
  });
});
