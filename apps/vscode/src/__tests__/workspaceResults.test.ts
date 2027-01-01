/** Event search, cached reads, traces and file activity: whose results an agent gets, and how long the answers are. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStateManager, type AgentEvent } from '@event-horizon/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentProfiler } from '../agentProfiler.js';
import { AnswerBase, filePart, fileRows } from '../compactAnswer.js';
import { EventSearchEngine } from '../eventSearch.js';
import { FileReadCache } from '../fileReadCache.js';
import { LockManager } from '../lockManager.js';
import { FileActivityTracker, McpServer } from '../mcpServer.js';
import { MessageQueue } from '../messageQueue.js';
import { EventHorizonDB } from '../persistence.js';
import { PlanBoardManager } from '../planBoard.js';
import { RoleManager } from '../roleManager.js';
import { WindowRegistry } from '../session/windowRegistry.js';
import { SharedKnowledgeStore } from '../sharedKnowledge.js';
import { TraceStore } from '../traceStore.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let dir: string;
/** `shop` and `api` are open in one window, `bank` in another. */
let shop: string;
let api: string;
let bank: string;
let db: EventHorizonDB;
let agents: AgentStateManager;
let files: FileActivityTracker;
let traces: TraceStore;
let cache: FileReadCache;
let server: McpServer;
let nextId = 0;

const inSrc = (root: string, name: string): string => path.join(root, 'src', name);

function store(agentId: string, root: string, payload: Json = {}, more: Partial<AgentEvent> = {}): void {
  const id = ++nextId;
  db.insertEvent({
    id: `ev-${id}`, agentId, agentName: `Agent ${agentId}`, agentType: 'claude-code', type: 'tool.call', timestamp: id,
    payload: { toolName: 'Read', cwd: root, ...payload }, ...more,
  }, root);
}

function span(agentId: string, root: string, name = 'Read', filePath = inSrc(root, 'index.ts')): void {
  traces.endSpan(traces.startSpan('tool_call', name, agentId, agentId, { toolName: name, filePath, cwd: root }), { result: 'completed' });
}

const touch = (agentId: string, root: string, name: string, timestamp = ++nextId): void =>
  files.record({ filePath: inSrc(root, name), cwd: root, agentId, agentName: `Agent ${agentId}`, action: 'edit', timestamp });

async function call(tool: string, args: Json = {}): Promise<Json> {
  const res = await server.handleRequest({
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: tool, arguments: { agent_id: 'shop-1', ...args } },
  });
  return JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text) as Json;
}

