import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('package.json', () => {
  it('starts the extension in every window, so that each one can take over the session', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { activationEvents?: string[] };
    expect(manifest.activationEvents).toContain('onStartupFinished');
  });
});
