import { defineConfig } from 'vitest/config';
import path from 'path';

/** Measures how fast a window takes over. Other tests that use the disk at the same time would slow it down. */
const TIMED = 'src/__tests__/session/multiProcess.test.ts';
const exclude = ['out/**', 'webview-dist/**', 'node_modules/**'];

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: 'main', include: ['src/**/*.test.ts'], exclude: [...exclude, TIMED] } },
      // A higher group starts when the lower ones have ended.
      { extends: true, test: { name: 'timed', include: [TIMED], exclude, sequence: { groupOrder: 1 } } },
    ],
  },
  resolve: {
    alias: {
      vscode: path.resolve(__dirname, 'src/__tests__/__mocks__/vscode.ts'),
    },
  },
});
