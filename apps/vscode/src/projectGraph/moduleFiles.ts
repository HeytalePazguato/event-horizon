/** Finds the file of a project that an import names. */

import * as path from 'path';
import { readRegularFile } from '../boundedFile.js';
import { forwardSlashes } from './graphPaths.js';

/** The main source file of each package in the project, by the name that imports use. */
export type PackageEntries = ReadonlyMap<string, string>;

const SCRIPT_ENDINGS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
const WRITTEN_ENDING = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const MAX_PACKAGE_JSON_BYTES = 1_048_576;

export class ModuleFiles {
  /** Files as the graph spells them, by their path with forward slashes. */
  private readonly files = new Map<string, string>();
  private readonly byName = new Map<string, string[]>();
  private readonly found = new Map<string, string | null>();

  constructor(files: string[], private readonly packages: PackageEntries) {
    for (const file of files) {
      const key = forwardSlashes(file);
      this.files.set(key, file);
      const name = path.posix.basename(key);
      const list = this.byName.get(name);
      if (list) list.push(key);
      else this.byName.set(name, [key]);
    }
  }

  /** Null for a library, and for a file that the graph does not have. */
  find(module: string, from: string): string | null {
    const folder = path.posix.dirname(forwardSlashes(from));
    const key = `${folder}\n${module}\n${path.extname(from)}`;
    let file = this.found.get(key);
    if (file === undefined) {
      const ending = path.extname(from).toLowerCase();
      if (ending === '.py') file = this.python(module, folder);
      else if (ending === '.php') file = this.endingWith(`${module.replace(/^\\/, '').replace(/\\/g, '/')}.php`, folder);
      else if (ending === '.cs') file = null;
      else file = this.script(module, folder);
      this.found.set(key, file);
    }
    return file;
  }

  private script(module: string, folder: string): string | null {
    if (/^\.{1,2}(?:\/|$)/.test(module)) return this.withEnding(path.posix.join(folder, module));
    // What `@/` and `~/` stand for is in the settings of a build tool. Mostly it is the source folder.
    const inSources = /^[@~]\/(.+)$/.exec(module)?.[1];
    if (inSources) {
      const name = inSources.replace(WRITTEN_ENDING, '');
      const all = [...SCRIPT_ENDINGS.map((ending) => name + ending), ...SCRIPT_ENDINGS.map((ending) => `${name}/index${ending}`)];
      for (const candidate of all) {
        const file = this.endingWith(candidate, folder, 0);
        if (file) return file;
      }
      return null;
    }
    const name = module.split('/').slice(0, module.startsWith('@') ? 2 : 1).join('/');
    const entry = this.packages.get(name);
    if (!entry) return null;
    return name === module ? entry : this.withEnding(path.posix.join(path.posix.dirname(forwardSlashes(entry)), module.slice(name.length + 1)));
  }

  /** TypeScript names the file that the compiler writes, so `./a.js` is `./a.ts`. */
  private withEnding(target: string): string | null {
    const bare = target.replace(WRITTEN_ENDING, '');
    const candidates = [target, ...SCRIPT_ENDINGS.map((ending) => bare + ending), ...SCRIPT_ENDINGS.map((ending) => `${target}/index${ending}`)];
    for (const candidate of candidates) {
      const file = this.files.get(candidate);
      if (file) return file;
    }
    return null;
  }

  /** `a.b.c` is a module, or the name `c` in the module `a.b`. */
  private python(module: string, folder: string): string | null {
    const end = module.lastIndexOf('.');
    const isName = end > 0 && end < module.length - 1;
    return this.pythonModule(module, folder) ?? (isName ? this.pythonModule(/^\.+$/.test(module.slice(0, end + 1)) ? module.slice(0, end + 1) : module.slice(0, end), folder) : null);
  }

  private pythonModule(module: string, folder: string): string | null {
    const dots = /^\.*/.exec(module)?.[0].length ?? 0;
    const name = module.slice(dots).replace(/\./g, '/');
    const at = (target: string): string | undefined => this.files.get(`${target}.py`) ?? this.files.get(`${target}/__init__.py`);
    if (dots > 0) return at(path.posix.join(folder, ...Array<string>(dots - 1).fill('..'), name)) ?? null;
    // Python starts at the folder of the program, which is above the importing file, or `src` in it.
    for (let above = folder; ; above = path.posix.dirname(above)) {
      const file = at(path.posix.join(above, name)) ?? at(path.posix.join(above, 'src', name));
      if (file) return file;
      if (above === path.posix.dirname(above)) break;
    }
    // A single name elsewhere in the project is rather a file that is called like a library.
    if (!name.includes('/')) return null;
    return this.endingWith(`${name}.py`, folder, 0) ?? this.endingWith(`${name}/__init__.py`, folder, 0);
  }

  /**
   * The file with this end of its path, the nearest one if there are several.
   * Up to `mayDrop` folders at the start may be missing on disk, as with PSR-4
   * in PHP, where the configuration maps the first ones to a folder.
   */
  private endingWith(end: string, folder: string, mayDrop = Infinity): string | null {
    const parts = end.split('/');
    const candidates = this.byName.get(parts[parts.length - 1]) ?? [];
    for (let dropped = 0; dropped < parts.length && dropped <= mayDrop; dropped++) {
      const rest = parts.slice(dropped).join('/');
      const matches = candidates.filter((file) => file === rest || file.endsWith(`/${rest}`));
      if (matches.length === 0) continue;
      const shared = (file: string): number => {
        let i = 0;
        while (i < folder.length && folder[i] === file[i]) i++;
        return i;
      };
      return this.files.get(matches.sort((a, b) => shared(b) - shared(a) || a.length - b.length)[0]) ?? null;
    }
    return null;
  }
}

/** Looks for the packages in the folders of these files, such as those of a monorepo. */
export async function findPackages(root: string, files: string[]): Promise<PackageEntries> {
  const known = new Set(files.map(forwardSlashes));
  const top = forwardSlashes(path.resolve(root));
  const folders = new Set<string>();
  for (const file of known) {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)) continue;
    for (let folder = path.posix.dirname(file); folder.length >= top.length && !folders.has(folder); folder = path.posix.dirname(folder)) {
      folders.add(folder);
    }
  }
  const spelled = new Map(files.map((file) => [forwardSlashes(file), file]));
  const packages = new Map<string, string>();
  await Promise.all([...folders].map(async (folder) => {
    try {
      const json = await readRegularFile(path.join(folder, 'package.json'), MAX_PACKAGE_JSON_BYTES);
      if (!json) return;
      const { name } = JSON.parse(json.toString('utf8')) as { name?: unknown };
      const entry = ['src/index', 'index', 'lib/index', 'src/main']
        .flatMap((start) => SCRIPT_ENDINGS.map((ending) => `${folder}/${start}${ending}`))
        .find((candidate) => known.has(candidate));
      if (typeof name === 'string' && entry) packages.set(name, spelled.get(entry) ?? entry);
    } catch { /* no package that can be read */ }
  }));
  return packages;
}
