/** The editor's side of the access for MCP programs: the question about a new one, and the key that the user copies. */
import * as vscode from 'vscode';
import type { SignInAnswer, SignInQuestion } from './mcpClients.js';
import { visibleText } from './verifyCommand.js';

const COPY = 'Copy Key';
const MAX_ADDRESS = 80;

const titled = (name: string): string => (name ? `"${name}"` : 'A program without a name');

/** A program that guesses cannot get in, and a user who mistypes can try again. */
const MAX_TRIES = 3;

const plain = (code: string): string => code.replace(/[\s-]/g, '').toUpperCase();

/**
 * The user types the code that the browser shows. A button could be clicked by
 * mistake, or to get rid of repeated requests; only who sees the page of the
 * sign-in knows its code. Null if the user closes the field or the code is wrong.
 */
export function askAboutClient({ name, redirectUri, code }: SignInQuestion): Promise<SignInAnswer | null> {
  const address = visibleText(redirectUri).replace(/[[\]]/g, '');
  const shown = address.length > MAX_ADDRESS ? `${address.slice(0, MAX_ADDRESS)}...` : address;
  const refuse: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('circle-slash'), tooltip: 'Refuse this program from now on' };
  const stop: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('bell-slash'), tooltip: 'Refuse all new programs without asking' };

  const field = vscode.window.createInputBox();
  field.title = `${titled(name)} wants to connect to Event Horizon`;
  field.placeholder = 'Code from the browser page';
  field.prompt = 'Type the code that your browser shows. If you did not start this sign-in yourself, press Esc. '
    + `The program can then read the data of your projects and start agents as you. It chose its name itself, and the sign-in goes to ${shown}.`;
  field.ignoreFocusOut = true;
  field.buttons = [refuse, stop];

  return new Promise((resolve) => {
    let tries = 0;
    let isDone = false;
    const finish = (answer: SignInAnswer | null, message?: string): void => {
      if (isDone) return;
      isDone = true;
      field.dispose();
      if (message) void vscode.window.showInformationMessage(`Event Horizon: ${message}`);
      resolve(answer);
    };
    field.onDidChangeValue(() => { field.validationMessage = undefined; });
    field.onDidAccept(() => {
      const typed = plain(field.value);
      if (!typed) return;
      if (typed === code) return finish('allow');
      tries++;
      if (tries >= MAX_TRIES) return finish(null, `the code was wrong ${MAX_TRIES} times, so ${titled(name)} was not connected. Start the sign-in again in the program.`);
      field.validationMessage = `This is not the code of this sign-in. Look at the browser page. Tries left: ${MAX_TRIES - tries}`;
    });
    field.onDidTriggerButton((button) => (button === stop
      ? finish('stop', 'new programs are now refused without a question. You can turn the questions on again in the settings window of Event Horizon.')
      : finish('refuse', `${titled(name)} is refused. To change this, remove it from "Connected Programs" in the settings window of Event Horizon.`)));
    field.onDidHide(() => finish(null, `${titled(name)} was not connected. To connect it, start the sign-in again in the program.`));
    field.show();
  });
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