beforeEach(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-results-')));
  [shop, api, bank] = ['shop', 'api', 'bank'].map((name) => {
    const root = path.join(dir, name);
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'));
    return root;
  });
  const windows = new WindowRegistry();
  windows.set({ windowId: 'w1', editorName: '', extensionVersion: '', folders: [shop, api] });
  windows.set({ windowId: 'w2', editorName: '', extensionVersion: '', folders: [bank] });
  db = await EventHorizonDB.create();
  agents = new AgentStateManager();
  files = new FileActivityTracker();
  traces = new TraceStore();
  cache = new FileReadCache();
  for (const [id, root] of [['shop-1', shop], ['api-1', api], ['bank-1', bank]]) {
    agents.apply({ id: `spawn-${id}`, agentId: id, agentName: `Agent ${id}`, agentType: 'claude-code', type: 'agent.spawn', timestamp: 1, payload: { cwd: root } });
    store(id, root, { filePath: inSrc(root, 'index.ts') });
    span(id, root);
    touch(id, root, 'index.ts');
    cache.record(inSrc(root, 'index.ts'), `content of ${id}`, 1, id, 1);
  }
  server = new McpServer({
    lockManager: new LockManager(), agentStateManager: agents, fileActivityTracker: files, planBoardManager: new PlanBoardManager(),
    messageQueue: new MessageQueue(), roleManager: new RoleManager(), agentProfiler: new AgentProfiler(), sharedKnowledge: new SharedKnowledgeStore(),
    traceStore: traces, fileReadCache: cache, eventSearch: new EventSearchEngine(db),
    folders: () => windows.allFolders(), sameWorkspace: (a, b) => windows.sameWorkspace(a, b),
  });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const agentsIn = (answer: Json): string[] => Object.values(answer.agents as Json ?? {}).map((a: Json) => a.id as string).sort();

const LISTS = [
  ['eh_search_events', { query: 'Read' }],
  ['eh_get_traces', {}],
  ['eh_file_activity', {}],
] as const;

describe.each(LISTS)('%s', (tool, args) => {
  it('returns the results of the own workspace and names the projects that it left out', async () => {
    const answer = await call(tool, args);
    expect(agentsIn(answer)).toEqual(['api-1', 'shop-1']);
    expect(JSON.stringify({ ...answer, note: '' })).not.toContain('bank');
    expect(answer.note).toContain(bank);
    expect(answer.note).toContain('project');
  });

  it('says nothing about others when there are none', async () => {
    const own = tool === 'eh_search_events' ? { query: 'shop-1 Read', agent_id_filter: 'shop-1' } : { ...args, file_path: inSrc(shop, 'index.ts'), filter_agent_id: 'shop-1' };
    const answer = await call(tool, own);
    expect(agentsIn(answer)).toEqual(['shop-1']);
    expect(answer.note).toBeUndefined();
  });

  it('reads another project by its name or folder, and only that one', async () => {
    for (const project of ['bank', bank]) {
      const answer = await call(tool, { ...args, project });
      expect(agentsIn(answer)).toEqual(['bank-1']);
      expect(answer.relativeTo).toBe(bank);
      expect(answer.note).toBeUndefined();
    }
    expect((await call(tool, { ...args, project: 'unknown' })).error).toBeTruthy();
  });

  it('asks a caller whose project is unknown', async () => {
    expect((await call(tool, { ...args, agent_id: 'stranger' })).error).toContain('cwd');
    expect(agentsIn(await call(tool, { ...args, agent_id: 'stranger', cwd: bank }))).toEqual(['bank-1']);
  });

  it('is short: agents are described once, paths are relative, and nothing is empty', async () => {
    for (let i = 0; i < 20; i++) {
      store('shop-1', shop, { filePath: inSrc(shop, `file${i}.ts`), command: '', other: null, list: [], map: {} });
      span('shop-1', shop, 'Edit', inSrc(shop, `file${i}.ts`));
      touch('shop-1', shop, `file${i}.ts`);
    }
    const { aggregate: _shares, ...answer } = await call(tool, { ...args, limit: 20 });
    const text = JSON.stringify(answer);
    expect(text).toContain('"src/file19.ts"');
    // Once as the base of the paths, and once in the note at most.
    expect(text.split(JSON.stringify(shop).slice(1, -1)).length - 1).toBe(1);
    expect(text.split('Agent shop-1').length - 1).toBe(1);
    expect(text).not.toMatch(/null|""|\[\]|\{\}|\n/);
    expect(text.length).toBeLessThan(20 * 160 + 500);
  });
});

describe('eh_search_events', () => {
  it('takes the limit after the filters', async () => {
    store('shop-1', shop, { command: 'needle' });
    for (let i = 0; i < 300; i++) store('bank-1', bank, { command: 'needle' });
    const answer = await call('eh_search_events', { query: 'needle', limit: 1 });
    expect(answer.events).toMatchObject([{ payload: { command: 'needle' } }]);
    expect(answer.nextOffset).toBeUndefined();
  });

  it('gives the rest with nextOffset', async () => {
    for (let i = 0; i < 5; i++) store('shop-1', shop, { command: `needle ${i}` });
    const seen: string[] = [];
    let offset: number | undefined;
    do {
      const answer: Json = await call('eh_search_events', { query: 'needle', limit: 2, offset });
      seen.push(...answer.events.map((e: Json) => e.payload.command));
      offset = answer.nextOffset;
    } while (offset !== undefined);
    expect(seen).toEqual([4, 3, 2, 1, 0].map((i) => `needle ${i}`));
  });

  it('cuts a long text around the match, unless asked for all', async () => {
    const text = `${'a'.repeat(5000)} needle ${'b'.repeat(5000)}`;
    store('shop-1', shop, { output: text });
    const [{ payload }] = (await call('eh_search_events', { query: 'needle' })).events;
    expect(payload.output).toContain(' needle ');
    expect(payload.output).toMatch(/^\[\d+ more characters\]a.*b\[\d+ more characters\]$/);
    expect(payload.output.length).toBeLessThan(400);
    expect((await call('eh_search_events', { query: 'needle', full: true })).events[0].payload.output).toBe(text);
  });

  it('finds an absolute path as it is written', async () => {
    const answer = await call('eh_search_events', { query: inSrc(shop, 'index.ts') });
    expect(answer.events).toMatchObject([{ payload: { filePath: 'src/index.ts' } }]);
  });
});

describe('eh_file_activity', () => {
  it('joins repeated actions and says how many entries are missing', async () => {
    for (let i = 0; i < 4; i++) touch('shop-1', shop, 'hot.ts', 1000 + i);
    for (let i = 0; i < 3; i++) touch('shop-1', shop, `f${i}.ts`, 2000 + i);
    const answer = await call('eh_file_activity', { limit: 4 });
    expect(answer.entries.at(-1)).toMatchObject({ filePath: 'src/hot.ts', times: 4, timestamp: 1003 });
    expect(answer.more).toBe(2);
  });

  it('returns only what is newer than sinceMs', async () => {
    touch('shop-1', shop, 'old.ts', 5000);
    touch('shop-1', shop, 'new.ts', 6000);
    expect((await call('eh_file_activity', { sinceMs: 5500 })).entries.map((e: Json) => e.filePath)).toEqual(['src/new.ts']);
  });

  it('finds a file by its absolute or relative path', async () => {
    for (const file_path of [inSrc(shop, 'index.ts'), 'src/index.ts']) {
      expect((await call('eh_file_activity', { file_path })).entries).toHaveLength(1);
    }
  });

  it('shows what an agent of another workspace does to the own files', async () => {
    files.record({ filePath: inSrc(shop, 'cart.ts'), cwd: bank, agentId: 'bank-1', agentName: 'B', action: 'edit', timestamp: 9000 });
    expect((await call('eh_file_activity', {})).entries[0]).toMatchObject({ filePath: 'src/cart.ts' });
  });
});

describe('eh_get_traces', () => {
  it('counts and sums only the own workspace', async () => {
    for (let i = 0; i < 40; i++) span('bank-1', bank, 'Bash');
    traces.startSpan('task', 'open', 'bank-1', 'bank-1', { cwd: bank });
    traces.startSpan('task', 'open', 'shop-1', 'shop-1', { cwd: shop });
    const answer = await call('eh_get_traces', { limit: 1 });
    expect(answer).toMatchObject({ totalSpans: 2, openSpans: 1 });
    expect(answer.spans).toMatchObject([{ type: 'tool_call', name: 'Read', filePath: '../api/src/index.ts' }]);
  });
});

describe('eh_get_cached_read', () => {
  const read = (file: string, args: Json = {}): Promise<Json> => call('eh_get_cached_read', { path: file, ...args });

  it('returns files of the own workspace', async () => {
    expect(await read(inSrc(shop, 'index.ts'))).toMatchObject({ found: true, content: 'content of shop-1', readers: ['shop-1'] });
    expect(await read('src/index.ts')).toMatchObject({ content: 'content of shop-1' });
    expect(await read(inSrc(api, 'index.ts'))).toMatchObject({ content: 'content of api-1' });
  });

  it('returns a file of another project only to a call that names it', async () => {
    const answer = await read(inSrc(bank, 'index.ts'));
    expect(answer.found).toBe(false);
    expect(answer.note).toContain(bank);
    expect(JSON.stringify(answer)).not.toContain('content of');
    expect(await read('src/index.ts', { project: 'bank' })).toMatchObject({ content: 'content of bank-1' });
  });

  it('returns a long file in parts that give the whole file', async () => {
    const content = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
    cache.record(inSrc(shop, 'long.ts'), content, 1, 'shop-1', 1);
    const parts: string[] = [];
    let offset: number | undefined;
    do {
      const answer: Json = await read('src/long.ts', { offset });
      expect(answer.content.length).toBeLessThanOrEqual(40_000);
      parts.push(answer.content);
      offset = answer.nextOffset;
    } while (offset !== undefined);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('\n')).toBe(content);
  });
});

describe('parts of a file', () => {
  it('have the asked lines', () => {
    expect(filePart('a\nb\nc\nd', 2, 2)).toEqual({ content: 'b\nc', lines: '2-3 of 4', nextOffset: 4 });
    expect(filePart('a\nb', 9)).toEqual({ content: 'b', lines: '2-2 of 2' });
    expect(filePart('a\nb')).toEqual({ content: 'a\nb' });
  });

  it('move on even if one line is too long', () => {
    const long = 'x'.repeat(50_000);
    expect(filePart(`${long}\nb`)).toMatchObject({ content: long, nextOffset: 2 });
  });
});

it('keeps a path that would not become shorter', () => {
  const base = new AnswerBase(path.resolve('/a/b/c/d/e/f'));
  const far = path.resolve('/z/file.ts');
  expect(fileRows([{ filePath: far, agentId: 'a', agentName: '', action: 'read', timestamp: 1 }], base, 1).rows).toMatchObject([{ filePath: far }]);
  expect(base.header().relativeTo).toBeUndefined();
});
