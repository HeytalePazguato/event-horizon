/** The editor's side of the access for MCP programs: the question about a new one, and the key that the user copies. */
import * as vscode from 'vscode';
import type { SignInAnswer, SignInQuestion } from './mcpClients.js';
import { visibleText } from './verifyCommand.js';

const ALLOW = 'Allow';
const REFUSE = 'Refuse';
const STOP = 'Stop Asking';
const COPY = 'Copy Key';
const MAX_ADDRESS = 80;

const titled = (name: string): string => (name ? `"${name}"` : 'A program without a name');

/** Null if the user closes the question. */
export async function askAboutClient({ name, redirectUri, code }: SignInQuestion): Promise<SignInAnswer | null> {
  const address = visibleText(redirectUri).replace(/[[\]]/g, '');
  const shown = address.length > MAX_ADDRESS ? `${address.slice(0, MAX_ADDRESS)}...` : address;
  const choice = await vscode.window.showWarningMessage(
    `Event Horizon: ${titled(name)} wants to connect. It could then read the data of your projects and start agents as you. `
    + 'The name comes from the program itself. '
    + `Allow it only if you have just started its sign-in and your browser shows the code ${code}. The sign-in goes to ${shown}`,
    ALLOW, REFUSE, STOP);
  switch (choice) {
    case ALLOW: return 'allow';
    case REFUSE: return 'refuse';
    case STOP:
      void vscode.window.showInformationMessage('Event Horizon no longer asks about new programs and refuses them. You can turn the questions on again in the settings window of Event Horizon.');
      return 'stop';
    default: return null;
  }
}

export function tellLateAnswer({ name }: SignInQuestion): void {
  void vscode.window.showInformationMessage(
    `Event Horizon: ${titled(name)} no longer waits for your answer. If its page is still open in the browser, reload it. Otherwise start the sign-in again; you are then asked once more.`);
}

/** Makes a key for one program and shows it once. */
export async function createClientKey(create: (name: string) => Promise<string>): Promise<void> {
  const name = await vscode.window.showInputBox({
    title: 'Create a key for an MCP program',
    prompt: 'Name of the program that will use the key. Make one key for each program, so that you can remove each one alone.',
    placeHolder: 'my-agent',
    validateInput: (value) => (value.trim() ? undefined : 'Enter a name'),
  });
  if (!name?.trim()) return;
  try {
    const key = await create(name.trim());
    const choice = await vscode.window.showInformationMessage(`Key for ${visibleText(name.trim())}`, {
      modal: true,
      detail: `${key}\n\nYou see this key only now. Put this header into the MCP settings of the program:\nAuthorization: Bearer <key>\n\nWhoever has the key can use the tools of Event Horizon as you.`,
    }, COPY);
    if (choice === COPY) await vscode.env.clipboard.writeText(key);
  } catch (err) {
    void vscode.window.showErrorMessage(`Event Horizon: could not create the key. ${err instanceof Error ? err.message : String(err)}`);
  }
}
