/** Open windows of the shared session and the folders each one has open. */
import * as path from 'path';
import { isInside, realPath, sameRoot } from '../projectRoot';
import type { WindowInfo } from './protocol';

const contains = (folder: string, target: string): boolean => sameRoot(folder, target) || isInside(folder, target);

const copy = (info: WindowInfo): WindowInfo => ({ ...info, folders: [...info.folders] });

export class WindowRegistry {
  private readonly windows = new Map<string, WindowInfo>();
  private readonly listeners: Array<() => void> = [];

  set(info: WindowInfo): void {
    const old = this.windows.get(info.windowId);
    this.windows.set(info.windowId, copy(info));
    if (!old || JSON.stringify(old) !== JSON.stringify(info)) this.emit();
  }

  remove(windowId: string): void {
    if (this.windows.delete(windowId)) this.emit();
  }

  all(): WindowInfo[] {
    return [...this.windows.values()].map(copy);
  }

  /** Folders of all windows, each once. */
  allFolders(): string[] {
    const folders: string[] = [];
    for (const window of this.windows.values()) {
      for (const folder of window.folders) {
        if (!folders.some((known) => sameRoot(known, folder))) folders.push(folder);
      }
    }
    return folders;
  }

  /** Window with the deepest folder that contains `target`; the first one set wins a tie. */
  windowForPath(target: string): WindowInfo | null {
    if (!path.isAbsolute(target)) return null;
    const real = realPath(target);
    let best: { window: WindowInfo; folder: string } | null = null;
    for (const window of this.windows.values()) {
      for (const f of window.folders) {
        const folder = realPath(f);
        if (contains(folder, real) && (!best || isInside(best.folder, folder))) best = { window, folder };
      }
    }
    return best ? copy(best.window) : null;
  }

  /** True for the same root, or when one single window has both open. */
  sameWorkspace(rootA: string, rootB: string): boolean {
    if (!path.isAbsolute(rootA) || !path.isAbsolute(rootB)) return false;
    const a = realPath(rootA);
    const b = realPath(rootB);
    if (sameRoot(a, b)) return true;
    return [...this.windows.values()].some((window) => {
      const folders = window.folders.map(realPath);
      return folders.some((f) => contains(f, a)) && folders.some((f) => contains(f, b));
    });
  }

  /** Returns how to stop listening. */
  onChange(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
