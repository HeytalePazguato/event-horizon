/** A temporary project with its graph, for tests that ask it questions. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { answerGraphQuestion, type GraphQuestion } from '../../projectGraph/graphAnswers';
import { ProjectGraphDB } from '../../projectGraph/projectGraphDb';
import { GraphQueryEngine } from '../../projectGraph/queryEngine';
import { ProjectGraphScanner } from '../../projectGraph/scanner';
import { TreeSitterExtractor } from '../../projectGraph/treeSitterExtractor';

export type Answer = Record<string, unknown>;

export async function createGraphProject(files: Record<string, string>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'eh-graph-')));
  const write = (file: string, content: string): string => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  for (const [file, content] of Object.entries(files)) write(file, content);
  const db = await ProjectGraphDB.create();
  const store = db.getStore();
  const scanner = new ProjectGraphScanner({ treeSitter: new TreeSitterExtractor() }, { maxFiles: 1000, includeMarkdown: true });
  const target = { root, folders: [root], store };
  await scanner.scanWorkspace(target);
  const engine = new GraphQueryEngine(store);
  const ask = (question: GraphQuestion): Answer => JSON.parse(JSON.stringify(answerGraphQuestion(store, engine, root, question).answer)) as Answer;
  return {
    root, store, engine, write, ask,
    callers: (nodeId: string) => ask({ op: 'callers', nodeId }).callers,
    rescan: (...changed: string[]) => scanner.rescanFiles(target, changed.map((file) => path.join(root, file))),
    close: () => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export type GraphProject = Awaited<ReturnType<typeof createGraphProject>>;

/** A class with a method that two places call, and a command name in a switch. */
export const NOTE_FILES = {
  'src/store.ts': [
    "import { open } from './files.js';",
    '/** Keeps the notes. */',
    'export class NoteStore {',
    '  constructor(private readonly folder: string) {}',
    '  save(text: string) { open(this.folder); this.check(text); console.log(text); }',
    '  private check(text: string) { return text.length; }',
    '}',
  ].join('\n'),
  'src/files.ts': 'export function open(file: string) { return file; }\n',
  'src/handler.ts': [
    "import { NoteStore } from './store.js';",
    'export function handleCommand(name: string, store: NoteStore) {',
    '  switch (name) {',
    "    case 'note_save':",
    "      store.save('a');",
    "      return store.save('b');",
    '  }',
    '}',
  ].join('\n'),
  'src/__tests__/store.test.ts': "import { NoteStore } from '../store';\nexport function saveNotes() { new NoteStore('x').save('y'); }\n",
};
