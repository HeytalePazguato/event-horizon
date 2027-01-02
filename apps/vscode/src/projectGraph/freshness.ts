/** Tells whether the files of a project changed since the graph read them. */

import * as fs from 'fs';
import { pathKey } from '../projectRoot.js';
import type { ProjectGraphStore } from './store.js';

/** A project has hundreds of files. Looking at their dates takes some milliseconds, but not at each question. */
const VALID_MS = 10_000;
const AT_ONCE = 64;
const MAX_NAMED = 5;

export class GraphFreshness {
  private readonly checks = new WeakMap<ProjectGraphStore, { at: number; changed: Promise<Set<string>> }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The files that changed or are gone, as `pathKey`. */
  changedFiles(store: ProjectGraphStore): Promise<Set<string>> {
    const known = this.checks.get(store);
    if (known && this.now() - known.at < VALID_MS) return known.changed;
    const changed = this.compare(store);
    this.checks.set(store, { at: this.now(), changed });
    return changed;
  }

  /** The next question looks at the files again. */
  forget(store: ProjectGraphStore): void {
    this.checks.delete(store);
  }

  private async compare(store: ProjectGraphStore): Promise<Set<string>> {
    const files = store.getScanTimes();
    const changed = new Set<string>();
    const next = async (): Promise<void> => {
      for (let item = files.pop(); item; item = files.pop()) {
        const modified = await fs.promises.stat(item.file).then((stat) => stat.mtimeMs, () => Infinity);
        if (modified > item.scannedAt) changed.add(pathKey(item.file));
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    return changed;
  }
}

/** What to tell an agent about it. Undefined if the graph is up to date. `shown` are the files of the answer. */
export function staleNote(store: ProjectGraphStore, changed: Set<string>, shown: Array<{ file: string; label: string }>): string | undefined {
  const notes: string[] = [];
  if (!store.isCurrent) {
    notes.push('The graph is from an older version and misses calls and imports. The user can build it again with /eh:optimize-context.');
  }
  if (changed.size > 0) {
    const here = shown.filter(({ file }) => changed.has(pathKey(file))).map(({ label }) => label);
    const named = here.slice(0, MAX_NAMED).join(', ') + (here.length > MAX_NAMED ? ` and ${here.length - MAX_NAMED} more` : '');
    notes.push(`${changed.size} files changed since the scan${named ? `, of this answer: ${named}` : ', none of this answer'}. eh_rescan_files updates them.`);
  }
  return notes.join(' ') || undefined;
}
