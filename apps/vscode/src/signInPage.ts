/** What the browser shows while a program signs in, and when it cannot. */
import type { SignInOutcome, SignInResult } from './mcpOAuth.js';

interface Page {
  status: number;
  title: string;
  text: string[];
  /** Numbered, above the text. */
  steps?: string[];
}

const LIST = 'In the editor, open Event Horizon, then its settings, and look at "Connected Programs".';

const PAGES: Record<Exclude<SignInOutcome, 'allowed' | 'denied'>, Page> = {
  waiting: {
    status: 200,
    title: 'Type this code in your editor',
    steps: [
      'Go back to your editor (VS Code, Cursor or similar). A field for the code is open at the top of the window that you used last.',
      'Type the code below into that field and press Enter.',
      'This page then finishes by itself.',
    ],
    text: [
      'The code does not belong in the terminal, even if the program shows an input line there.',
      'No field in any editor window? Then it was closed. Start the sign-in again in the program.',
    ],
  },
  late: {
    status: 200,
    title: 'This sign-in took too long',
    text: ['Nothing was connected. Start the sign-in again in the program.'],
  },
  refused: {
    status: 403,
    title: 'You have refused this program',
    text: [`To be asked again, remove it from the list. ${LIST} Then start the sign-in again.`],
  },
  off: {
    status: 403,
    title: 'Event Horizon does not ask about new programs',
    text: [`You have turned the questions off. ${LIST} Turn "Ask About New Programs" on, then reload this page.`],
  },
  busy: {
    status: 429,
    title: 'Too many sign-ins',
    text: [
      'Several programs wanted to connect and were not allowed. To keep the questions few, Event Horizon pauses them for up to ten minutes. Then reload this page.',
      `If you did not start those sign-ins, another program on this computer did. You can also connect with a key. ${LIST}`,
    ],
  },
};

const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function signInPage({ outcome, name, code }: SignInResult & { outcome: keyof typeof PAGES }): { status: number; html: string; headers: Record<string, string> } {
  const { status, title, text, steps } = PAGES[outcome];
  const waiting = outcome === 'waiting';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
${waiting ? '<meta http-equiv="refresh" content="1">\n' : ''}<title>Event Horizon</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 34em; margin: 12vh auto; padding: 0 1em; color: #d8e6dc; background: #0a1210; }
.code { font: 700 32px monospace; letter-spacing: 0.2em; color: #8fc08a; }
</style>
</head>
<body>
<h1>${title}</h1>
<p>Program: ${escape(name || 'without a name')}</p>
${steps ? `<ol>${steps.map((step) => `<li>${escape(step)}</li>`).join('')}</ol>\n` : ''}${waiting ? `<p class="code">${code}</p>\n` : ''}${text.map((line) => `<p>${escape(line)}</p>`).join('\n')}
</body>
</html>`;
  return {
    status,
    html,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  };
}
