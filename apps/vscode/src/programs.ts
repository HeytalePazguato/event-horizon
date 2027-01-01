/**
 * Starts other programs without a shell. Programs are found by absolute path
 * and never in the folder they work in, because that may hold a repository of
 * somebody else. Arguments arrive exactly as given, or the start is refused.
 */
import * as fs from 'fs';
import * as path from 'path';

/** A program that `launch` can start. */
export interface ResolvedCommand {
  /** What was found on PATH. */
  fullPath: string;
  /** Executable to start. Differs from `fullPath` for a Windows `.cmd` file. */
  bin: string;
  /** Arguments before those of the caller. */
  prefix: string[];
  /** Variables that the `.cmd` file would set. `undefined` removes one. */
  env?: Record<string, string | undefined>;
  /** The `.cmd` file is not a plain launcher, so only cmd.exe can run it. */
  viaCmd?: boolean;
}

export interface Launch {
  bin: string;
  args: string[];
  /** For `windowsVerbatimArguments`: the arguments are already quoted. */
  verbatimArgs?: boolean;
}

/** Windows refuses longer command lines. */
const MAX_COMMAND_LINE = 32_766;

const isWindows = (): boolean => process.platform === 'win32';
const system32 = (...names: string[]): string => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...names);

/** Added to every started process, so that it does not run programs of its working folder by bare name either. */
export function safeSearchEnv(): Record<string, string> {
  return isWindows() ? { NoDefaultCurrentDirectoryInExePath: '1' } : {};
}

function isProgramFile(file: string): boolean {
  try {
    if (!isWindows()) fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    // Windows cannot follow the links of its app store this way, but can start them.
    try { return isWindows() && fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
  }
}

/** Absolute path of a program on PATH, or else in one of `folders`. Relative entries and `cwd` itself do not count. */
export function findProgram(name: string, cwd?: string, folders: readonly string[] = []): string | null {
  const names = isWindows() && !path.extname(name) ? ['.exe', '.com', '.cmd', '.bat'].map((ext) => name + ext) : [name];
  for (const entry of [...(process.env.PATH ?? '').split(path.delimiter), ...folders]) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir) || (cwd && path.relative(dir, cwd) === '')) continue;
    const found = names.map((n) => path.join(dir, n)).find(isProgramFile);
    if (found) return found;
  }
  return null;
}

/**
 * What a launcher such as npm writes them starts: `"program" "script" %*`.
 * Null for any other content.
 */
export function readCmdLauncher(
  file: string,
  content: string,
  exists: (file: string) => boolean,
  findNode: () => string | null,
): Pick<ResolvedCommand, 'bin' | 'prefix' | 'env'> | null {
  const dir = path.win32.dirname(file);
  const lines = content.split(/\r?\n/);
  const env: Record<string, string | undefined> = {};
  for (const line of lines) {
    const set = /^\s*@?set\s+"?([a-z]\w*)=([^"%]*)"?\s*$/i.exec(line);
    if (set && set[1].toLowerCase() !== 'dp0') env[set[1]] = set[2] || undefined;
  }

  for (const line of lines) {
    const call = /^(.*?)\s+%\*\s*$/.exec(line)?.[1];
    if (!call) continue;
    let words: string[] = [];
    for (const [word, quoted] of call.matchAll(/"([^"]*)"|[^\s"]+/g)) {
      if (quoted === undefined && /[&|()<>^]/.test(word)) words = [];
      else words.push(quoted ?? word.replace(/^@/, ''));
    }
    words = words.map((word) => (/^%(~dp0|dp0%)/i.test(word)
      ? path.win32.join(dir, word.replace(/^%(~dp0|dp0%)/i, '')) : word.replace(/^%_prog%$/i, 'node')));
    if (words.some((word) => word.includes('%'))) continue;
    const [program, ...prefix] = words;
    if (!program) continue;
    const besides = path.win32.join(dir, 'node.exe');
    const bin = /^node(\.exe)?$/i.test(program) ? (exists(besides) ? besides : findNode()) : program;
    if (!bin || !path.win32.isAbsolute(bin) || !/\.exe$/i.test(bin) || !exists(bin)) continue;
    return { bin, prefix, env };
  }
  return null;
}

/**
 * What the Windows launcher of the Cursor agent CLI starts: the newest folder in
 * `versions` has its own Node. Run through cmd.exe and PowerShell instead, the
 * agent would live on when its worker is stopped. Null for any other launcher.
 */
