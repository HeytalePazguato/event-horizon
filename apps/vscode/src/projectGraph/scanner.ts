import * as vscode from 'vscode';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import { isInside, pathKey, realPath } from '../projectRoot.js';
import type { GraphNode, GraphEdge, ProjectGraphStore } from './index.js';
import type { TreeSitterExtractor } from './treeSitterExtractor.js';
import { extractMarkdown } from './markdownExtractor.js';
import { findPackages } from './moduleFiles.js';
import { runResolution } from './resolution.js';

type RationaleExtractFn = (
  filePath: string,
  source: string,
  resolveByLabel: (label: string) => GraphNode | null,
  repoRoot: string,
) => { nodes: GraphNode[]; edges: GraphEdge[]; contentHash: string };

const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.php', '.py', '.cs',
]);
const MD_EXTENSIONS = new Set(['.md', '.mdx']);
const isMarkdown = (file: string): boolean => MD_EXTENSIONS.has(path.extname(file).toLowerCase());

/**
 * Filename patterns that mark a file as bundled / minified / auto-generated.
 * Matched against the basename (case-insensitive). These typically explode
 * the graph with thousands of useless nodes for vendor code the user didn't
 * write — `dropzone.min.js` and friends.
 */
const SKIP_FILE_PATTERNS: RegExp[] = [
  /\.min\.(js|mjs|css)$/i,
  /\.bundle\.js$/i,
  /\.bundled\.js$/i,
  /\.umd\.js$/i,
  /-min\.js$/i,
  /\.generated\.cs$/i,
  /\.designer\.cs$/i,
  /\.pyc$/i,
];

/**
 * Default file-size cap (KB). Files larger than this are skipped with a
 * `tooLarge` reason. Tunable via the `eventHorizon.projectGraph.maxFileSizeKb`
 * setting. 256 KB comfortably fits hand-written source while excluding
 * inline-bundled vendor scripts (which are typically multiple MB).
 */
const DEFAULT_MAX_FILE_SIZE_KB = 256;

/** First-line length above which a file is treated as minified output. */
const MINIFIED_FIRST_LINE_THRESHOLD = 1000;

export interface ScanSummary {
  filesProcessed: number;
  filesSkipped: number;
  nodesCreated: number;
  edgesCreated: number;
  durationMs: number;
  /** First error encountered during extraction — surfaces silent failures (e.g. WASM load). */
  firstError?: string;
  /** Files in the workspace that matched the glob; helps spot 'no files found' cases. */
  filesMatched: number;
  /** Per-cause skip counters so we can pinpoint why files weren't processed. */
  skipReasons?: {
    hashMatch: number;
    noExtractor: number;
    notCommitted: number;
    mdDisabled: number;
    error: number;
    /** Filename matched a vendor / minified / generated pattern (`*.min.js`, `*.designer.cs`, etc.). */
    minified: number;
    /** File size exceeded the `projectGraph.maxFileSizeKb` cap. */
    tooLarge: number;
    /** Not in the scanned folders, or in one that a full scan leaves out, such as a worktree. */
    outsideProject: number;
  };
  /** All directories the walker rooted at. */
  rootsScanned?: string[];
  /** What the resolution pass did after the scan. */
  resolution?: { merged: number; unresolved: number; totalRefs: number };
}

/** The project to scan and the graph that gets the result. */
export interface ScanTarget {
  root: string;
  /** The folders to scan, usually only the root. */
  folders: string[];
  store: ProjectGraphStore;
  /** Ends the scan when the graph is closed. */
  signal?: AbortSignal;
}

const noSkips = (): NonNullable<ScanSummary['skipReasons']> => ({
  hashMatch: 0, noExtractor: 0, notCommitted: 0, mdDisabled: 0, error: 0, minified: 0, tooLarge: 0, outsideProject: 0,
});

/** Keeps nothing of a project, so scans of several projects can run side by side. */
export class ProjectGraphScanner {
  private extractors: {
    treeSitter: TreeSitterExtractor;
    markdown?: typeof extractMarkdown;
    comment?: RationaleExtractFn;
  };
  private opts: { maxFiles: number; includeMarkdown: boolean };

