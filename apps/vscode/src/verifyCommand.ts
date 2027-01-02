/**
 * Runs the verify command of a task, and shows one so that the user sees what
 * would really run. The text comes from a plan file, which may be part of a
 * repository of somebody else.
 */
import { exec } from 'child_process';

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 2000;

/** Names of variables that usually hold a secret or lead to one. */
const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|AUTH(?!OR)|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|_(PASS|PWD|KEYS?)$/i;
/** Variables of this extension and of the editor, which give access to them. */
const EDITOR_NAME = /^(EH_|VSCODE_|ELECTRON_|GIT_ASKPASS$)/i;

/** The environment without tokens. Secrets under unusual names stay, so this is no sandbox. */
export function verifyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name) && !EDITOR_NAME.test(name)));
}

export function runVerifyCommand(command: string, cwd: string): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    exec(command, { cwd, env: verifyEnv(), timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const output = ((stdout ?? '') + (stderr ? `\n--- stderr ---\n${stderr}` : '')).slice(0, MAX_OUTPUT);
      // code is a string (e.g. an errno name) when the process never ran; report it as a failure.
      resolve({ exitCode: !error ? 0 : typeof error.code === 'number' ? error.code : 1, output });
    });
  });
}

// ── Showing a command ───────────────────────────────────────────────────────

/** More does not fit into a question of the editor. */
const MAX_IN_QUESTION = 200;
const ROW_CHARS = 100;

/**
 * Keeps ASCII and accented Latin letters, and shows all other characters by
 * their number: they can be invisible, reverse the text, or look like others.
 */
export function visibleText(text: string): string {
  return Array.from(text, (char) => {
    if (/^[\x20-\x7e\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u0130\u0132-\u017e]$/.test(char)) return char;
    return `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;
  }).join('');
}

/** True if a question can show the command as it is. The editor joins spaces, and makes links of `[text](address)`. */
export function isPlainCommand(command: string): boolean {
  return command.length <= MAX_IN_QUESTION && visibleText(command) === command && !/ {2}|\]\(/.test(command);
}

/** The whole command with numbered lines. No part is outside the visible width. */
export function commandDocument(command: string): string {
  return command.split(/\r\n|\n/).map((line, i) => {
    const text = visibleText(line);
    const rows = text.match(new RegExp(`.{1,${ROW_CHARS}}`, 'g')) ?? [''];
    const number = String(i + 1).padStart(4);
    return rows.map((row, j) => `${j === 0 ? `${number}: ` : '   -> '}${row}`).join('\n');
  }).join('\n');
}
