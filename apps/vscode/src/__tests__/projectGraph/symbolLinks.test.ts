/** Which function a call means, and which file an import: across files, by the classes involved. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGraphProject, type GraphProject } from './graphProject';

vi.setConfig({ testTimeout: 30_000 });

let project: GraphProject | undefined;
afterEach(() => {
  project?.close();
  project = undefined;
});

const create = async (files: Record<string, string>): Promise<GraphProject> => (project = await createGraphProject(files));

describe('methods with the same name', () => {
  it('belong to their class in TypeScript', async () => {
    const { callers } = await create({
      'src/a.ts': 'export class Alpha {\n  save() {}\n  flush() { this.save(); }\n}\n',
      'src/b.ts': 'export class Beta {\n  save() {}\n  flush() { this.save(); }\n}\n',
      'src/use.ts': [
        "import { Alpha } from './a.js';",
        "import type { Beta } from './b.js';",
        'interface Deps { beta: Beta }',
        'class Owner {',
        '  private readonly alpha = new Alpha();',
        '  constructor(private readonly deps: Deps) {}',
        '  viaField() { this.alpha.save(); }',
        '  viaInterface() { this.deps.beta.save(); }',
        '}',
        'function viaList(all: Map<string, Alpha>) { for (const one of all.values()) one.save(); }',
        'function create() { return new Alpha(); }',
        'function viaResult() { create().save(); }',
        'function viaUnknown(x: any) { x.save(); }',
      ].join('\n'),
    });
    expect(callers('Alpha.save')).toEqual({
      'src/a.ts': ['Alpha.flush:3'],
      'src/use.ts': ['Owner.viaField:7', 'viaList:10', 'viaResult:12'],
    });
    expect(callers('Beta.save')).toEqual({ 'src/b.ts': ['Beta.flush:3'], 'src/use.ts': ['Owner.viaInterface:8'] });
  });

  it('are found in the base class', async () => {
    const { callers } = await create({
      'base.ts': 'export class Base {\n  open() {}\n}\n',
      'child.ts': "import { Base } from './base';\nexport class Child extends Base {\n  run() { this.open(); }\n}\n",
      'other.ts': 'export class Other {\n  open() {}\n}\n',
    });
    expect(callers('Base.open')).toEqual({ 'child.ts': ['Child.run:3'] });
    expect(callers('Other.open')).toEqual({});
  });

  it('belong to their class in Python, PHP and C#', async () => {
    const { callers } = await create({
      'a.py': 'class Alpha:\n    def save(self):\n        pass\n    def flush(self):\n        self.save()\n',
      'b.py': 'from a import Alpha\n\nclass Beta:\n    def save(self):\n        pass\n    def use(self, one: Alpha):\n        one.save()\n',
      'src/Log.php': '<?php\nnamespace App;\nclass Log {\n  public function put() {}\n  public function all() { $this->put(); }\n}\n',
      'src/Store.php': '<?php\nnamespace App;\nclass Store {\n  private Log $log;\n  public function put() { $this->log->put(); }\n}\n',
      'Repo.cs': 'class Repo {\n  public void Find() {}\n}\nclass Cache {\n  public void Find() {}\n}\nclass Service {\n  private readonly Repo _repo;\n  void Run() { _repo.Find(); }\n}\n',
    });
    expect(callers('Alpha.save')).toEqual({ 'a.py': ['Alpha.flush:5'], 'b.py': ['Beta.use:7'] });
    expect(callers('Beta.save')).toEqual({});
    expect(callers('Log.put')).toEqual({ 'src/Log.php': ['Log.all:5'], 'src/Store.php': ['Store.put:5'] });
    expect(callers('Repo.Find')).toEqual({ 'Repo.cs': ['Service.Run:9'] });
    expect(callers('Cache.Find')).toEqual({});
  });

  it('are not mixed up with a local function or an import of the same name', async () => {
    const { callers } = await create({
      'a.ts': 'export function run() {}\n',
      'b.ts': 'export function run() {}\n',
      'c.ts': "import { run as start } from './a';\nexport function first() { start(); }\n",
      'd.ts': 'function run() {}\nexport function second() { run(); }\n',
    });
    expect(callers('a.ts:run')).toEqual({ 'c.ts': ['first:2'] });
    expect(callers('b.ts:run')).toEqual({});
    expect(callers('d.ts:run')).toEqual({ 'd.ts': ['second:2'] });
  });
});

describe('imports', () => {
  it('lead to the file, also through a package of the repository', async () => {
    const { ask } = await create({
      'packages/core/package.json': '{ "name": "@x/core", "main": "dist/index.js", "types": "dist/index.d.ts" }',
      'packages/core/src/index.ts': "export * from './events.js';\n",
      'packages/core/src/events.ts': 'export function emit() {}\n',
      'app/main.ts': "import { emit } from '@x/core';\nimport * as fs from 'fs';\nexport function main() { emit(); fs.statSync('x'); }\n",
      'utils/logging.py': 'def info():\n    pass\n',
      'lib/tool.py': 'def helper():\n    pass\n',
      'lib/run.py': 'import logging\nfrom .tool import helper\n\ndef go():\n    helper()\n',
    });
    const importers = (file: string): unknown => ask({ op: 'neighbors', nodeId: file, relationTypes: ['imports'], direction: 'in' }).importedBy;
    expect(importers('packages/core/src/index.ts')).toEqual(['app/main.ts']);
    expect(importers('packages/core/src/events.ts')).toEqual(['packages/core/src/index.ts']);
    expect(importers('lib/tool.py')).toEqual(['lib/run.py']);
    expect(importers('utils/logging.py')).toBeUndefined();
    expect(ask({ op: 'callers', nodeId: 'emit' }).callers).toEqual({ 'app/main.ts': ['main:3'] });
  });
});

describe('a rescan', () => {
  it('keeps the calls from files that it did not read again', async () => {
    const { write, rescan, callers } = await create({
      'lib.ts': 'export function work() {}\n',
      'use.ts': "import { work } from './lib';\nexport function user() { work(); }\n",
    });
    write('lib.ts', '// moved down\n\nexport function work() {}\n');
    await rescan('lib.ts');
    expect(callers('work')).toEqual({ 'use.ts': ['user:2'] });

    write('lib.ts', 'export function renamed() {}\n');
    await rescan('lib.ts');
    expect(callers('renamed')).toEqual({});
    write('lib.ts', 'export function work() {}\n');
    await rescan('lib.ts');
    expect(callers('work')).toEqual({ 'use.ts': ['user:2'] });
  });
});
