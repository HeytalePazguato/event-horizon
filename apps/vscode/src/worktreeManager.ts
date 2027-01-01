/**
 * Worktree Manager — creates and removes git worktrees for workspace isolation.
 * Each agent+task pair can get its own worktree so agents don't collide on the
 * working tree.
 */

import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { launch, resolveCommand, safeSearchEnv } from './programs.js';
import { sameRoot } from './projectRoot.js';

export interface WorktreeInfo {
  agentId: string;
  taskId: string;
  branch: string;
  path: string;
  createdAt: number;
  planId?: string;
  /** Its worker has ended; the next one for the task goes on in it. */
  released?: boolean;
}

export class WorktreeManager {
  private worktrees = new Map<string, WorktreeInfo>();
  private listeners: Array<() => void> = [];

  private key(agentId: string, taskId: string): string {
    return `${agentId}::${taskId}`;
  }

  /**
   * Create a git worktree for an agent+task pair.
   * Runs: git worktree add .eh-worktrees/<agentId>-<taskId> -b eh/<taskId>
   * Returns the absolute path to the worktree. A released worktree of the same
   * task is used again, because its branch cannot be checked out twice.
   */
  async create(agentId: string, taskId: string, cwd: string, planId?: string): Promise<{ path: string; branch: string; reused: boolean }> {
    for (const [key, old] of this.worktrees) {
      if (!old.released || old.taskId !== taskId || old.planId !== planId) continue;
      if (!sameRoot(path.resolve(old.path, '..', '..'), cwd) || !fs.existsSync(old.path)) continue;
      this.move(key, { ...old, agentId, released: false });
      return { path: old.path, branch: old.branch, reused: true };
    }
    const sanitizedAgent = agentId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
    const sanitizedTask = taskId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40);
    const worktreeDir = `.eh-worktrees/${sanitizedAgent}-${sanitizedTask}`;
    const branch = `eh/${sanitizedTask}`;
    const absolutePath = path.resolve(cwd, worktreeDir);

    await this.execGit(['worktree', 'add', worktreeDir, '-b', branch], cwd);

    const info: WorktreeInfo = {
      agentId,
      taskId,
      branch,
      path: absolutePath,
      createdAt: Date.now(),
      ...(planId && { planId }),
    };
    this.worktrees.set(this.key(agentId, taskId), info);
    this.emitChange();

    return { path: absolutePath, branch, reused: false };
  }

  /** Gives a worktree to another agent. */
  assign(agentId: string, taskId: string, newAgentId: string): void {
    const key = this.key(agentId, taskId);
    const info = this.worktrees.get(key);
    if (info) this.move(key, { ...info, agentId: newAgentId });
  }

  /** The agent no longer works in its worktrees. They stay on disk with all changes. */
  release(agentId: string): void {
    for (const [key, info] of [...this.worktrees]) {
      if (info.agentId === agentId && !info.released) this.move(key, { ...info, released: true });
    }
  }

  private move(key: string, info: WorktreeInfo): void {
    this.worktrees.delete(key);
    this.worktrees.set(this.key(info.agentId, info.taskId), info);
    this.emitChange();
  }

  /**
   * Remove a worktree. Optionally merge the branch first.
   */
  async remove(agentId: string, taskId: string, cwd: string, merge = false): Promise<void> {
    const k = this.key(agentId, taskId);
    const info = this.worktrees.get(k);
    if (!info) return;

    if (merge) {
      try {
        await this.execGit(['merge', info.branch, '--no-edit'], cwd);
      } catch {
        // Merge conflict — user must resolve manually
      }
    }

    try {
      await this.execGit(['worktree', 'remove', info.path, '--force'], cwd);
    } catch {
      // Worktree already removed or doesn't exist
    }

    try {
      await this.execGit(['branch', '-d', info.branch], cwd);
    } catch {
      // Branch not found or not merged
    }

    if (this.worktrees.delete(k)) this.emitChange();
  }

  /** List all tracked worktrees. */
  list(): WorktreeInfo[] {
    return Array.from(this.worktrees.values());
  }

  /** Get worktree info for a specific agent+task pair. */
  getForTask(agentId: string, taskId: string): WorktreeInfo | undefined {
    return this.worktrees.get(this.key(agentId, taskId));
  }

  serialize(): WorktreeInfo[] {
    return Array.from(this.worktrees.values(), (w) => ({ ...w }));
  }

  /** Replace all state. Does not fire onChange and does not touch git. */
  restore(data: WorktreeInfo[] | null | undefined): void {
    this.worktrees.clear();
    for (const w of data ?? []) this.worktrees.set(this.key(w.agentId, w.taskId), { ...w });
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }

  /** Runs git without a shell, and never a program of that name in `cwd`. */
  private execGit(args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const git = resolveCommand('git', cwd);
      if (!git) throw new Error('git is not available in PATH');
      const { bin, args: all, verbatimArgs } = launch(git, args);
      const env = { ...process.env, ...git.env, ...safeSearchEnv() };
      cp.execFile(bin, all, { cwd, env, timeout: 30_000, windowsVerbatimArguments: verbatimArgs }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.trim());
      });
    });
  }
}
