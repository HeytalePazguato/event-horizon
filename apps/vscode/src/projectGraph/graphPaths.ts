/** How the graph spells files. Ids have forward slashes, `sourceFile` has those of the system. */

import * as path from 'path';
import { pathKey, realPath } from '../projectRoot.js';
import type { GraphNode } from './index.js';
import type { ProjectGraphStore } from './store.js';

export const forwardSlashes = (file: string): string => file.replace(/\\/g, '/');

export const moduleId = (file: string): string => `module:${forwardSlashes(file)}`;

/**
 * The module node of a file, however its path is written: with either kind of
 * slash, relative to `root`, through a symlink, and on Windows in any case.
 */
export function findModule(store: ProjectGraphStore, file: string, root?: string): GraphNode | null {
  const full = root ? path.resolve(root, file) : file;
  for (const spelling of new Set([file, full, realPath(full)])) {
    // Graphs of versions up to 3.4 have Markdown files with the slashes of the system.
    const found = store.getNodeById(moduleId(spelling)) ?? store.getNodeById(`module:${spelling}`);
    if (found) return found;
  }
  const tracked = store.findTrackedFile(pathKey(full));
  return tracked === null ? null : store.getNodeById(moduleId(tracked)) ?? store.getNodeById(`module:${tracked}`);
}
