/** What the browser shows while a program signs in, and when it cannot. */
import type { SignInOutcome, SignInResult } from './mcpOAuth.js';

interface Page {
  status: number;
  title: string;
  text: string[];
}

const LIST = 'In the editor, open Event Horizon, then its settings, and look at "Connected Programs".';

const PAGES: Record<Exclude<SignInOutcome, 'allowed' | 'denied'>, Page> = {
  waiting: {
    status: 200,
    title: 'Answer the question in your editor',
    text: [
      'Event Horizon asks in your editor whether this program may connect. Allow it only if the question shows the code above.',
      'No question? Click the bell in the lower right corner of the editor window that you used last. If an older question is open there, answer it first.',
      'This page continues by itself.',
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
  const { status, title, text } = PAGES[outcome];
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
${waiting ? `<p class="code">${code}</p>\n` : ''}${text.map((line) => `<p>${escape(line)}</p>`).join('\n')}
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
