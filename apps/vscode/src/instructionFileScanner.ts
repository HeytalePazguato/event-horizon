/**
 * Instruction File Scanner — discovers workspace instruction files and seeds them
 * into the SharedKnowledgeStore as tiered, auto-sourced entries.
 *
 * Picked up:
 *   - CLAUDE.md, AGENTS.md (root-level agent instructions)           → tier L1
 *   - .cursorrules                                                    → tier L1
 *   - copilot-instructions.md, .github/copilot-instructions.md       → tier L1
 *   - .claude/rules/**\/*.md (path-scoped rules)                      → tier L2
 *
 * All entries written via `writeIfNotUserAuthored`, so they never overwrite
 * user- or agent-authored knowledge with the same key.
 *
 * Keys are `auto:<path>` while one folder is open, and `auto:<folder name>:<path>`
 * with several, so that projects do not replace each other's entries.
 */

import { createHash } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { isInside, sameRoot } from './projectRoot.js';
import type { SharedKnowledgeStore, KnowledgeTier } from './sharedKnowledge.js';

export type InstructionKind = 'claude' | 'agents' | 'cursorrules' | 'copilot' | 'rule';

export interface ScannedFile {
  /** Absolute filesystem path. */
  absPath: string;
  /** Folder-relative label with forward slashes. Used as the stable entry key suffix. */
  relLabel: string;
  /** File contents (truncated to MAX_CONTENT_CHARS). */
  content: string;
  /** Assigned knowledge tier. */
  tier: KnowledgeTier;
  /** Detected file kind. */
  kind: InstructionKind;
  /** Open folder the file belongs to. */
  folder: string;
  /** Distinguishes the folder in the entry key; absent while only one is open. */
  project?: string;
}

export const INCLUDE_GLOB =
  '{**/CLAUDE.md,**/AGENTS.md,**/.cursorrules,**/copilot-instructions.md,**/.github/copilot-instructions.md,**/.claude/rules/**/*.md}';

export const EXCLUDE_GLOB =
  '{**/node_modules/**,**/dist/**,**/out/**,**/.git/**,**/build/**,**/coverage/**,**/.next/**,**/.venv/**}';

const MAX_CONTENT_CHARS = 4000;
const MAX_FILES_PER_FOLDER = 50;
const UPDATE_DELAY_MS = 500;

/** Stable entry key for a scanned file (prefix guarantees we never collide with user/agent keys). */
export function keyForScannedFile(file: Pick<ScannedFile, 'relLabel' | 'project'>): string {
  return `auto:${labelOf(file.relLabel, file.project)}`;
}

function labelOf(relLabel: string, project?: string): string {
  return project ? `${project}:${relLabel}` : relLabel;
}

const pathHash = (folder: string): string =>
  createHash('sha256').update(process.platform === 'win32' ? folder.toLowerCase() : folder).digest('hex').slice(0, 6);

/** What distinguishes `folder` from the other open ones. Folders with equal names get a part of their path's hash. */
function projectName(folder: string, folders: readonly string[]): string | undefined {
  if (folders.length < 2) return undefined;
  const name = path.basename(folder);
  const shared = folders.some((other) => !sameRoot(other, folder) && path.basename(other).toLowerCase() === name.toLowerCase());
  return shared ? `${name}~${pathHash(folder)}` : name;
}

/** Deletes the entries that this file has under the keys for another number of open folders. */
function deleteOtherKeys(store: SharedKnowledgeStore, file: ScannedFile, written: ReadonlySet<string>): void {
  const name = path.basename(file.folder);
  for (const project of [undefined, name, `${name}~${pathHash(file.folder)}`]) {
    const label = labelOf(file.relLabel, project);
    if (!written.has(`auto:${label}`)) deleteScannedEntry(store, label);
  }
}

/** Classify a file by path. */
function classify(relPath: string): { kind: InstructionKind; tier: KnowledgeTier } {
  const lower = relPath.toLowerCase().replace(/\\/g, '/');
  if (lower.includes('/.claude/rules/')) return { kind: 'rule', tier: 'L2' };
  if (lower.endsWith('.cursorrules')) return { kind: 'cursorrules', tier: 'L1' };
  if (lower.endsWith('agents.md')) return { kind: 'agents', tier: 'L1' };
  if (lower.endsWith('copilot-instructions.md')) return { kind: 'copilot', tier: 'L1' };
  return { kind: 'claude', tier: 'L1' };
}

/** Scan a single file URI into a ScannedFile (or null if empty/unreadable). */
export async function scanFileUri(uri: vscode.Uri, folder: string, project?: string): Promise<ScannedFile | null> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const raw = new TextDecoder('utf-8').decode(bytes);
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const relLabel = relativePath(folder, uri.fsPath);
    const { kind, tier } = classify(relLabel);
    return {
      absPath: uri.fsPath,
      relLabel,
      content: raw.length > MAX_CONTENT_CHARS ? raw.slice(0, MAX_CONTENT_CHARS) + '\n…[truncated]' : raw,
      tier,
      kind,
      folder,
      ...(project !== undefined && { project }),
    };
  } catch {
    return null;
  }
}

