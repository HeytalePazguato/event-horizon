/**
 * AgentDetector tests — CLI presence + hook-status detection.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentDetector } from '../agentDetector.js';

function makeDetector(opts: {
  installed: string[];                      // commands that resolve via `which`
  hooks: { claude?: boolean; opencode?: boolean; copilot?: boolean; cursor?: boolean };
  copilotExtensionInstalled?: boolean;
}) {
  return new AgentDetector({
    whichFn: (cmd: string) => opts.installed.includes(cmd) ? `/usr/local/bin/${cmd}` : null,
    versionFn: (cmd: string) => `${cmd} 1.0.0`,
    isClaudeCodeHooksInstalled: vi.fn(async () => opts.hooks.claude ?? false),
    isOpenCodeHooksInstalled: vi.fn(async () => opts.hooks.opencode ?? false),
    isCopilotHooksInstalled: vi.fn(async () => opts.hooks.copilot ?? false),
    isCursorHooksInstalled: vi.fn(async () => opts.hooks.cursor ?? false),
    copilotExtensionInstalled: opts.copilotExtensionInstalled ?? false,
  });
}

describe('AgentDetector', () => {
  describe('detect()', () => {
    it('returns empty when no agents installed', async () => {
      const d = makeDetector({ installed: [], hooks: {} });
      const result = await d.detect();
      expect(result).toEqual([]);
    });

    it('finds claude-code when installed', async () => {
      const d = makeDetector({ installed: ['claude'], hooks: {} });
      const result = await d.detect();
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('claude-code');
      expect(result[0].name).toBe('Claude Code');
      expect(result[0].path).toBe('/usr/local/bin/claude');
      expect(result[0].version).toBe('claude 1.0.0');
      expect(result[0].hookConfigured).toBe(false);
    });

    it('finds opencode when installed', async () => {
      const d = makeDetector({ installed: ['opencode'], hooks: { opencode: true } });
      const result = await d.detect();
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('opencode');
      expect(result[0].hookConfigured).toBe(true);
    });

    it('finds cursor when installed', async () => {
      const d = makeDetector({ installed: ['cursor'], hooks: {} });
      const result = await d.detect();
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('cursor');
    });

    it('finds cursor when only its agent CLI is installed', async () => {
      const result = await makeDetector({ installed: ['cursor-agent'], hooks: {} }).detect();
      expect(result).toMatchObject([{ type: 'cursor', path: '/usr/local/bin/cursor-agent', version: 'cursor-agent 1.0.0' }]);
    });

    it('finds copilot when extension installed (not via PATH)', async () => {
      const d = makeDetector({ installed: [], hooks: { copilot: false }, copilotExtensionInstalled: true });
      const result = await d.detect();
      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('copilot');
      expect(result[0].path).toBe('(vscode-extension)');
      expect(result[0].version).toBeUndefined();
    });

    it('finds all four agents when all installed', async () => {
      const d = makeDetector({
        installed: ['claude', 'opencode', 'cursor'],
        hooks: { claude: true, opencode: true, cursor: true, copilot: true },
        copilotExtensionInstalled: true,
      });
      const result = await d.detect();
      expect(result).toHaveLength(4);
      const types = result.map((a) => a.type).sort();
      expect(types).toEqual(['claude-code', 'copilot', 'cursor', 'opencode']);
      // All hooks configured
      expect(result.every((a) => a.hookConfigured)).toBe(true);
    });

    it('reports correct hook status mix', async () => {
      const d = makeDetector({
        installed: ['claude', 'opencode'],
        hooks: { claude: true, opencode: false },
      });
      const result = await d.detect();
      const claude = result.find((a) => a.type === 'claude-code');
      const opencode = result.find((a) => a.type === 'opencode');
      expect(claude?.hookConfigured).toBe(true);
      expect(opencode?.hookConfigured).toBe(false);
    });
  });

  describe('on a real PATH', () => {
    let dir: string;
    const no = async (): Promise<boolean> => false;
    const detect = () => new AgentDetector({
      isClaudeCodeHooksInstalled: no, isOpenCodeHooksInstalled: no, isCopilotHooksInstalled: no, isCursorHooksInstalled: no,
      copilotExtensionInstalled: false,
    }).detect();

    function install(): string {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh detect '));
      const script = path.join(dir, 'cli.js');
      fs.writeFileSync(script, "console.log('\\n' + process.argv.slice(2).join(' ') + ' 1.2.3\\nmore')");
      const file = path.join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
      const content = process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "%~dp0cli.js" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`;
      fs.writeFileSync(file, content, { mode: 0o755 });
      return file;
    }

    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    it('reads path and version without the tools of a shell', async () => {
      const file = install();
      vi.stubEnv('PATH', dir);
      vi.stubEnv('ComSpec', path.join(dir, 'no-shell.exe'));
      expect(await detect()).toEqual([{ type: 'claude-code', name: 'Claude Code', path: file, version: '--version 1.2.3', hookConfigured: false }]);
    });

    it('ignores relative entries, which could lead into a repository', async () => {
      install();
      // There is no relative path to another drive of Windows.
      const relative = path.relative(process.cwd(), dir);
      vi.stubEnv('PATH', ['.', ...(path.isAbsolute(relative) ? [] : [relative])].join(path.delimiter));
      expect(await detect()).toEqual([]);
    });
  });

  describe('detectUnconfigured()', () => {
    it('returns only agents missing hooks', async () => {
      const d = makeDetector({
        installed: ['claude', 'opencode', 'cursor'],
        hooks: { claude: true, opencode: false, cursor: false },
      });
      const result = await d.detectUnconfigured();
      expect(result).toHaveLength(2);
      const types = result.map((a) => a.type).sort();
      expect(types).toEqual(['cursor', 'opencode']);
    });

    it('returns empty when all installed agents have hooks', async () => {
      const d = makeDetector({
        installed: ['claude'],
        hooks: { claude: true },
      });
      const result = await d.detectUnconfigured();
      expect(result).toEqual([]);
    });

    it('returns empty when no agents installed', async () => {
      const d = makeDetector({ installed: [], hooks: {} });
      const result = await d.detectUnconfigured();
      expect(result).toEqual([]);
    });
  });
});