function readCursorLauncher(file: string, content: string): Pick<ResolvedCommand, 'bin' | 'prefix' | 'env'> | null {
  if (!/\\cursor-agent\.ps1" %\*\s*$/m.test(content)) return null;
  const dir = path.dirname(file);
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, 'versions')); } catch { /* the program is next to the launcher */ }
  const versions = names.flatMap((name) => {
    const [, year, month, day, time = ''] = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/.exec(name) ?? [];
    return year ? [{ name, key: `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}${time}` }] : [];
  }).sort((a, b) => (a.key < b.key ? 1 : -1));
  for (const folder of [dir, ...versions.map(({ name }) => path.join(dir, 'versions', name))]) {
    const [bin, script] = [path.join(folder, 'node.exe'), path.join(folder, 'index.js')];
    if (isProgramFile(bin) && isProgramFile(script)) return { bin, prefix: [script], env: { CURSOR_INVOKED_AS: path.basename(file) } };
  }
  return null;
}

/** Finds a program on PATH, or else in one of `folders`. Null when it is not installed. */
export function resolveCommand(name: string, cwd?: string, folders?: readonly string[]): ResolvedCommand | null {
  const fullPath = findProgram(name, cwd, folders);
  if (!fullPath) return null;
  if (!isWindows() || !/\.(cmd|bat)$/i.test(fullPath)) return { fullPath, bin: fullPath, prefix: [] };
  let content = '';
  try { content = fs.readFileSync(fullPath, 'utf8'); } catch { /* cmd.exe reports it */ }
  const target = readCmdLauncher(fullPath, content, isProgramFile, () => findProgram('node.exe', cwd))
    ?? readCursorLauncher(fullPath, content);
  return target ? { fullPath, ...target } : { fullPath, bin: system32('cmd.exe'), prefix: [], viaCmd: true };
}

/** Quotes as the C runtime of a Windows program reads it. */
function quoteForWindows(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** Arguments for `cp.spawn` and `cp.execFile` without a shell. Throws when they could not arrive unchanged. */
export function launch(command: ResolvedCommand, args: readonly string[]): Launch {
  if (args.some((arg) => arg.includes('\0'))) throw new Error('The text contains a null character, which cannot be passed to a program.');
  if (!command.viaCmd) return { bin: command.bin, args: [...command.prefix, ...args] };
  const words = [command.fullPath, ...args];
  if (words.some((word) => /["%\r\n]/.test(word))) {
    throw new Error(`Quotes, percent signs and line breaks cannot be passed safely to ${command.fullPath}. Install the program as an .exe file or with npm.`);
  }
  return {
    bin: command.bin,
    args: ['/d', '/v:off', '/s', '/c', `"${words.map(quoteForWindows).join(' ')}"`],
    verbatimArgs: true,
  };
}

/**
 * The same for a terminal of the editor. There, arguments need more care: the
 * editor replaces `${env:NAME}` and the like in them, and on Windows its own
 * quoting leaves an argument open that begins and ends with a quote.
 */
export function launchInTerminal(command: ResolvedCommand, args: readonly string[]): { shellPath: string; shellArgs: string[] | string } {
  const { bin, args: all, verbatimArgs } = launch(command, args);
  const hasVariable = [bin, ...all].some((word) => word.includes('${'));
  if (!isWindows()) {
    if (!hasVariable) return { shellPath: bin, shellArgs: all };
    // `$0` is the dollar sign, so the script has no variable that the editor knows.
    const words = [bin, ...all].map((word) => `'${word.replace(/'/g, `'\\''`).replace(/\$/g, `'"$0"'`)}'`);
    return { shellPath: '/bin/sh', shellArgs: ['-c', `exec ${words.join(' ')}`, '$'] };
  }
  const line = verbatimArgs ? all.join(' ') : all.map(quoteForWindows).join(' ');
  const plain = { shellPath: bin, shellArgs: line };
  const result = hasVariable ? throughPowerShell(bin, line) : plain;
  if (Math.max(line.length + bin.length, result.shellPath.length + result.shellArgs.length) + 3 > MAX_COMMAND_LINE) {
    throw new Error('The prompt is too long for an interactive agent on Windows. Put the details in a file and name it in the prompt.');
  }
  return result;
}

/** PowerShell takes its script encoded, so the editor finds nothing to replace. */
function throughPowerShell(bin: string, line: string): { shellPath: string; shellArgs: string } {
  const literal = (text: string): string => `'${text.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
  const script = [
    '$i = New-Object System.Diagnostics.ProcessStartInfo',
    `$i.FileName = ${literal(bin)}`,
    `$i.Arguments = ${literal(line)}`,
    '$i.UseShellExecute = $false',
    '$p = [System.Diagnostics.Process]::Start($i)',
    '$p.WaitForExit()',
    'exit $p.ExitCode',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return { shellPath: system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), shellArgs: `-NoLogo -NoProfile -EncodedCommand ${encoded}` };
}
