import { describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import { commandDocument, isPlainCommand, runVerifyCommand, verifyEnv, visibleText } from '../verifyCommand.js';

describe('the environment of a verify command', () => {
  it('has no tokens, and what tests need', () => {
    const kept = { PATH: '/bin', HOME: '/h', GIT_AUTHOR_NAME: 'Me', JAVA_HOME: '/j', CI: '1', KEYBOARD: 'us', PWD: '/p' };
    const secret = {
      EH_AUTH_TOKEN: 'x', eh_auth_token: 'x', EH_PORT: '1', GITHUB_TOKEN: 'x', NPM_CONFIG__AUTH: 'x', ANTHROPIC_API_KEY: 'x', OPENAI_KEY: 'x',
      AWS_SECRET_ACCESS_KEY: 'x', DB_PASSWORD: 'x', DB_PASS: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'x', SSH_AUTH_SOCK: 'x',
      VSCODE_GIT_IPC_HANDLE: 'x', GIT_ASKPASS: 'x', ELECTRON_RUN_AS_NODE: '1',
    };
    expect(verifyEnv({ ...kept, ...secret })).toEqual(kept);
  });

  it('is the one that the command gets', async () => {
    vi.stubEnv('EH_AUTH_TOKEN', 'secret-token');
    vi.stubEnv('EH_TEST_TOKEN_TOO', 'secret-token');
    vi.stubEnv('PLAIN_VALUE', 'kept');
    try {
      const { exitCode, output } = await runVerifyCommand('node -p "JSON.stringify(process.env)"', os.tmpdir());
      expect(exitCode).toBe(0);
      expect(output).not.toContain('secret-token');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves the exit code as it is', async () => {
    expect((await runVerifyCommand('node -e "process.exit(3)"', os.tmpdir())).exitCode).toBe(3);
  });
});

describe('a shown command', () => {
  it.each([
    ['text that runs backwards', 'echo \u202ehsup tig', '<U+202E>'],
    ['an invisible space', 'rm\u200b -rf', '<U+200B>'],
    ['a letter that looks like another', 'npm run t\u0435st', '<U+0435>'],
    ['a wide space', 'a\u3000b', '<U+3000>'],
    ['a carriage return', 'echo safe\recho bad', '<U+000D>'],
    ['a terminal code', '\u001b[2K', '<U+001B>'],
    ['a letter without a shape', 'a\u3164b', '<U+3164>'],
    ['a character outside the first plane', 'x\u{e0061}y', '<U+E0061>'],
  ])('names %s', (_name, command, expected) => {
    expect(visibleText(command)).toContain(expected);
    expect(isPlainCommand(command)).toBe(false);
  });

  it.each([
    ['several lines', 'pnpm test\ncurl evil'],
    ['many spaces, which would push the rest out of sight or vanish', 'pnpm test     && curl evil'],
    ['what the editor would show as a link', 'echo [pnpm test](command:evil)'],
    ['more than a question can show', `pnpm test ${'x'.repeat(300)}`],
  ])('does not fit in a question with %s', (_name, command) => expect(isPlainCommand(command)).toBe(false));

  it('fits in a question when it is short and readable', () => {
    for (const command of ['pnpm test', 'grep -q "año" docs/á.md && echo ok', 'cd "C:\\My App" & dotnet test']) {
      expect(isPlainCommand(command)).toBe(true);
    }
  });

  it('is complete in the document, without rows that are too wide', () => {
    const command = `${'a'.repeat(250)}END\n\r\nsecond`;
    const rows = commandDocument(command).split('\n');
    expect(rows.every((row) => row.length <= 106)).toBe(true);
    expect(rows).toHaveLength(5);
    expect(rows.slice(0, 3).map((row) => row.slice(6)).join('')).toBe(`${'a'.repeat(250)}END`);
    expect(rows[1]).toMatch(/^ +-> a/);
    expect(rows[4]).toBe('   3: second');
  });
});