  constructor(
    extractors: {
      treeSitter: TreeSitterExtractor;
      markdown?: typeof extractMarkdown;
      comment?: RationaleExtractFn;
    },
    opts: { maxFiles: number; includeMarkdown: boolean },
  ) {
    this.extractors = extractors;
    this.opts = opts;
  }

  async scanWorkspace(
    { root, folders, store, signal }: ScanTarget,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    opts?: { force?: boolean; clearFirst?: boolean },
  ): Promise<ScanSummary> {
    const start = Date.now();
    let filesProcessed = 0;
    let filesSkipped = 0;
    let nodesCreated = 0;
    let edgesCreated = 0;
    let firstError: string | undefined;
    const skipReasons = noSkips();
    const roots = uniqueFolders(folders);

    if (opts?.clearFirst) {
      // Wipe all rows so a polluted graph (e.g. wrong workspace folder) gets reset.
      store.clearAll();
    }

    // Read the size cap from VS Code config. Bounded so a typo can't disable
    // the cap entirely (0/negative → fallback to default).
    const cfgMaxKb = vscode.workspace.getConfiguration('eventHorizon').get<number>('projectGraph.maxFileSizeKb', DEFAULT_MAX_FILE_SIZE_KB);
    const maxFileSizeBytes = (cfgMaxKb && cfgMaxKb > 0 ? cfgMaxKb : DEFAULT_MAX_FILE_SIZE_KB) * 1024;

    // Walk every folder, deduping files in case roots are nested
    // (e.g. one folder contains another) or duplicated.
    const allFiles: string[] = [];
    const seenFiles = new Set<string>();
    for (const r of roots) {
      const files = await walkDir(r);
      for (const fp of files) {
        if (seenFiles.has(fp)) continue;
        seenFiles.add(fp);
        allFiles.push(fp);
      }
    }
    signal?.throwIfAborted();
    const matched = allFiles.filter((p) => {
      const ext = path.extname(p).toLowerCase();
      const base = path.basename(p);
      // Drop files whose basename matches a vendor / minified / generated
      // pattern before the extension check even runs.
      if (SKIP_FILE_PATTERNS.some((re) => re.test(base))) return false;
      return CODE_EXTENSIONS.has(ext) || MD_EXTENSIONS.has(ext);
    });

    const capped = matched.slice(0, this.opts.maxFiles)
      // Documents refer to code by name, so the code has to be there first.
      .sort((a, b) => Number(isMarkdown(a)) - Number(isMarkdown(b)));
    const increment = capped.length > 0 ? 100 / capped.length : 0;

    for (const filePath of capped) {
      signal?.throwIfAborted();
      const ext = path.extname(filePath).toLowerCase();

      if (MD_EXTENSIONS.has(ext) && !this.opts.includeMarkdown) {
        filesSkipped++;
        skipReasons.mdDisabled++;
        progress?.report({ increment });
        continue;
      }

      progress?.report({ message: path.basename(filePath), increment });

      try {
        // Size cap first: stat is cheaper than readFile, and large files
        // (inline-bundled vendor scripts in the multi-MB range) are exactly
        // the ones we don't want hashing or parsing.
        const stat = await fs.promises.stat(filePath);
        if (stat.size > maxFileSizeBytes) {
          filesSkipped++;
          skipReasons.tooLarge++;
          continue;
        }

        const source = await fs.promises.readFile(filePath, 'utf8');

        // Minified-bundle heuristic: if the first non-empty line is wider
        // than MINIFIED_FIRST_LINE_THRESHOLD chars, the file is almost
        // certainly minified output that slipped past the filename and
        // size filters.
        const firstLineEnd = source.search(/\S.*$/m);
        if (firstLineEnd >= 0) {
          const newlineIdx = source.indexOf('\n', firstLineEnd);
          const firstNonEmptyLineLen = (newlineIdx === -1 ? source.length : newlineIdx) - firstLineEnd;
          if (firstNonEmptyLineLen > MINIFIED_FIRST_LINE_THRESHOLD) {
            filesSkipped++;
            skipReasons.minified++;
            continue;
          }
        }

        const contentHash = crypto.createHash('sha256').update(source).digest('hex');

        if (!opts?.force && store.getFileState(filePath)?.contentHash === contentHash) {
          filesSkipped++;
          skipReasons.hashMatch++;
          continue;
        }

        const extracted = await this.runExtractor(store, root, filePath, ext, source);
        if (!extracted) {
          filesSkipped++;
          skipReasons.noExtractor++;
          continue;
        }

        const { nodes, edges, extractorName } = extracted;
        const result = store.replaceFileNodes(filePath, extractorName, nodes, edges, contentHash);
        if (result.committed) {
          filesProcessed++;
          nodesCreated += nodes.length;
          edgesCreated += edges.length;
        } else {
          filesSkipped++;
          skipReasons.notCommitted++;
          if (!firstError && result.reason) firstError = `${path.basename(filePath)}: ${result.reason}`;
        }
      } catch (err) {
        filesSkipped++;
        skipReasons.error++;
        const fullMsg = `${path.basename(filePath)}: ${(err as Error).message ?? String(err)}`;
        if (!firstError) firstError = fullMsg;
        // Log only the first 5 errors so a project-wide breakage doesn't
        // flood the Extension Host channel. The first error is almost
        // always representative — if every TS file blows up, the cause
        // is the same for all of them.
        if (skipReasons.error <= 5) {
          console.error(`[Event Horizon] Scanner extraction error: ${fullMsg}`);
          if (skipReasons.error === 1 && err instanceof Error && err.stack) {
            console.error(err.stack);
          }
        }
      }
    }

    // Needs the whole graph, so it runs once after all files.
    signal?.throwIfAborted();
    let resolution: { merged: number; unresolved: number; totalRefs: number } | undefined;
    try {
      resolution = runResolution(store, await findPackages(root, store.getTrackedFiles()));
      console.log(
        `[Event Horizon] Resolution: merged ${resolution.merged} / ${resolution.totalRefs} placeholders, ${resolution.unresolved} remain unresolved`,
      );
    } catch (err) {
      console.error('[Event Horizon] Resolution pass failed:', err);
    }

    return {
      filesProcessed,
      filesSkipped,
      nodesCreated,
      edgesCreated,
      durationMs: Date.now() - start,
      filesMatched: capped.length,
      firstError,
      skipReasons,
      rootsScanned: roots,
      resolution,
    } as ScanSummary;
  }

