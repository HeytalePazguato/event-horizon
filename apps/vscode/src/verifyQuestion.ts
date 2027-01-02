/** The editor's side of the question about a verify command: what the user sees, and the setting that turns it off. */
import * as path from 'path';
import * as vscode from 'vscode';
import { commandDocument, isPlainCommand, visibleText } from './verifyCommand.js';
import type { VerifyAnswer, VerifyQuestion } from './verifyApprovals.js';

const SETTING = 'verifyCommands.ask';
const SCHEME = 'event-horizon-verify';
const RUN_ONCE = 'Run Once';
const ALWAYS = 'Always Allow';
const REFUSE = 'Refuse';
const SHOW = 'Show Command';
const MAX_NAME = 60;

/**
 * Only the user's own value counts. The setting has the scope `machine`, so the
 * editor ignores it in a workspace; reading it this way does not depend on that.
 */
export function mustAskBeforeVerify(): boolean {
  return vscode.workspace.getConfiguration('eventHorizon').inspect<boolean>(SETTING)?.globalValue !== false;
}

export async function setAskBeforeVerify(value: boolean): Promise<void> {
  if (value === mustAskBeforeVerify()) return;
  await vscode.workspace.getConfiguration('eventHorizon').update(SETTING, value, vscode.ConfigurationTarget.Global);
}

let provider: vscode.Disposable | undefined;
let documents = 0;

/** Opens the command in a tab that cannot be edited. The address holds the text, so nothing needs to be kept. */
async function showDocument({ project, command, taskId }: VerifyQuestion): Promise<string> {
  provider ??= vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: (uri) => uri.query });
  const name = `Verify command ${++documents}.txt`;
  const text = [
    `An agent wants to run this command to verify task ${visibleText(taskId)}.`,
    `Folder: ${visibleText(project)}`,
    '',
    'Each line has its number. "->" continues a line that is too long for one row.',
    'Characters that could mislead are shown by their number, such as <U+202E>.',
    '',
    commandDocument(command),
    '',
  ].join('\n');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: SCHEME, path: `/${name}`, query: text }));
  await vscode.window.showTextDocument(document, { preview: false });
  return name;
}

/** Null if the user closes the question. */
export async function askAboutVerifyCommand(question: VerifyQuestion): Promise<VerifyAnswer | null> {
  const short = (text: string): string => visibleText(text).replace(/[[\]]/g, '').slice(0, MAX_NAME);
  const start = `Event Horizon: an agent wants to run a command in ${short(path.basename(question.project))} to verify task ${short(question.taskId)}`;
  let message = `${start}: ${question.command}`;
  if (!isPlainCommand(question.command)) {
    const choice = await vscode.window.showWarningMessage(
      `${start}. The command is long or has unusual characters. Read it before you allow it.`, SHOW, REFUSE);
    if (choice !== SHOW) return choice === REFUSE ? 'refuse' : null;
    message = `${start}. May it run the command in the tab "${await showDocument(question)}"?`;
  }
  switch (await vscode.window.showWarningMessage(message, RUN_ONCE, ALWAYS, REFUSE)) {
    case RUN_ONCE: return 'once';
    case ALWAYS: return 'always';
    case REFUSE: return 'refuse';
    default: return null;
  }
}
