/**
 * Short answers for agents, which pay for every token they read: each agent is
 * described once, paths count from one folder, and long texts are cut around
 * what was searched.
 */
import * as path from 'path';
import type { AgentEvent } from '@event-horizon/core';
import type { FileActivityEntry } from './mcpServer.js';
import type { TraceSpan } from './traceStore.js';

/** Longer texts of an event are cut unless the agent asks for all of them. */
const MAX_TEXT = 300;
/** Without a limit in the call, a cached file is cut at the end of a line after about 10,000 tokens. */
const MAX_FILE_CHARS = 40_000;
const MAX_STEPS_UP = 3;
const PATH_FIELD = /(path|file|cwd|dir|folder|root|worktree)$/i;

const isFullPath = (text: string): boolean =>
  (process.platform === 'win32' ? /^([a-z]:[\\/]|\\\\)/i.test(text) : text.startsWith('/')) && !text.includes('\n');

/** What the rows of one answer share. */
export class AnswerBase {
  private readonly agents = new Map<string, { label: string; info: Record<string, unknown> }>();
  private usesFolder = false;

  /** `folder` is the one that relative paths count from, if it is known. */
  constructor(private readonly folder: string | null) {}

  /** Relative to the folder if that is shorter, with `/` on all systems. */
  path(file: string): string {
    if (!this.folder || !isFullPath(file)) return file;
    const relative = path.relative(this.folder, file) || '.';
    if (path.isAbsolute(relative) || relative.length >= file.length) return file;
    if (relative.split(path.sep).filter((part) => part === '..').length > MAX_STEPS_UP) return file;
    this.usesFolder = true;
    return path.sep === '/' ? relative : relative.split(path.sep).join('/');
  }

  /** A short label for the agent, whose details are stated once. */
  agent(id: string, info: Record<string, unknown> = {}): string {
    let known = this.agents.get(id);
    if (!known) {
      known = { label: `a${this.agents.size + 1}`, info: {} };
      this.agents.set(id, known);
    }
    for (const [key, value] of Object.entries(info)) if (value && !known.info[key]) known.info[key] = value;
    return known.label;
  }

  /** What was stated for the agent under `key`. */
  stated(id: string, key: string): unknown {
    return this.agents.get(id)?.info[key];
  }

  /** Call it last, when all rows are made. */
  header(): Record<string, unknown> {
    return {
      ...(this.usesFolder && { relativeTo: this.folder }),
      ...(this.agents.size > 0 && {
        agents: Object.fromEntries([...this.agents].map(([id, { label, info }]) => [label, { id, ...info }])),
      }),
    };
  }
}

/** The part of a long text that contains one of the words, or its start. */
function excerpt(text: string, words: string[]): string {
  if (text.length <= MAX_TEXT) return text;
  const lower = text.toLowerCase();
  const found = words.map((word) => lower.indexOf(word.toLowerCase())).filter((at) => at >= 0);
  const start = Math.max(0, Math.min(found.length > 0 ? Math.min(...found) - MAX_TEXT / 3 : 0, text.length - MAX_TEXT));
  const end = start + MAX_TEXT;
  const cut = (chars: number): string => `[${chars} more characters]`;
  return `${start > 0 ? cut(start) : ''}${text.slice(start, end)}${end < text.length ? cut(text.length - end) : ''}`;
}

/** Shortens a value of an event. Undefined if it is empty. */
function shorten(value: unknown, key: string, base: AnswerBase, words: string[] | null): unknown {
  if (value === null || value === '') return undefined;
  if (typeof value === 'string') {
    const text = PATH_FIELD.test(key) ? base.path(value) : value;
    return words ? excerpt(text, words) : text;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => shorten(item, key, base, words)).filter((item) => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  const entries = Object.entries(value)
    .map(([name, item]) => [name, shorten(item, name, base, words)] as const)
    .filter(([, item]) => item !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** `query` decides where long texts are cut. With `full` they are not. */
export function eventRows(events: AgentEvent[], base: AnswerBase, { query, full }: { query: string; full: boolean }): unknown[] {
  const words = full ? null : query.split(/\s+/).filter(Boolean);
  return events.map(({ agentId, agentName, agentType, type, timestamp, payload, workspace }) => {
    const { cwd = workspace, transcriptPath, ...rest } = payload as Record<string, unknown>;
    const agent = base.agent(agentId, { name: agentName, type: agentType, transcriptPath });
    // Every report of an agent names these two again.
    const folder = typeof cwd === 'string' ? base.path(cwd) : undefined;
    const details = {
      ...rest,
      ...(transcriptPath !== base.stated(agentId, 'transcriptPath') && { transcriptPath }),
    };
    const shown = shorten(details, '', base, words);
    return { type, agent, timestamp, ...(folder && folder !== '.' && { cwd: folder }), ...(shown !== undefined && { payload: shown }) };
  });
}

/** One row for each file, agent and action, newest first. `entries` must have that order, too. */
export function fileRows(entries: FileActivityEntry[], base: AnswerBase, limit: number): { rows: unknown[]; total: number } {
  const groups = new Map<string, { entry: FileActivityEntry; times: number }>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.filePath, entry.agentId, entry.action]);
    const group = groups.get(key);
    if (group) group.times++;
    else groups.set(key, { entry, times: 1 });
  }
  const rows = [...groups.values()].slice(0, limit).map(({ entry, times }) => ({
    filePath: base.path(entry.filePath),
    action: entry.action,
    agent: base.agent(entry.agentId, { name: entry.agentName }),
    timestamp: entry.timestamp,
    ...(times > 1 && { times }),
  }));
  return { rows, total: groups.size };
}

export function spanRows(spans: TraceSpan[], base: AnswerBase): unknown[] {
  const parents = new Set(spans.map((span) => span.parentSpanId));
  return spans.map(({ id, spanType, name, agentId, parentSpanId, startMs, durationMs, metadata }) => {
    // Every finished tool call has the result "completed", and the folder only tells the project.
    const { toolName, result, cwd: _cwd, ...rest } = metadata;
    const details = shorten({
      ...rest, ...(toolName !== name && { toolName }), ...(result !== 'completed' && { result }),
    }, '', base, []) as Record<string, unknown> | undefined;
    return {
      type: spanType, name, agent: base.agent(agentId), startMs, durationMs,
      ...(parents.has(id) && { id }),
      ...(parentSpanId && { parentSpanId }),
      ...details,
    };
  });
}

/** Lines of a file from `offset`, which counts from 1. */
export function filePart(content: string, offset = 1, limit?: number): { content: string; lines?: string; nextOffset?: number } {
  const lines = content.split('\n');
  const first = Math.min(Math.max(Math.floor(offset), 1), lines.length);
  let end = limit === undefined ? lines.length : Math.min(first - 1 + Math.max(Math.floor(limit), 1), lines.length);
  if (limit === undefined) {
    let chars = 0;
    for (let i = first - 1; i < end; i++) {
      chars += lines[i].length + 1;
      // At least one line, however long it is.
      if (chars > MAX_FILE_CHARS && i >= first) end = i;
    }
  }
  if (first === 1 && end === lines.length) return { content };
  return {
    content: lines.slice(first - 1, end).join('\n'),
    lines: `${first}-${end} of ${lines.length}`,
    ...(end < lines.length && { nextOffset: end + 1 }),
  };
}