  /** Updates single files. Relative paths count from the root. */
  async rescanFiles(
    { root, folders, store, signal }: ScanTarget,
    paths: string[],
    opts?: { sinceMs?: number },
  ): Promise<ScanSummary> {
    const start = Date.now();
    const roots = uniqueFolders(folders);
    const skipReasons = noSkips();
    let filesProcessed = 0;
    let filesSkipped = 0;
    let nodesCreated = 0;
    let edgesCreated = 0;
    let firstError: string | undefined;

    // Windows paths can be spelled in several ways. The graph must not get a
    // second copy of a file, so the spelling that it already has wins.
    const tracked = new Map(store.getTrackedFiles().map((file) => [pathKey(file), file]));
    const wanted = new Map<string, string>();
    const want = (file: string): void => { wanted.set(pathKey(file), tracked.get(pathKey(file)) ?? file); };
    for (const p of paths) {
      const file = locate(path.resolve(root, p), roots);
      if (file) {
        want(file);
      } else {
        filesSkipped++;
        skipReasons.outsideProject++;
      }
    }

    if (opts?.sinceMs !== undefined) {
      for (const file of (await Promise.all(roots.map(walkDir))).flat()) {
        if (wanted.has(pathKey(file))) continue;
        const ext = path.extname(file).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext) && !MD_EXTENSIONS.has(ext)) continue;
        if (SKIP_FILE_PATTERNS.some((re) => re.test(path.basename(file)))) continue;
        try {
          if (fs.statSync(file).mtimeMs > opts.sinceMs) want(file);
        } catch { /* deleted between walkDir and stat */ }
      }
    }

    const filesMatched = wanted.size + skipReasons.outsideProject;
    if (wanted.size === 0) {
      return {
        filesProcessed, filesSkipped, nodesCreated, edgesCreated,
        durationMs: Date.now() - start, filesMatched, skipReasons,
      } as ScanSummary;
    }

    const cfgMaxKb = vscode.workspace.getConfiguration('eventHorizon')
      .get<number>('projectGraph.maxFileSizeKb', DEFAULT_MAX_FILE_SIZE_KB);
    const maxFileSizeBytes = (cfgMaxKb && cfgMaxKb > 0 ? cfgMaxKb : DEFAULT_MAX_FILE_SIZE_KB) * 1024;

    for (const filePath of wanted.values()) {
      signal?.throwIfAborted();
      const ext = path.extname(filePath).toLowerCase();
      const base = path.basename(filePath);

      // Non-existent file → cascading delete.
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        store.deleteFile(filePath);
        filesProcessed++;
        continue;
      }

      // Skip-rule checks.
      if (SKIP_FILE_PATTERNS.some((re) => re.test(base))) {
        filesSkipped++;
        skipReasons.minified++;
        continue;
      }
      if (!CODE_EXTENSIONS.has(ext) && !MD_EXTENSIONS.has(ext)) {
        filesSkipped++;
        skipReasons.noExtractor++;
        continue;
      }
      if (MD_EXTENSIONS.has(ext) && !this.opts.includeMarkdown) {
        filesSkipped++;
        skipReasons.mdDisabled++;
        continue;
      }
      if (stat.size > maxFileSizeBytes) {
        filesSkipped++;
        skipReasons.tooLarge++;
        continue;
      }

      try {
        const source = await fs.promises.readFile(filePath, 'utf8');

        // Minified-content heuristic.
        const firstLineEnd = source.search(/\S.*$/m);
        if (firstLineEnd >= 0) {
          const newlineIdx = source.indexOf('\n', firstLineEnd);
          const lineLen = (newlineIdx === -1 ? source.length : newlineIdx) - firstLineEnd;
          if (lineLen > MINIFIED_FIRST_LINE_THRESHOLD) {
            filesSkipped++;
            skipReasons.minified++;
            continue;
          }
        }

        const contentHash = crypto.createHash('sha256').update(source).digest('hex');
        const extracted = await this.runExtractor(store, root, filePath, ext, source);
        if (!extracted) {
          filesSkipped++;
          skipReasons.noExtractor++;
          continue;
        }

        const { nodes, edges, extractorName } = extracted;
        const result = store.replaceFileNodes(filePath, extractorName, nodes, edges, contentHash);
        if (result.committed) {
          filesProcessed++;
          nodesCreated += nodes.length;
          edgesCreated += edges.length;
        } else {
          filesSkipped++;
          skipReasons.notCommitted++;
          if (!firstError && result.reason) firstError = `${base}: ${result.reason}`;
        }
      } catch (err) {
        filesSkipped++;
        skipReasons.error++;
        const msg = `${base}: ${(err as Error).message ?? String(err)}`;
        if (!firstError) firstError = msg;
        console.error(`[Event Horizon] rescanFiles error: ${msg}`);
      }
    }

    signal?.throwIfAborted();
    let resolution: { merged: number; unresolved: number; totalRefs: number } | undefined;
    try {
      resolution = runResolution(store, await findPackages(root, store.getTrackedFiles()));
    } catch (err) {
      console.error('[Event Horizon] Resolution pass failed:', err);
    }

    return {
      filesProcessed, filesSkipped, nodesCreated, edgesCreated,
      durationMs: Date.now() - start, filesMatched,
      firstError, skipReasons, resolution,
    } as ScanSummary;
  }

  async scanFile({ root, store }: ScanTarget, filePath: string): Promise<{ committed: boolean; reason?: string }> {
    const ext = path.extname(filePath).toLowerCase();

    if (MD_EXTENSIONS.has(ext) && !this.opts.includeMarkdown) {
      return { committed: false, reason: 'markdown-disabled' };
    }

    let source: string;
    try {
      source = await fs.promises.readFile(filePath, 'utf8');
    } catch (err) {
      return { committed: false, reason: `read-error: ${(err as Error).message}` };
    }

    const contentHash = crypto.createHash('sha256').update(source).digest('hex');
    if (store.getFileState(filePath)?.contentHash === contentHash) {
      return { committed: false, reason: 'unchanged' };
    }

    const extracted = await this.runExtractor(store, root, filePath, ext, source);
    if (!extracted) {
      return { committed: false, reason: 'no-extractor' };
    }

    const { nodes, edges, extractorName } = extracted;
    const result = store.replaceFileNodes(filePath, extractorName, nodes, edges, contentHash);
    return { committed: result.committed, reason: result.reason };
  }

  private async runExtractor(
    store: ProjectGraphStore,
    root: string,
    filePath: string,
    ext: string,
    source: string,
  ): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; extractorName: string } | null> {
    const resolveByLabel = (label: string): GraphNode | null =>
      store.getNodesByLabel(label)[0] ?? null;

    if (CODE_EXTENSIONS.has(ext)) {
      const result = await this.extractors.treeSitter.extract(filePath, source);
      if (result.skipped) return null;
      return { nodes: result.nodes, edges: result.edges, extractorName: 'tree-sitter' };
    }

    if (MD_EXTENSIONS.has(ext)) {
      if (this.extractors.markdown) {
        const result = this.extractors.markdown(filePath, source, resolveByLabel, root);
        return { nodes: result.nodes, edges: result.edges, extractorName: 'markdown' };
      }
      if (this.extractors.comment) {
        const result = this.extractors.comment(filePath, source, resolveByLabel, root);
        return { nodes: result.nodes, edges: result.edges, extractorName: 'comment' };
      }
    }

    return null;
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  // JS / TS ecosystem
  'node_modules', 'dist', 'out', 'build', 'webview-dist',
  '.next', '.turbo', '.cache', 'coverage', '.vscode-test',
  // VCS
  '.git',
  // PHP / Composer
  'vendor',
  // Python
  '__pycache__', '.venv', 'venv', '.tox', '.pytest_cache', '.mypy_cache',
  // .NET / NuGet (NB: do NOT skip `packages` — that's the standard
  // pnpm/yarn monorepo source directory. Modern .NET uses central
  // package management and rarely has a `packages/` dir; the
  // false-positive cost on JS monorepos is far higher.)
  'bin', 'obj',
  // Generic build / vendor
  'target',
]);

/** Absolute paths, each once. A nested folder may stay: the walker takes each file once. */
function uniqueFolders(folders: string[]): string[] {
  return [...new Map(folders.map((folder) => [pathKey(folder), path.resolve(folder)])).values()];
}

const isSkippedDir = (name: string): boolean => (name.startsWith('.') && name !== '.github') || SKIP_DIRS.has(name);

/** The path as a full scan of the folders would find it, or null if it would not. */
function locate(file: string, folders: string[]): string | null {
  for (const candidate of [file, realPath(file)]) {
    for (const folder of folders) {
      if (!isInside(folder, candidate)) continue;
      const relative = path.relative(folder, candidate);
      if (!path.dirname(relative).split(path.sep).some((name) => name !== '.' && isSkippedDir(name))) return path.join(folder, relative);
    }
  }
  return null;
}

async function walkDir(root: string): Promise<string[]> {
  const out: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // Also dotfiles, apart from .github with its workflows.
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      if (entry.isDirectory()) {
        if (isSkippedDir(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        out.push(path.join(dir, entry.name));
      }
    }
  }

  await walk(root);
  return out;
}