function relativePath(folder: string, file: string): string {
  return path.relative(folder, file).replace(/\\/g, '/');
}

/**
 * Scan all instruction files across the given folders. A file in nested folders
 * belongs to the deepest one.
 */
export async function scanInstructionFiles(folders: readonly string[]): Promise<ScannedFile[]> {
  const results: ScannedFile[] = [];
  const seen = new Set<string>();
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const base = vscode.Uri.file(folder);
    const include = new vscode.RelativePattern(base, INCLUDE_GLOB);
    const exclude = new vscode.RelativePattern(base, EXCLUDE_GLOB);
    const uris = await vscode.workspace.findFiles(include, exclude, MAX_FILES_PER_FOLDER);
    const project = projectName(folder, folders);
    for (const uri of uris) {
      if (seen.has(uri.fsPath)) continue;
      seen.add(uri.fsPath);
      const file = await scanFileUri(uri, folder, project);
      if (file) results.push(file);
    }
  }
  return results;
}

/**
 * Write scanned files into the shared knowledge store. Never overwrites user- or agent-authored entries.
 * Returns the list of keys actually written (as opposed to skipped because a user/agent entry exists).
 */
export function writeEntriesToStore(
  store: SharedKnowledgeStore,
  files: readonly ScannedFile[],
): string[] {
  const writtenKeys: string[] = [];
  for (const file of files) {
    const key = keyForScannedFile(file);
    const entry = store.writeIfNotUserAuthored(
      key,
      file.content,
      'workspace',
      'Event Horizon',
      'system',
      undefined,
      undefined,
      file.tier,
    );
    if (entry && entry.source === 'auto' && entry.value === file.content) {
      writtenKeys.push(key);
    }
  }
  return writtenKeys;
}

/**
 * Remove a previously-auto-seeded entry by its key without `auto:`. Honors ownership — delete is
 * performed as the 'system' author so it never touches user or agent entries because their keys
 * won't match the 'auto:' prefix.
 */
export function deleteScannedEntry(store: SharedKnowledgeStore, label: string): boolean {
  return store.delete(`auto:${label}`, 'workspace', 'system');
}

export interface InstructionFolders {
  folders(): readonly string[];
  /** Called when the folders may have changed. Returns how to stop listening. */
  onChange(listener: () => void): () => void;
}

/**
 * Imports the instruction files of all open folders and follows their changes,
 * until the returned function is called. The entries of a folder that is closed
 * stay.
 */
export function importInstructionFiles(store: SharedKnowledgeStore, source: InstructionFolders): () => void {
  const watchers = new Map<string, vscode.FileSystemWatcher>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let folders: readonly string[] = [];
  /** Changes with the folders, so that a scan of earlier ones is dropped. */
  let version = 0;
  let stopped = false;

  const importAll = async (): Promise<void> => {
    const started = version;
    const files = await scanInstructionFiles(folders);
    if (stopped || started !== version) return;
    const written = new Set(files.map(keyForScannedFile));
    for (const file of files) deleteOtherKeys(store, file, written);
    writeEntriesToStore(store, files);
  };

  const update = async (uri: vscode.Uri, deleted: boolean): Promise<void> => {
    const folder = folders.filter((f) => isInside(f, uri.fsPath)).sort((a, b) => b.length - a.length)[0];
    if (!folder) return;
    const project = projectName(folder, folders);
    const file = deleted ? null : await scanFileUri(uri, folder, project);
    if (stopped) return;
    if (file) writeEntriesToStore(store, [file]);
    // Deleted, or empty now.
    else deleteScannedEntry(store, labelOf(relativePath(folder, uri.fsPath), project));
  };

  const schedule = (deleted: boolean) => (uri: vscode.Uri): void => {
    clearTimeout(timers.get(uri.fsPath));
    timers.set(uri.fsPath, setTimeout(() => {
      timers.delete(uri.fsPath);
      void update(uri, deleted);
    }, UPDATE_DELAY_MS));
  };

  const watch = (folder: string): vscode.FileSystemWatcher => {
    // A pattern with a base also covers folders that only another window has open.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), INCLUDE_GLOB));
    watcher.onDidCreate(schedule(false));
    watcher.onDidChange(schedule(false));
    watcher.onDidDelete(schedule(true));
    return watcher;
  };

  const refresh = (): void => {
    const next = source.folders();
    if (next.length === folders.length && next.every((f) => folders.includes(f))) return;
    folders = [...next];
    version++;
    for (const [folder, watcher] of watchers) {
      if (folders.includes(folder)) continue;
      watcher.dispose();
      watchers.delete(folder);
    }
    for (const folder of folders) {
      if (!watchers.has(folder)) watchers.set(folder, watch(folder));
    }
    importAll().catch((err: unknown) => console.warn('[Event Horizon] Could not import the instruction files:', err));
  };

  const unsubscribe = source.onChange(refresh);
  refresh();
  return () => {
    stopped = true;
    unsubscribe();
    for (const timer of timers.values()) clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.dispose();
  };
}
