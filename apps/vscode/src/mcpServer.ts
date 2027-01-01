/**
 * MCP (Model Context Protocol) server — JSON-RPC 2.0 over HTTP.
 * Exposes coordination tools so AI agents can proactively check/acquire file locks,
 * list other agents, and query file activity — without relying on bash hooks.
 *
 * Mounted at POST /mcp on the existing event server.
 */

import type { AgentStateManager, AgentMetrics, AgentEvent } from '@event-horizon/core';
import type { LockManager } from './lockManager.js';
import type { PlanBoardManager } from './planBoard.js';
import type { MessageQueue } from './messageQueue.js';
import { buildHandleRoute } from './messageQueue.js';
import type { RoleManager } from './roleManager.js';
import type { AgentProfiler } from './agentProfiler.js';
import { ALL_PROJECTS, projectOf } from './knowledgeStore.js';
import type { SharedKnowledgeStore } from './sharedKnowledge.js';
import type { SpawnedAgentInfo, SpawnRegistry } from './spawnRegistry.js';
import type { SessionStore } from './sessionStore.js';
import type { HeartbeatManager } from './heartbeatManager.js';
import type { WorktreeManager } from './worktreeManager.js';
import type { BudgetManager } from './budgetManager.js';
import type { TraceSpan, TraceStore, SpanType } from './traceStore.js';
import type { ModelTierManager } from './modelTierManager.js';
import type { TokenAnalyzer } from './tokenAnalyzer.js';
import type { FileReadCache } from './fileReadCache.js';
import type { ProjectGraphLifecycle, GraphNodeType, RelationType, ScanRegistry } from './projectGraph/index.js';
import type { ProjectGraphScanner } from './projectGraph/scanner.js';
import { GraphQueryEngine } from './projectGraph/queryEngine.js';
import { normalizeSourceFile, type PlanBoard, type TaskStatus } from './planBoard.js';
import type { MergeDiff } from './planMerge.js';
import { queryPlan, taskDetail, type PlanQueryField } from './planQuery.js';
import { resolvePlanPath, readPlanFile } from './planPathResolver.js';
import { AnswerBase, eventRows, filePart, fileRows, spanRows } from './compactAnswer.js';
import type { EventSearchEngine } from './eventSearch.js';
import type { EventSearchOptions } from './persistence.js';
import { TOOL_ACCESS, checkAccess, readOnlyError, type Access } from './projectAccess.js';
import { isInside, pathKey, resolveFormerRoot, resolveProjectRoot, sameRoot } from './projectRoot.js';
import { WindowRegistry } from './session/windowRegistry.js';
import { runVerifyCommand } from './verifyCommand.js';
import type { VerifyPermit, VerifyQuestion } from './verifyApprovals.js';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import * as path from 'path';

// ── JSON-RPC types ──────────────────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
  id: number | string | null;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  id: number | string | null;
}

// ── MCP Tool definitions ────────────────────────────────────────────────────

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** How the caller of a graph tool names its project. */
const GRAPH_PROJECT_PARAMS = {
  agent_id: { type: 'string', description: 'Your agent/session ID. The tool uses the graph of the project you work in.' },
  cwd: { type: 'string', description: 'Absolute path of your project folder. Needed when several projects are open and agent_id is missing or unknown.' },
};

const CALLER_CWD_PARAM = {
  cwd: { type: 'string', description: 'Absolute path of your project folder. Needed when several projects are open and your agent_id is unknown.' },
};

/** For tools that return only results of the caller's workspace unless it names another project. */
const READ_SCOPE_PARAMS = {
  ...CALLER_CWD_PARAM,
  project: { type: 'string', description: 'Name or absolute path of another project, to read it instead of your workspace.' },
};

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'eh_check_lock',
    description: 'Check if a file is currently locked by another agent. Returns lock status and owner info.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or relative file path to check' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['file_path', 'agent_id'],
    },
  },
  {
    name: 'eh_acquire_lock',
    description: 'Acquire an exclusive lock on a file. Returns success or failure with owner details.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File to lock' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        agent_name: { type: 'string', description: 'Human-readable agent name' },
        reason: { type: 'string', description: 'Why you need this file (shown to other agents)' },
      },
      required: ['file_path', 'agent_id'],
    },
  },
  {
    name: 'eh_release_lock',
    description: 'Release your lock on a file so other agents can access it.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File to unlock' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['file_path', 'agent_id'],
    },
  },
  {
    name: 'eh_list_agents',
    description: 'List all AI agents currently connected to Event Horizon. Shows name, type, state, working directory, and active file locks.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (for context)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_file_activity',
    description: 'Recent file activity in your workspace: which files were read or written, by whom and when, newest first. Repeated activity is one entry with its latest time and the number of times. Paths count from relativeTo.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional: filter to a specific file' },
        sinceMs: { type: 'number', description: 'Optional: only activity after this timestamp (epoch ms)' },
        limit: { type: 'number', description: 'Max entries (default 20, or 100 with sinceMs; at most 500)' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...READ_SCOPE_PARAMS,
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_wait_for_unlock',
    description: 'Wait until a file\'s lock is released, then acquire it. Blocks until available (max timeout).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File to wait for' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        agent_name: { type: 'string', description: 'Human-readable agent name' },
        timeout_seconds: { type: 'number', description: 'Max wait time in seconds (default 30, max 60)' },
      },
      required: ['file_path', 'agent_id'],
    },
  },
  // ── Plan coordination tools ──────────────────────────────────────────────
  {
    name: 'eh_load_plan',
    description: 'Load a plan from a markdown file. Pass file_path (relative to your own working directory, or an absolute path in your project). Your project does not have to be open in the editor. EH reads and watches the file; edits to the file are picked up automatically, so do not call this again after editing it. Loading a path that is already loaded merges by task ID (claims and notes are kept). Returns a compact summary (no task list); use eh_get_plan to read tasks. `content` is a legacy fallback for when no file exists.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the plan .md file (preferred): relative to your own working directory, or an absolute path in your project or an open workspace folder' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Optional: ID of an existing inline (content-loaded) plan to bind to file_path. Its state is merged and kept.' },
        content: { type: 'string', description: 'Legacy fallback: markdown content of the plan. Ignored when file_path is given. Do not paste plan content when a file exists.' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_get_plan',
    description: 'Get a plan by ID, or your own plan if no ID is given (never the plan of another project). Default output is compact: each task has only id, title, status, assignee, blockedBy, plus plan-wide counts and a revision number. Filter with status / task_ids, add columns with fields, and pass since_revision with the last revision you saw to get only tasks changed since then, plus removed: [ids] for tasks deleted since then (unchanged: true when nothing changed). Use eh_get_task for one task\'s full detail.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        plan_id: { type: 'string', description: 'Plan ID (optional — defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
        status: { type: 'array', items: { type: 'string', enum: ['pending', 'claimed', 'in_progress', 'done', 'failed', 'blocked', 'cancelling', 'aborted'] }, description: 'Only return tasks with one of these statuses' },
        task_ids: { type: 'array', items: { type: 'string' }, description: 'Only return these task IDs' },
        since_revision: { type: 'number', description: 'Only return tasks changed after this revision. Pass the revision from your last eh_get_plan / eh_load_plan / eh_update_task response.' },
        fields: { type: 'array', items: { type: 'string', enum: ['notes', 'acceptanceCriteria', 'verifyCommand', 'complexity', 'modelTier', 'verificationStatus', 'role', 'description'] }, description: 'Extra per-task fields to include' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_get_task',
    description: 'Get the full detail of one task (description, acceptance criteria, verify command, last 20 notes, etc.). Cheaper than reading the whole plan.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID from the plan' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        plan_id: { type: 'string', description: 'Plan ID (optional — defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['task_id', 'agent_id'],
    },
  },
  {
    name: 'eh_cancel_task',
    description: 'Cancel a task (orchestrator only). An unclaimed task is removed immediately. A claimed / in-progress task enters `cancelling`; its assignee must stop work and confirm with eh_update_task(status: "aborted"), which removes it and unblocks dependents.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to cancel' },
        reason: { type: 'string', description: 'Why the task is being cancelled (shown to the assignee)' },
        agent_id: { type: 'string', description: 'Your agent/session ID (must be the plan orchestrator)' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Plan ID (optional — defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['task_id', 'reason', 'agent_id'],
    },
  },
  {
    name: 'eh_list_plans',
    description: 'List all plans with their status, task counts, and progress.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_claim_task',
    description: 'Atomically claim a task. If task_id is omitted or empty, auto-selects the best available task using the recommendation algorithm (requires agent_type).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID from the plan (optional — omit to auto-select the best task)' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        agent_name: { type: 'string', description: 'Human-readable agent name' },
        agent_type: { type: 'string', description: 'Your agent type (claude-code, opencode, copilot). Required when task_id is omitted for auto-selection.' },
        plan_id: { type: 'string', description: 'Plan ID (optional — defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_update_task',
    description: 'Update a task you own — mark progress, done, or failed. Add notes visible to other agents. Pass task_ids to update several tasks at once. EH marks the plan file checkbox itself on done; do not edit the plan file. Use status "aborted" only to confirm a cancellation (task in `cancelling`). Returns { updated, failed, revision }.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID from the plan' },
        task_ids: { type: 'array', items: { type: 'string' }, description: 'Alternative to task_id: update several tasks with the same status/note' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        agent_name: { type: 'string', description: 'Human-readable agent name' },
        status: { type: 'string', enum: ['in_progress', 'done', 'failed', 'blocked', 'aborted'], description: 'New task status' },
        note: { type: 'string', description: 'Optional note for other agents' },
        plan_id: { type: 'string', description: 'Plan ID (optional — defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id', 'status'],
    },
  },
  {
    name: 'eh_archive_plan',
    description: 'Archive a plan — marks it as archived so it no longer shows as active. Tasks are preserved for reference.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'Plan ID to archive' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
      },
      required: ['plan_id', 'agent_id'],
    },
  },
  {
    name: 'eh_delete_plan',
    description: 'Permanently delete a plan and all its tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'Plan ID to delete' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
      },
      required: ['plan_id', 'agent_id'],
    },
  },
  // ── Agent messaging tools ────────────────────────────────────────────────
  {
    name: 'eh_send_message',
    description: 'Send a message to another agent or broadcast to all. Messages persist until read. Delivery is also keyed to the recipient\'s stable alias (workspace + name from eh_list_agents), so the message still arrives if their session restarts with a new ID.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent ID (sender)' },
        agent_name: { type: 'string', description: 'Human-readable sender name' },
        to_agent_id: { type: 'string', description: 'Target agent ID or alias, or \'*\' for broadcast. Prefer the alias from eh_list_agents — session IDs die with the session.' },
        to_agent_name: { type: 'string', description: 'Alternative to to_agent_id: target by agent name (resolved within the sender\'s workspace). Use when you know who but not their session ID.' },
        message: { type: 'string', description: 'Message content' },
      },
      required: ['agent_id', 'message'],
    },
  },
  {
    name: 'eh_claim_handle',
    description: 'Claim a short, workspace-unique handle (e.g. "reviewer", "csp") so other agents can address you by a name that survives session restarts. Call this once at session start. Re-claiming the same handle after a restart is allowed and restores any mail queued for it. Fails if another live agent already holds the handle.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        handle: { type: 'string', description: 'Desired handle: 1-32 chars, starts alphanumeric, letters/digits/dot/dash/underscore only' },
      },
      required: ['agent_id', 'handle'],
    },
  },
  {
    name: 'eh_get_messages',
    description: 'Get unread messages for your agent. Returns peer (agent-to-agent) messages first, then Event Horizon system notices, capped by limit. Only the messages actually returned are marked read — anything held back stays unread and is reported in `pending`.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        kind: { type: 'string', enum: ['peer', 'system', 'all'], description: 'peer = messages another Event Horizon-connected agent session sent you via eh_send_message (findings, context, questions, coordination — any content), system = Event Horizon\'s own generated notices, all = both (default). Use "peer" to read agent traffic without wading through system notices.' },
        from_agent_id: { type: 'string', description: 'Only messages from this sender ID' },
        exclude_from: { type: 'string', description: 'Drop messages from this sender ID (e.g. "event-horizon")' },
        limit: { type: 'number', description: 'Max messages to return (default 50, max 200)' },
      },
      required: ['agent_id'],
    },
  },
  // ── Role & profiling tools ──────────────────────────────────────────────
  {
    name: 'eh_list_roles',
    description: 'List all available roles and their current agent assignments. Roles define specialized behaviors with associated skills.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_assign_role',
    description: 'Assign a default agent type to a role. When tasks with this role are available, the assigned agent type will be recommended.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        role_id: { type: 'string', description: 'Role ID to assign (e.g. researcher, planner, implementer)' },
        agent_type: { type: 'string', description: 'Agent type to assign (e.g. claude-code, copilot, opencode)' },
      },
      required: ['agent_id', 'role_id', 'agent_type'],
    },
  },
  {
    name: 'eh_get_agent_profile',
    description: 'Get historical performance profile for an agent type. Shows success rate, average duration, cost, and breakdown by role.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        agent_type: { type: 'string', description: 'Agent type to get profile for (e.g. claude-code, copilot)' },
      },
      required: ['agent_id', 'agent_type'],
    },
  },
  {
    name: 'eh_recommend_agent',
    description: 'Get ranked recommendations for which agent type is best suited for a given role, based on historical task performance data.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        role_id: { type: 'string', description: 'Role ID to get recommendations for' },
      },
      required: ['agent_id', 'role_id'],
    },
  },

  // ── Phase 1: Retry, recommendations, shared knowledge ─────────────────────

  {
    name: 'eh_verify_task',
    description: 'Run the verify command for a completed task and update its verification status. Returns exit code, output, and pass/fail result. The user is asked before a command runs for the first time in a project; if the answer takes longer, the result is an error and a later call uses the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        task_id: { type: 'string', description: 'Task ID to verify (must be in done status)' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id', 'task_id'],
    },
  },
  {
    name: 'eh_retry_task',
    description: 'Retry a failed task: resets it to pending, increments retry count, and un-cascades any dependents that were failed due to this task.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        task_id: { type: 'string', description: 'ID of the failed task to retry' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id', 'task_id'],
    },
  },
  {
    name: 'eh_recommend_task',
    description: 'Get the best available task for an agent to work on, scored by role match, historical performance, current load, and dependency priority. The agent_type must be a runtime type (claude-code, opencode, copilot, cursor), NOT a role name.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'The agent ID to get recommendations for' },
        agent_name: { type: 'string', description: 'Agent display name' },
        agent_type: { type: 'string', description: 'REQUIRED. Agent runtime type: claude-code, opencode, copilot, or cursor. NOT a role name like "implementer".' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id', 'agent_type'],
    },
  },
  {
    name: 'eh_write_shared',
    description: 'Write a knowledge entry to the shared store, for the agents of your project. Use workspace scope for persistent facts (tech stack, conventions), plan scope for task-specific findings.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        agent_name: { type: 'string', description: 'Your display name' },
        ...CALLER_CWD_PARAM,
        key: { type: 'string', description: 'Knowledge key (e.g. "auth-findings", "tech-stack")' },
        value: { type: 'string', description: 'Knowledge value' },
        scope: { type: 'string', enum: ['workspace', 'plan'], description: 'Scope: workspace (persistent) or plan (scoped to one plan). Defaults to plan.' },
        plan_id: { type: 'string', description: 'Plan ID for plan-scoped entries (optional, defaults to your own plan). Not needed for workspace scope.' },
        valid_until: { type: 'string', description: 'Expiration timestamp (ISO 8601 string or epoch ms). Entry will be excluded from reads after this time. Omit for no expiration.' },
        tier: { type: 'string', enum: ['L0', 'L1', 'L2'], description: 'MemPalace loading tier. L0 = critical identity (~50-100 tok), L1 = essentials (workspace default, ~500-800 tok), L2 = on-demand (plan default). Use L0 sparingly — every L0 entry costs tokens in every agent session.' },
      },
      required: ['agent_id', 'key', 'value'],
    },
  },
  {
    name: 'eh_read_shared',
    description: 'Read shared knowledge entries. Returns the workspace entries of your project and those for all projects, merged with those of your own plan, or of plan_id when given. By default excludes expired entries.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        project: { type: 'string', description: 'Name or absolute path of another project, to read its workspace entries instead of those of your project. Plan entries are then returned only with plan_id.' },
        key: { type: 'string', description: 'Specific key to read (optional, omit for all entries)' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
        include_expired: { type: 'boolean', description: 'Include expired entries (default: false)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_get_shared_summary',
    description: 'Get a markdown digest of the shared knowledge of your project and your plan, grouped by scope (workspace vs plan) and author. Designed to be injected into agent context.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_delete_shared',
    description: 'Delete a shared knowledge entry. Agents can only delete their own entries.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        key: { type: 'string', description: 'Knowledge key to delete' },
        scope: { type: 'string', enum: ['workspace', 'plan'], description: 'Scope of the entry to delete' },
        plan_id: { type: 'string', description: 'Plan ID for plan-scoped entries (optional, defaults to your own plan). Not needed for workspace scope.' },
      },
      required: ['agent_id', 'key', 'scope'],
    },
  },

  // ── Phase 2: Orchestrator & spawn tools ─────────────────────────────────

  {
    name: 'eh_claim_orchestrator',
    description: 'Claim orchestrator role for a plan. Only succeeds if the current orchestrator is disconnected or unset.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_spawn_agent',
    description: 'Spawn a new AI agent in a VS Code terminal. Orchestrator-only. prompt is REQUIRED. agent_type is OPTIONAL — when omitted, the server defaults to the orchestrator\'s own runtime (an OpenCode orchestrator gets OpenCode workers, a Claude orchestrator gets Claude workers). Only pass agent_type to override that default (e.g. user specified --agent opencode, or a task has [agent: opencode] metadata).',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'YOUR agent/session ID (the orchestrator calling this tool)' },
        agent_type: { type: 'string', enum: ['claude-code', 'opencode', 'cursor'], description: 'OPTIONAL. Runtime to spawn (claude-code, opencode, cursor). When omitted, the server defaults to the orchestrator\'s own runtime — which is what you want in 90% of cases. Only set this when the user explicitly overrides with --agent, or a task has [agent: X] metadata.' },
        role: { type: 'string', description: 'Role to assign (e.g. implementer, tester, reviewer). Determines instructions and skills sent to the agent.' },
        prompt: { type: 'string', description: 'REQUIRED. Detailed instruction for the agent. Must tell it what task to work on and how. Example: "You are assigned task 1.1 (Build auth module). Run /eh:work-on-plan to claim and implement it. The plan is already loaded."' },
        cwd: { type: 'string', description: 'Working directory. Defaults to your own, or to the project of the plan when that is another one. The terminal opens in the editor window that has this folder open.' },
        model: { type: 'string', description: 'Model override (e.g. claude-sonnet-4-20250514). Optional — defaults to the CLI default.' },
        plan_id: { type: 'string', description: 'Plan ID to associate with the spawned agent (optional, defaults to your own plan)' },
        task_id: { type: 'string', description: 'Task ID the agent should work on' },
        interactive: { type: 'boolean', description: 'When true, spawn in interactive REPL mode so the user can type follow-up prompts. Default false (batch -p mode, correct for orchestrated work).' },
      },
      required: ['agent_id', 'prompt'],
    },
  },
  {
    name: 'eh_stop_agent',
    description: 'Stop a spawned agent by terminating its terminal. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        ...CALLER_CWD_PARAM,
        target_agent_id: { type: 'string', description: 'Agent ID to stop' },
      },
      required: ['agent_id', 'target_agent_id'],
    },
  },
  {
    name: 'eh_stop_all_workers',
    description: 'Kill every spawned worker agent of your project and plans, in all editor windows — used to abort a plan cleanly. Returns a summary of what was killed and any that may still be running. Orchestrator-only.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        ...CALLER_CWD_PARAM,
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_purge_stale_agents',
    description: 'Remove stale/lost agents of your workspace from the dashboard. Agents with no heartbeat for >5 minutes (and no running process) are terminated. Returns the list of purged agent IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (for context)' },
        ...CALLER_CWD_PARAM,
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_reassign_task',
    description: 'Reassign a task to a different agent. Resets the task to pending and claims it for the new agent. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        ...CALLER_CWD_PARAM,
        task_id: { type: 'string', description: 'Task ID to reassign' },
        new_agent_id: { type: 'string', description: 'New agent ID to assign' },
        new_agent_name: { type: 'string', description: 'New agent display name' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id', 'task_id', 'new_agent_id'],
    },
  },
  {
    name: 'eh_get_team_status',
    description: 'Get a comprehensive team status: all agents, their tasks, load, cost, and plan progress. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_auto_assign',
    description: 'Auto-assign all unassigned pending tasks to the connected agents of the plan\'s workspace using a scoring strategy. Agents of other workspaces get a task only by name, with eh_reassign_task. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
        strategy: { type: 'string', enum: ['round-robin', 'least-busy', 'capability-match', 'dependency-first'], description: 'Assignment strategy. If omitted, uses the plan\'s configured strategy (or capability-match as fallback).' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_get_session',
    description: 'Check if a task has a prior session that can be resumed.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        task_id: { type: 'string', description: 'Task ID to check for prior session' },
      },
      required: ['agent_id', 'task_id'],
    },
  },
  {
    name: 'eh_sync_skills',
    description: 'Manually sync Event Horizon skills to an agent type skill directory. Rarely needed — skills sync automatically when spawning agents. Only call this if you suspect skills are out of date.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        target_agent_type: { type: 'string', description: 'REQUIRED. Agent runtime type to sync skills for: claude-code, opencode, or cursor.' },
      },
      required: ['agent_id', 'target_agent_type'],
    },
  },

  // ── Phase 3: Heartbeat, worktree, budget tools ────────��─────────────────

  {
    name: 'eh_heartbeat',
    description: 'Report alive status. Call periodically to prevent being marked as stale or lost.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_create_worktree',
    description: 'Create a git worktree for workspace isolation. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        target_agent_id: { type: 'string', description: 'Agent ID that will use the worktree' },
        task_id: { type: 'string', description: 'Task ID for the worktree branch name' },
        cwd: { type: 'string', description: 'Working directory (git repo root)' },
      },
      required: ['agent_id', 'target_agent_id', 'task_id'],
    },
  },
  {
    name: 'eh_remove_worktree',
    description: 'Remove a git worktree. Optionally merge the branch first. Orchestrator-only tool.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID (must be orchestrator)' },
        target_agent_id: { type: 'string', description: 'Agent ID whose worktree to remove' },
        task_id: { type: 'string', description: 'Task ID of the worktree' },
        cwd: { type: 'string', description: 'Working directory (git repo root)' },
        merge: { type: 'boolean', description: 'Whether to merge the branch before removing (default false)' },
      },
      required: ['agent_id', 'target_agent_id', 'task_id'],
    },
  },
  {
    name: 'eh_get_budget',
    description: 'Get remaining budget for a plan, including per-agent cost breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        plan_id: { type: 'string', description: 'Plan ID (optional, defaults to your own plan: the one you hold a task in, orchestrate, or the latest of your project)' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_request_budget_increase',
    description: 'Request a budget increase from the user. Shows a VS Code notification with Yes/No.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...CALLER_CWD_PARAM,
        plan_id: { type: 'string', description: 'Plan ID' },
        requested_amount_usd: { type: 'number', description: 'New budget limit requested (USD)' },
        reason: { type: 'string', description: 'Why the increase is needed' },
      },
      required: ['agent_id', 'plan_id', 'requested_amount_usd'],
    },
  },

  // ── Phase 4: Observability tools ──────────────────────────────────────────

  {
    name: 'eh_get_traces',
    description: 'Trace spans of the agents in your workspace (type, name, agent, start and duration in ms, details) and the share of time for each type. Paths count from relativeTo.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        filter_agent_id: { type: 'string', description: 'Filter spans by agent ID (optional)' },
        span_type: { type: 'string', description: 'Filter by span type: tool_call, task, agent_session, hook, llm_call (optional)' },
        limit: { type: 'number', description: 'Newest spans to return (default 30, at most 200)' },
        ...READ_SCOPE_PARAMS,
      },
      required: ['agent_id'],
    },
  },

  // ── Cost insights ─────────────────────────────────────────────────────────

  {
    name: 'eh_get_cost_insights',
    description: 'Get token usage insights: cache efficiency, compaction pressure, duplicate reads, cost anomalies, and actionable recommendations.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'eh_search_events',
    description: 'Search the saved events of your workspace, newest first. An event matches if it contains all words of the query (file paths, tool names, messages). Long texts are cut around the match. Paths count from relativeTo.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        query: { type: 'string', description: 'Words to find, in any order and case. A long query is reduced to its last question or sentence.' },
        agent_id_filter: { type: 'string', description: 'Filter results to a specific agent ID (optional)' },
        type: { type: 'string', description: 'Filter by event type (e.g. "tool.call", "agent.spawn")' },
        since: { type: 'number', description: 'Filter to events after this timestamp (epoch ms)' },
        limit: { type: 'number', description: 'Max events to return (default 20, at most 200)' },
        offset: { type: 'number', description: 'Events to skip: nextOffset of the last answer' },
        full: { type: 'boolean', description: 'Return long texts uncut (default false)' },
        ...READ_SCOPE_PARAMS,
      },
      required: ['agent_id', 'query'],
    },
  },
  {
    name: 'eh_extract_concepts',
    description: 'Add INFERRED nodes/edges to the project graph from agent analysis. The agent runs the extraction (e.g. parses a doc and identifies concepts) and supplies the structured result; EH never makes outbound model calls. Gated by eventHorizon.projectGraph.allowAgentLLMExtraction setting. Call only when the user has asked you to enrich the project graph.',
    inputSchema: {
      type: 'object',
      properties: {
        ...GRAPH_PROJECT_PARAMS,
        source_file: { type: 'string', description: 'Required. The file the concepts were extracted from.' },
        nodes: {
          type: 'array',
          description: 'Concept nodes to add. Each requires: label (string), type (string — typically "concept"), confidence (number 0-1), and optional properties (object).',
          items: {
            type: 'object',
            required: ['label', 'type', 'confidence'],
            properties: {
              label: { type: 'string' },
              type: { type: 'string' },
              confidence: { type: 'number' },
              properties: { type: 'object' },
              sourceLocation: { type: 'string' },
            },
          },
        },
        edges: {
          type: 'array',
          description: 'Edges between submitted nodes (referenced by label). Each requires: sourceLabel, targetLabel, relationType, confidence.',
          items: {
            type: 'object',
            required: ['sourceLabel', 'targetLabel', 'relationType', 'confidence'],
            properties: {
              sourceLabel: { type: 'string' },
              targetLabel: { type: 'string' },
              relationType: { type: 'string' },
              confidence: { type: 'number' },
            },
          },
        },
        confidence_floor: { type: 'number', description: 'Drop entries below this confidence. Default 0.5.' },
      },
      required: ['source_file', 'nodes'],
    },
  },
  {
    name: 'eh_build_graph',
    description: 'Start a workspace scan to build or refresh the project knowledge graph. Returns IMMEDIATELY with `{ scanId, status: "started" }` — the scan runs in the background. You MUST then poll `eh_scan_status({ scan_id })` every 2-3 seconds until status flips to "done" or "failed". Only call this when the user has explicitly invoked /eh:optimize-context or otherwise asked you to (re)build the graph. If a scan of your project is already running, its scanId is returned (no duplicate scans). Scans of other projects run independently.',
    inputSchema: {
      type: 'object',
      properties: {
        ...GRAPH_PROJECT_PARAMS,
        force: {
          type: 'boolean',
          description: 'When true, ignore the per-file SHA256 hash and rescan every file. Default false.'
        }
      },
      required: []
    }
  },
  {
    name: 'eh_scan_status',
    description: 'Poll the status of a workspace scan started by `eh_build_graph`. Returns `{ status: "running" | "done" | "failed", filesProcessed, filesMatched, durationMs?, summary?, error? }`. Call this every 2-3 seconds after `eh_build_graph` until status flips to "done" or "failed". A scan whose window was closed is reported as "failed": start a new one. On "done", read `summary` for the final stats (filesProcessed, nodesCreated, edgesCreated, durationMs).',
    inputSchema: {
      type: 'object',
      properties: {
        scan_id: { type: 'string', description: 'The scanId returned by eh_build_graph.' },
      },
      required: ['scan_id'],
    },
  },
  {
    name: 'eh_query_graph',
    description: 'Query the project knowledge graph. Pick an op: search (FTS by query), callers (incoming calls edges), callees (outgoing calls edges), neighbors (1-hop), path (shortest path between two nodes), explain (full detail of a node), recent_activity (agents who touched a file recently). Returns structured graph data.',
    inputSchema: {
      type: 'object',
      properties: {
        ...GRAPH_PROJECT_PARAMS,
        op: { type: 'string', enum: ['search', 'callers', 'callees', 'neighbors', 'path', 'explain', 'recent_activity'] },
        query: { type: 'string' },
        node_id: { type: 'string' },
        source_id: { type: 'string' },
        target_id: { type: 'string' },
        file_path: { type: 'string' },
        since_ms: { type: 'number' },
        depth: { type: 'number' },
        type: { type: 'string' },
        tag: { type: 'string', enum: ['EXTRACTED', 'INFERRED', 'AMBIGUOUS'] },
        limit: { type: 'number' },
        relation_types: { type: 'array', items: { type: 'string' } },
        direction: { type: 'string', enum: ['in', 'out', 'both'] },
      },
      required: ['op'],
    },
  },
  {
    name: 'eh_curate_context',
    description: 'Given a task description, return a token-budgeted slice of the project knowledge graph (code, docs, recent agent activity, knowledge entries) that is most relevant to that task. Use this BEFORE reading raw files. Requires a built project graph; if absent, returns a hint to invoke /eh:optimize-context.',
    inputSchema: {
      type: 'object',
      properties: {
        ...GRAPH_PROJECT_PARAMS,
        task_description: { type: 'string' },
        token_budget: { type: 'number', description: 'Approximate token cap for the returned subgraph. Default 4000.' },
        seed_files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit anchor files to seed expansion.' },
        include_activity: { type: 'boolean', description: 'Include recent agent activity nodes (last 7 days). Default true.' },
        include_knowledge: { type: 'boolean', description: 'Include shared-knowledge nodes referencing seeds. Default true.' },
      },
      required: ['task_description'],
    },
  },
  {
    name: 'eh_get_cached_read',
    description: 'Look up a file already read by another agent in the shared read cache. Returns the content, token estimate, mtime and the agents that have read it, or { found: false } when the path is not cached. A long file comes in parts: pass nextOffset as offset. Use it before reading a file from disk.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to look up: an absolute path, or relative to your folder.' },
        offset: { type: 'number', description: 'First line to return (default 1)' },
        limit: { type: 'number', description: 'Number of lines to return' },
        agent_id: { type: 'string', description: 'Your agent/session ID' },
        ...READ_SCOPE_PARAMS,
      },
      required: ['path'],
    },
  },
  {
    name: 'eh_rescan_files',
    description: 'Call after orchestration completes with the union of files touched during the run. Use `sinceMs` (orchestration-start ms) to also catch files the user edited manually outside the orchestration.',
    inputSchema: {
      type: 'object',
      properties: {
        ...GRAPH_PROJECT_PARAMS,
        paths: { type: 'array', items: { type: 'string' }, description: 'Files of your project to rescan. Relative paths count from your working directory.' },
        sinceMs: { type: 'number', description: 'Optional: also scan files modified after this timestamp (ms)' },
      },
      required: ['paths'],
    },
  },
];

// ── File activity tracker ───────────────────────────────────────────────────

export interface FileActivityEntry {
  filePath: string;
  agentId: string;
  agentName: string;
  action: 'read' | 'write' | 'edit';
  timestamp: number;
  /** Folder that the agent worked in. */
  cwd?: string;
}

export class FileActivityTracker {
  private entries: FileActivityEntry[] = [];
  private readonly maxEntries: number;
  /** Entries at the end of the list that no patch has carried yet. */
  private undrained = 0;
  /** Entries that left the list after a patch or a restore carried them. */
  private dropped = 0;
  private changeListeners: Array<() => void> = [];

  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
  }

  record(entry: FileActivityEntry): void {
    this.entries.push({ ...entry });
    this.undrained++;
    const excess = this.entries.length - this.maxEntries;
    if (excess > 0) {
      const drained = Math.min(excess, this.entries.length - this.undrained);
      this.dropped += drained;
      this.undrained -= excess - drained;
      this.entries = this.entries.slice(excess);
    }
    this.notifyChange();
  }

  /** Register a callback fired after every change to the entries. */
  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChange(): void {
    for (const fn of this.changeListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  /** All entries as JSON-safe data, oldest first. */
  serialize(): { entries: FileActivityEntry[] } {
    return { entries: this.entries.map((e) => ({ ...e })) };
  }

  /** Replace all entries. Does not fire onChange and leaves nothing for drainPatch. */
  restore(data: { entries?: FileActivityEntry[] } | null | undefined): void {
    this.entries = (data?.entries ?? []).map((e) => ({ ...e }));
    this.undrained = 0;
    this.dropped = 0;
  }

  /** What changed since the last call or restore, or null: entries gone from the front, and new ones. */
  drainPatch(): { dropped: number; added: FileActivityEntry[] } | null {
    if (this.undrained === 0 && this.dropped === 0) return null;
    const added = this.entries.slice(this.entries.length - this.undrained).map((e) => ({ ...e }));
    const patch = { dropped: this.dropped, added };
    this.undrained = 0;
    this.dropped = 0;
    return patch;
  }

  /** Apply a patch from another window. Does not fire onChange and is not drained again. */
  applyPatch(patch: { dropped: number; added: FileActivityEntry[] }): void {
    const ownFrom = this.entries.length - this.undrained;
    this.entries = [
      ...this.entries.slice(Math.min(patch.dropped, ownFrom), ownFrom),
      ...patch.added.map((e) => ({ ...e })),
      ...this.entries.slice(ownFrom),
    ];
  }

  /** Newest first. Without `files` for every file; else for those with one of the paths. */
  query(files?: string[], since = 0): FileActivityEntry[] {
    const norm = (file: string): string => file.split('\\').join('/').toLowerCase();
    const wanted = files && new Set(files.map(norm));
    return this.entries.filter((e) => e.timestamp >= since && (!wanted || wanted.has(norm(e.filePath)))).reverse();
  }
}

// ── Cost-fit scoring helpers ────────────────────────────────────────────────

// Additional weight for the model cost-fit factor in task/agent scoring. Kept
// small relative to the primary factors (role 40 / success 30 / load 20 / deps 10).
const COST_FIT_WEIGHT = 10;
const TIER_RANK: Record<string, number> = { haiku: 0, sonnet: 1, opus: 2 };

/** Derive a tier rank (0 = cheapest) from a model name/tier string, or null if unknown. */
function tierRankOf(model: string | null | undefined): number | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (m.includes('haiku')) return TIER_RANK.haiku;
  if (m.includes('sonnet')) return TIER_RANK.sonnet;
  if (m.includes('opus')) return TIER_RANK.opus;
  return null;
}

/**
 * Normalized cost-fit term in [-COST_FIT_WEIGHT, +COST_FIT_WEIGHT]. Rewards an
 * agent whose model tier matches the recommended tier; lightly penalizes a
 * costlier-than-recommended tier, more heavily on low-complexity tasks. Returns
 * 0 (neutral) when either model tier is unknown or the agent is cheaper than
 * recommended (possibly underpowered, but not a cost concern).
 */
function costFitScore(
  agentModel: string | null | undefined,
  recommendedModel: string | null | undefined,
  complexity: string | null | undefined,
): number {
  const agentRank = tierRankOf(agentModel);
  const recRank = tierRankOf(recommendedModel);
  if (agentRank === null || recRank === null) return 0;
  if (agentRank === recRank) return COST_FIT_WEIGHT; // exact tier match — full bonus
  if (agentRank > recRank) {
    const steps = agentRank - recRank;
    const perStep = complexity === 'low' ? COST_FIT_WEIGHT : COST_FIT_WEIGHT * 0.4;
    return -Math.min(COST_FIT_WEIGHT, steps * perStep);
  }
  return 0; // cheaper than recommended — neutral
}

// ── MCP Server ──────────────────────────────────────────────────────────────

export interface McpServerDeps {
  lockManager: LockManager;
  agentStateManager: AgentStateManager;
  fileActivityTracker: FileActivityTracker;
  planBoardManager: PlanBoardManager;
  messageQueue: MessageQueue;
  roleManager: RoleManager;
  agentProfiler: AgentProfiler;
  sharedKnowledge: SharedKnowledgeStore;
  getMetrics?: (agentId: string) => AgentMetrics | undefined;
  spawnRegistry?: SpawnRegistry;
  sessionStore?: SessionStore;
  syncSkills?: (agentType: string) => Promise<{ synced: boolean; path?: string; error?: string }>;
  heartbeatManager?: HeartbeatManager;
  worktreeManager?: WorktreeManager;
  budgetManager?: BudgetManager;
  showBudgetRequest?: (planId: string, currentLimit: number, requestedAmount: number, reason: string) => Promise<boolean>;
  traceStore?: TraceStore;
  workspaceRoot?: string;
  /** Open folders of all windows. Absent where there is only this editor window. */
  folders?: () => string[];
  /** Whether one window has both projects open. Absent where there is only this editor window. */
  sameWorkspace?: (rootA: string, rootB: string) => boolean;
  /** Asks the user before a verify command runs. Without it none runs. */
  permitVerify?: (question: VerifyQuestion) => Promise<VerifyPermit>;
  modelTierManager?: ModelTierManager;
  tokenAnalyzer?: TokenAnalyzer;
  fileReadCache?: FileReadCache;
  eventSearch?: { search: (query: string, opts?: EventSearchOptions) => unknown[] } & Partial<Pick<EventSearchEngine, 'workspaces' | 'searchWorkspaces'>>;
  projectGraphLifecycle?: ProjectGraphLifecycle;
  projectGraphScanner?: ProjectGraphScanner;
  scanRegistry?: ScanRegistry;
  isAgentExtractionEnabled?: () => boolean;
  /** Callback to inject events into the main event pipeline (for synthetic terminate, etc.). */
  onEvent?: (event: AgentEvent) => void;
  /** Lifecycle-owned purge: terminates dead stale/lost agents, all or those of `among`, and returns their ids. */
  purgeStaleAgents?: (among?: string[]) => string[];
  /** Fired after a plan is loaded/merged/rebound from a real file, so the host can watch it. */
  onPlanLoaded?: (planId: string, absPath: string) => void;
  /** Fired after a plan is archived or deleted, so the host can stop watching it. */
  onPlanClosed?: (planId: string) => void;
}

/**
 * Reads workspace knowledge only. Undefined would also read the store's shared
 * bucket of entries written without a plan, which may come from any project.
 */
export const NO_PLAN_ID = '';

const NO_GRAPHS = 'Project graph scanner not available. It needs the setting eventHorizon.persistence.enabled.';
const noGraph = (root: string): string => `No project graph yet for ${root}. Invoke /eh:optimize-context to build one.`;

/** What an agent receives of the shared knowledge without naming a project or plan. */
export interface KnowledgeScopeOfAgent {
  /** Null if it is unknown. */
  project: string | null;
  planId: string;
}

/** Of which projects a tool returns results. */
interface ReadScope {
  /** Folder that relative paths count from. */
  base: string | null;
  /** Whether a working folder belongs to it. Without a folder the project is unknown. */
  includes(folder: string | null | undefined): Promise<boolean>;
  /** What to tell the agent about results from these folders. Empty if it has asked for one project. */
  leftOut(folders: Iterable<string | null | undefined>): Promise<{ note?: string }>;
}

const MAX_PROJECTS_NAMED = 3;

/** An integer from a tool call between `min` and `max`, else `fallback`. */
function countArg(value: unknown, fallback: number, max: number, min = 1): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), min), max) : fallback;
}

/** What a tool call would change. */
interface ChangeTarget {
  /** Empty if no project is known. */
  roots: string[];
  plan?: PlanBoard;
  /** The agent that started the worker. */
  startedBy?: string;
}

/** `plan_id` of a tool call; an empty one counts as missing. */
function planIdArg(args: Record<string, unknown>): string | undefined {
  const id = args.plan_id;
  return id === undefined || id === null || id === '' ? undefined : String(id);
}

function uniqueRoots(roots: Array<string | null | undefined>): string[] {
  return [...new Map(roots.flatMap((root) => (root ? [[pathKey(root), root] as const] : []))).values()];
}

export class McpServer {
  private deps: McpServerDeps;

  constructor(deps: McpServerDeps) {
    this.deps = deps;
  }

  private openFolders(): string[] {
    return this.deps.folders?.() ?? (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  }

  /** The folder to assume where none is known; none when it could be one of several projects. */
  private defaultRoot(): string | undefined {
    const folders = this.deps.folders?.();
    if (!folders) return this.deps.workspaceRoot;
    return folders.length === 1 ? folders[0] : undefined;
  }

  /** Wire the event search engine after the DB is initialized (called from extension.ts). */
  setEventSearch(eventSearch: McpServerDeps['eventSearch']): void {
    this.deps.eventSearch = eventSearch;
  }

  /** The project graphs, which the graph tools use. */
  setProjectGraph(lifecycle: ProjectGraphLifecycle, scanner: ProjectGraphScanner): void {
    this.deps.projectGraphLifecycle = lifecycle;
    this.deps.projectGraphScanner = scanner;
  }

  /**
   * The project that a tool call means, and the folder that relative paths
   * count from: an explicit `cwd`, else that of the agent, else the only
   * open project. Takes the agent ID as given, like `defaultPlanFor`.
   */
  private async projectFor(args: Record<string, unknown>): Promise<{ root: string; cwd: string } | { error: string }> {
    const folders = this.openFolders();
    const given = typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined;
    const cwd = given ?? this.deps.agentStateManager.getAgent(String(args.agent_id ?? ''))?.cwd;
    const root = cwd ? await resolveProjectRoot(cwd, folders) : null;
    if (cwd && root) return { root, cwd };
    if (given) return { error: `cwd is not an absolute path of a project folder: ${given}` };

    const open = await this.openProjects();
    if (open.length === 1) return { root: open[0], cwd: open[0] };
    return {
      error: open.length === 0
        ? 'No project folder is open. Pass cwd with the absolute path of your project folder.'
        : `${open.length} projects are open (${open.join(', ')}). Pass cwd with the absolute path of your project folder.`,
    };
  }

  private async openProjects(): Promise<string[]> {
    const folders = this.openFolders();
    const roots = await Promise.all(folders.map((folder) => resolveProjectRoot(folder, folders)));
    return uniqueRoots(roots);
  }

  /** The project to which a tool call writes knowledge: that of the agent, whatever the call says, if it is known. */
  private async projectToWrite(args: Record<string, unknown>): Promise<{ root: string } | { error: string }> {
    const cwd = this.deps.agentStateManager.getAgent(String(args.agent_id))?.cwd;
    const own = cwd ? await resolveProjectRoot(cwd, this.openFolders()) : null;
    return own ? { root: own } : this.projectFor(args);
  }

  /** What the agent receives when it names no plan. `cwd` is the folder that it reports with a call. */
  async knowledgeScopeOf(agentId: string, cwd?: unknown): Promise<KnowledgeScopeOfAgent> {
    const found = await this.projectFor({ agent_id: agentId, cwd });
    const project = 'error' in found ? null : found.root;
    const plan = await this.defaultPlanFor(agentId);
    // The only active plan is the default of an agent without a folder, whatever project it has.
    const isOwn = !plan?.projectRoot || (project !== null && sameRoot(plan.projectRoot, project));
    const own = isOwn ? plan : this.deps.planBoardManager.getDefaultPlan(agentId, project);
    return { project, planId: own?.id ?? NO_PLAN_ID };
  }

  // ── Access between projects ──

  /** The project of the calling agent. `cwd` is only a claim, so it counts where the agent's folder tells none. */
  private async namedProject(args: Record<string, unknown>): Promise<{ root: string; cwd: string } | null> {
    for (const cwd of [this.deps.agentStateManager.getAgent(String(args.agent_id ?? ''))?.cwd, args.cwd]) {
      if (typeof cwd !== 'string' || cwd === '') continue;
      const root = await resolveFormerRoot(cwd, this.openFolders());
      if (root) return { root, cwd };
    }
    return null;
  }

  /** The open projects, or without an open folder those of the plans and agents. */
  private async knownProjects(): Promise<string[]> {
    const open = await this.openProjects();
    if (open.length > 0) return open;
    const plans = this.deps.planBoardManager.getAllPlans().filter((p) => p.status !== 'archived').map((p) => p.projectRoot);
    const agents = this.deps.agentStateManager.getAllAgents().map(({ id }) => this.namedProject({ agent_id: id }));
    return uniqueRoots([...plans, ...(await Promise.all(agents)).map((project) => project?.root)]);
  }

  /** The project of the calling agent. An agent of unknown origin belongs to the only project. */
  private async callerRoot(args: Record<string, unknown>): Promise<string | null> {
    const named = await this.namedProject(args);
    if (named) return named.root;
    const known = await this.knownProjects();
    return known.length === 1 ? known[0] : null;
  }

  private async sameWorkspace(a: string | null, b: string | null): Promise<boolean> {
    // What is of unknown origin can only belong to another workspace if there are several projects.
    if (!a || !b) return (await this.knownProjects()).length <= 1;
    if (this.deps.sameWorkspace) {
      if (this.deps.sameWorkspace(a, b)) return true;
    } else {
      const window = new WindowRegistry();
      window.set({ windowId: '', editorName: '', extensionVersion: '', folders: this.openFolders() });
      if (window.sameWorkspace(a, b)) return true;
    }
    // An open subfolder is a project of its own, but not another workspace than its repository.
    if (!isInside(a, b) && !isInside(b, a)) return false;
    const [repoA, repoB] = await Promise.all([resolveProjectRoot(a, []), resolveProjectRoot(b, [])]);
    return repoA !== null && repoB !== null && sameRoot(repoA, repoB);
  }

  /**
   * Whose results the caller gets of a tool that could return those of all
   * projects: its own workspace, or only the project that the call names.
   */
  private async readScope(args: Record<string, unknown>): Promise<ReadScope | { error: string }> {
    const wanted = typeof args.project === 'string' ? args.project.trim() : '';
    let root: string | null;
    let base: string | null;
    if (wanted) {
      const named = await this.findProject(wanted);
      if ('error' in named) return named;
      root = base = named.root;
    } else {
      const own = typeof args.cwd === 'string' && args.cwd !== '' ? await this.projectFor(args) : await this.namedProject(args);
      if (own && 'error' in own) return own;
      root = own?.root ?? await this.callerRoot(args);
      base = own?.cwd ?? root;
      if (!root && (await this.knownProjects()).length > 1) {
        return { error: 'Several projects are known, but not yours. Pass cwd with the absolute path of your project folder, or the name of a project.' };
      }
    }

    const roots = new Map<string, Promise<string>>();
    const rootOf = (folder: string): Promise<string> => {
      let found = roots.get(folder);
      // A folder that is gone or too wide to be a project belongs to no other one.
      if (!found) roots.set(folder, found = resolveFormerRoot(folder, this.openFolders()).then((r) => r ?? path.resolve(folder)));
      return found;
    };
    const checks = new Map<string, Promise<boolean>>();
    const check = async (folder: string | null): Promise<boolean> => {
      const other = folder === null ? null : await rootOf(folder);
      if (!wanted) return this.sameWorkspace(root, other);
      return other !== null && (sameRoot(root!, other) || isInside(root!, other));
    };
    return {
      base,
      includes: (folder) => {
        const key = folder || '';
        let result = checks.get(key);
        if (!result) checks.set(key, result = check(folder || null));
        return result;
      },
      leftOut: async (folders) => {
        if (wanted) return {};
        const all = [...new Set(folders)];
        const projects = uniqueRoots(await Promise.all(all.map((folder) => (folder ? rootOf(folder) : null))));
        if (projects.length === 0) return all.length > 0 ? { note: 'Results without a known project are left out.' } : {};
        const more = projects.length - MAX_PROJECTS_NAMED;
        const names = `${projects.slice(0, MAX_PROJECTS_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
        return { note: `Results of other projects are left out: ${names}. Pass project to read one.` };
      },
    };
  }

  /** True when the agent orchestrates the plan, or was started for it or given a task in it by its orchestrator. */
  private isAssigned(agentId: string, target: ChangeTarget): boolean {
    if (!agentId) return false;
    if (target.startedBy === agentId) return true;
    const { planBoardManager, spawnRegistry } = this.deps;
    const plans = target.plan ? [target.plan] : planBoardManager.getAllPlans()
      .filter((p) => p.status === 'active' && target.roots.some((root) => p.projectRoot && sameRoot(root, p.projectRoot)));
    // A link that is only a guess gives no rights.
    const worker = spawnRegistry?.findRecord(agentId, true);
    return plans.some(({ id, orchestratorAgentId, tasks }) => orchestratorAgentId === agentId
      // Agents of other workspaces cannot claim a task, so the orchestrator gave it to them.
      || tasks.some((task) => task.assignee === agentId)
      || (!!worker && (worker.planId === id || (!!orchestratorAgentId && worker.spawnedBy === orchestratorAgentId))));
  }

  private async accessTo(target: ChangeTarget, args: Record<string, unknown>): Promise<Access> {
    const agentRoot = await this.callerRoot(args);
    const assigned = this.isAssigned(String(args.agent_id ?? ''), target);
    for (const targetRoot of target.roots.length > 0 ? target.roots : [null]) {
      const sameWorkspace = await this.sameWorkspace(agentRoot, targetRoot);
      if (checkAccess({ agentRoot, targetRoot, sameWorkspace, assigned }) === 'change') return 'change';
    }
    return 'read';
  }

  private async planTarget(plan: PlanBoard): Promise<ChangeTarget> {
    // Other folders may be open than when the plan was loaded, so the place of its file counts as well.
    const ofFile = path.isAbsolute(plan.sourceFile) ? await resolveFormerRoot(path.dirname(plan.sourceFile), this.openFolders()) : null;
    const roots = uniqueRoots([plan.projectRoot, ofFile]);
    if (roots.length > 0) return { plan, roots };
    // The plan can have been loaded before its orchestrator had reported a folder.
    const ofOrchestrator = await this.namedProject({ agent_id: plan.orchestratorAgentId });
    return { plan, roots: uniqueRoots([ofOrchestrator?.root]) };
  }

  private async folderTarget(folder: unknown): Promise<ChangeTarget[]> {
    const root = typeof folder === 'string' ? await resolveFormerRoot(folder, this.openFolders()) : null;
    return root ? [{ roots: [root] }] : [];
  }

  private async workerTarget({ cwd, planId, spawnedBy: startedBy }: SpawnedAgentInfo): Promise<ChangeTarget> {
    const plan = planId ? this.deps.planBoardManager.getPlan(planId) : null;
    const [target = { roots: [] }] = plan ? [await this.planTarget(plan)] : await this.folderTarget(cwd);
    return { ...target, startedBy };
  }

  /** What a tool with the access `change` would change. Empty where the tool itself reports what is missing. */
  private async targetsOf(name: string, args: Record<string, unknown>): Promise<ChangeTarget[]> {
    const { agentStateManager, planBoardManager, spawnRegistry, worktreeManager } = this.deps;
    const agentId = String(args.agent_id ?? '');
    const planTargets = async (plan: PlanBoard | null): Promise<ChangeTarget[]> => (plan ? [await this.planTarget(plan)] : []);

    switch (name) {
      case 'eh_claim_task':
      case 'eh_update_task':
      case 'eh_verify_task':
      case 'eh_retry_task':
      case 'eh_cancel_task':
      case 'eh_reassign_task':
      case 'eh_auto_assign':
      case 'eh_archive_plan':
      case 'eh_delete_plan':
      case 'eh_request_budget_increase':
        return planTargets(await this.planFor(agentId, planIdArg(args)));

      case 'eh_claim_orchestrator': {
        const targets = await planTargets(await this.planFor(agentId, planIdArg(args)));
        // Nobody else could ever take over a plan without a project and an orchestrator.
        return targets.filter(({ roots, plan }) => roots.length > 0 || plan?.orchestratorAgentId);
      }

      case 'eh_load_plan': {
        const file = await this.planFile(args);
        if (!file || 'error' in file) return [];
        const inline = await planTargets(planBoardManager.getAllPlans().find((p) => p.id === args.plan_id && p.sourceFile === 'inline') ?? null);
        const source = normalizeSourceFile(file.absPath);
        const loaded = planBoardManager.getAllPlans()
          .find((p) => p.status !== 'archived' && normalizeSourceFile(p.sourceFile) === source);
        const ofFile = loaded ? await planTargets(loaded) : file.planRoot ? [{ roots: [file.planRoot] }] : [];
        return [...inline, ...ofFile];
      }

      case 'eh_write_shared':
      case 'eh_delete_shared':
        // Workspace entries are always those of the agent's own project.
        return args.scope === 'workspace' ? [] : planTargets(await this.planFor(agentId, planIdArg(args)));

      case 'eh_spawn_agent': {
        const caller = await this.actingAgent(args);
        const plan = await this.planFor(caller, planIdArg(args));
        const folder = await this.workerFolder(args.cwd as string | undefined, agentStateManager.getAgent(caller)?.cwd, plan);
        return [...await planTargets(plan), ...('error' in folder ? [] : await this.folderTarget(folder.cwd))];
      }

      case 'eh_stop_agent': {
        const targetId = args.target_agent_id as string;
        const agent = agentStateManager.getAgent(targetId);
        const spawnId = spawnRegistry?.findSpawnId(targetId, { type: agent?.type, cwd: agent?.cwd });
        const worker = spawnId ? spawnRegistry!.getSpawnedAgent(spawnId) : undefined;
        return worker ? [await this.workerTarget(worker)] : this.folderTarget(agent?.cwd);
      }

      case 'eh_stop_all_workers':
      case 'eh_purge_stale_agents': {
        // These choose only what the agent may change, so they need nothing but a known agent.
        const plan = planBoardManager.getDefaultPlan(agentId, null);
        return plan ? planTargets(plan) : [{ roots: uniqueRoots([await this.callerRoot(args)]) }];
      }

      case 'eh_create_worktree':
        return this.folderTarget(args.cwd);

      case 'eh_remove_worktree': {
        const worktree = worktreeManager?.getForTask(args.target_agent_id as string, args.task_id as string);
        const plan = worktree?.planId ? planBoardManager.getPlan(worktree.planId) : null;
        return [...await this.folderTarget(args.cwd), ...(plan ? await planTargets(plan) : await this.folderTarget(worktree?.path))];
      }

      case 'eh_build_graph':
      case 'eh_extract_concepts':
      case 'eh_rescan_files': {
        const project = await this.projectFor(args);
        return 'error' in project ? [] : [{ roots: [project.root] }];
      }

      default:
        throw new Error(`No access rule for tool: ${name}`);
    }
  }

  /** The answer to an agent that may not do what it asks for, or null. */
  private async refusal(name: string, args: Record<string, unknown>): Promise<{ error: string; access: Access } | null> {
    if (TOOL_ACCESS[name] === 'read' || TOOL_ACCESS[name] === 'open') return null;
    for (const target of await this.targetsOf(name, args)) {
      const access = await this.accessTo(target, args);
      if (access === 'change') continue;
      const error = readOnlyError({
        agentRoot: await this.callerRoot(args),
        isAgentKnown: (await this.namedProject(args)) !== null,
        targetRoot: target.roots[0] ?? null,
        plan: target.plan,
      });
      return { error, access };
    }
    return null;
  }

  /** Like `resolveAgentId`, but never an agent of another workspace, whose rights the caller would get. */
  private async actingAgent(args: Record<string, unknown>): Promise<string> {
    const given = args.agent_id as string;
    const resolved = this.resolveAgentId(given);
    if (resolved === given) return given;
    const [caller, other] = await Promise.all([this.callerRoot(args), this.callerRoot({ agent_id: resolved })]);
    return (await this.sameWorkspace(caller, other)) ? resolved : given;
  }

  /** The plan file that `eh_load_plan` means and the project it belongs to. Null without a path. */
  private async planFile(
    args: Record<string, unknown>,
  ): Promise<{ absPath: string; planRoot: string | null } | { error: string } | null> {
    const rawPath = typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path : undefined;
    if (!rawPath) return null;
    const folders = this.openFolders();
    const project = await this.namedProject(args);
    const resolved = await resolvePlanPath(rawPath, folders, project ? { cwd: project.cwd, projectRoot: project.root } : undefined);
    if (!resolved.ok) return { error: resolved.error };
    const { absPath } = resolved;
    // A file in another open folder belongs to that folder's project, not to the loader's.
    const planRoot = project && isInside(project.root, absPath)
      ? project.root
      : await resolveProjectRoot(path.dirname(absPath), folders);
    return { absPath, planRoot };
  }

  /** A project by its path or by the name of its folder. */
  private async findProject(wanted: string): Promise<{ root: string } | { error: string }> {
    const { sharedKnowledge, planBoardManager } = this.deps;
    const known = uniqueRoots([
      ...await this.openProjects(),
      ...sharedKnowledge.getAllEntries(NO_PLAN_ID).workspace.map((e) => e.projectRoot),
      ...planBoardManager.getAllPlans().map((p) => p.projectRoot),
    ]);
    if (path.isAbsolute(wanted)) {
      // A folder that was a project while it was open can be part of another one now.
      const root = known.find((r) => sameRoot(r, wanted)) ?? await resolveProjectRoot(wanted, this.openFolders());
      return { root: root ?? path.resolve(wanted) };
    }
    const found = known.filter((root) => path.basename(root).toLowerCase() === wanted.toLowerCase());
    if (found.length === 1) return { root: found[0] };
    return {
      error: found.length === 0
        ? `Unknown project: ${wanted}. Known projects: ${known.join(', ') || 'none'}`
        : `Several projects have the name ${wanted}. Pass the path of one: ${found.join(', ')}`,
    };
  }

  /** The graph that a tool call means, ready to read, or what to tell the agent. */
  private async graphFor(args: Record<string, unknown>) {
    const project = await this.projectFor(args);
    if ('error' in project) return project;
    const store = await this.deps.projectGraphLifecycle?.attachIfExists(project.root);
    return store ? { ...project, store } : { error: noGraph(project.root) };
  }

  setOnEvent(onEvent: (event: AgentEvent) => void): void {
    this.deps.onEvent = onEvent;
  }

  setPurgeStaleAgents(purgeStaleAgents: (among?: string[]) => string[]): void {
    this.deps.purgeStaleAgents = purgeStaleAgents;
  }

  /**
   * Resolve an agent_id from an MCP tool call to a known agent in AgentStateManager.
   *
   * MCP tools ask the AI model to supply `agent_id`, but hook-connected agents
   * (not spawned by EH) don't know their own session_id. The model typically
   * guesses something like "claude-code" or a random string. This helper:
   *   1. Returns the ID as-is if it matches a known agent.
   *   2. Tries to find a known agent whose ID starts with the given prefix
   *      (e.g. "claude" matches "claude-code-abc123").
   *   3. Falls back to the original ID if no match.
   */
  private resolveAgentId(rawId: string): string {
    // Exact match
    if (this.deps.agentStateManager.getAgent(rawId)) return rawId;

    // Prefix / substring match — pick the most recently active agent
    const agents = this.deps.agentStateManager.getAllAgents();
    const lower = rawId.toLowerCase().replace(/[-_\s]/g, '');

    // Try prefix match on agent ID or type
    const candidates = agents.filter((a) => {
      const idNorm = a.id.toLowerCase().replace(/[-_\s]/g, '');
      const typeNorm = a.type.toLowerCase().replace(/[-_\s]/g, '');
      return idNorm.startsWith(lower) || typeNorm.startsWith(lower) || lower.startsWith(typeNorm);
    });

    if (candidates.length === 1) return candidates[0].id;
    if (candidates.length > 1) {
      // Multiple matches — prefer the one with a heartbeat
      const hb = this.deps.heartbeatManager;
      if (hb) {
        const alive = candidates.filter((a) => hb.getStatus(a.id) === 'alive');
        if (alive.length === 1) return alive[0].id;
      }
      // Just pick the first one
      return candidates[0].id;
    }

    return rawId; // No match — return as-is
  }

  /**
   * The plan an agent means when it names none. Takes the agent ID as given:
   * the guess of `resolveAgentId` may be an agent of another project.
   */
  async defaultPlanFor(agentId: string): Promise<PlanBoard | null> {
    const { agentStateManager, planBoardManager } = this.deps;
    const own = planBoardManager.getDefaultPlan(agentId, null);
    if (own) return own;
    const cwd = agentStateManager.getAgent(agentId)?.cwd;
    if (cwd) {
      const root = await resolveProjectRoot(cwd, this.openFolders());
      return planBoardManager.getDefaultPlan(agentId, root);
    }
    // The first tool call can arrive before any hook event has reported a cwd.
    const active = planBoardManager.getAllPlans().filter((p) => p.status === 'active');
    return active.length === 1 ? active[0] : null;
  }

  /** The named plan, whatever its project, else the agent's default plan. */
  private async planFor(agentId: string, planId?: string): Promise<PlanBoard | null> {
    return planId ? this.deps.planBoardManager.getPlan(planId) : this.defaultPlanFor(agentId);
  }

  /** Error fields for a call whose plan could not be found. */
  private noPlan(planId?: string): { error: string; plans?: Array<{ plan_id: string; name: string; project: string | null }> } {
    if (planId) return { error: `Plan not found: ${planId}` };
    const plans = this.deps.planBoardManager.getAllPlans()
      .filter((p) => p.status !== 'archived')
      .map((p) => ({ plan_id: p.id, name: p.name, project: p.projectRoot }));
    return {
      error: plans.length > 0
        ? 'You have no default plan; pass the plan_id of one of the available plans.'
        : 'No plan loaded. Use eh_load_plan first.',
      plans,
    };
  }

  /**
   * True when the agent orchestrates any plan. `isOrchestrator` also promotes
   * the caller on the only active plan; here that plan must be the caller's,
   * and one that it may change.
   */
  private async mayOrchestrate(agentId: string, plan: PlanBoard | null, args: Record<string, unknown>): Promise<boolean> {
    const { planBoardManager } = this.deps;
    if (planBoardManager.getAllOrchestratorAgentIds().has(agentId)) return true;
    const active = planBoardManager.getAllPlans().filter((p) => p.status === 'active');
    return plan !== null && active.length === 1 && active[0].id === plan.id
      && (await this.accessTo(await this.planTarget(plan), args)) === 'change'
      && planBoardManager.isOrchestrator(agentId, plan.id);
  }

  /**
   * Links a session to the spawned worker it probably is, so that it can be
   * stopped and its tasks released. The plan for which the worker was started
   * counts only if the session names its task. An orchestrator is not taken for
   * a worker.
   */
  private linkWorker(agentId: string, planId?: string, taskId?: string): void {
    if (this.deps.planBoardManager.getAllOrchestratorAgentIds().has(agentId)) return;
    const agent = this.deps.agentStateManager.getAgent(agentId);
    this.deps.spawnRegistry?.linkSession(agentId, { type: agent?.type, cwd: agent?.cwd, planId, taskId });
  }

  /** Folder of a new worker. Without `given` it is in the project of the plan, or else in that of the caller. */
  private async workerFolder(
    given: string | undefined,
    callerCwd: string | undefined,
    plan: PlanBoard | null,
  ): Promise<{ cwd: string | undefined } | { error: string }> {
    if (given && path.isAbsolute(given)) return { cwd: given };
    const folders = this.openFolders();
    const callerRoot = callerCwd ? await resolveProjectRoot(callerCwd, folders) : null;
    const planRoot = plan?.projectRoot;
    const own = callerRoot && (!planRoot || sameRoot(callerRoot, planRoot)) ? callerCwd : undefined;
    const base = own ?? planRoot ?? this.defaultRoot();
    if (base) return { cwd: given ? path.resolve(base, given) : base };
    if (!given && folders.length <= 1) return { cwd: folders[0] };
    return { error: 'The project of the worker is not known. Pass cwd with the absolute path of its folder.' };
  }

  /** IDs of the workers that an orchestrator started or that belong to its plans or project. */
  private async workersOf(agentId: string, registry: SpawnRegistry, args: Record<string, unknown>): Promise<string[]> {
    const { agentStateManager, planBoardManager } = this.deps;
    const folders = this.openFolders();
    const rootOf = async (cwd: string | undefined): Promise<string | null> => (cwd ? resolveProjectRoot(cwd, folders) : null);
    const own = (await rootOf(agentStateManager.getAgent(agentId)?.cwd)) ?? (await this.defaultPlanFor(agentId))?.projectRoot ?? this.defaultRoot();
    const ids: string[] = [];
    for (const [id, worker] of registry.getSpawnedAgents()) {
      const { cwd, planId, spawnedBy } = worker;
      const root = await rootOf(cwd);
      const isOwn = spawnedBy === agentId
        || (!!planId && planBoardManager.getPlan(planId)?.orchestratorAgentId === agentId)
        || (!!own && !!root && sameRoot(own, root));
      if (isOwn && (await this.accessTo(await this.workerTarget(worker), args)) === 'change') ids.push(id);
    }
    return ids;
  }

  /**
   * Resolve a message recipient to a session ID plus a stable alias.
   *
   * Senders are given a session ID by whoever they are talking to, but session
   * IDs die with the session. Every message therefore carries an alias
   * (workspace + agent name) so a restarted recipient still collects its mail.
   * The raw target may be a session ID, an alias, or a bare agent name.
   */
  private resolveRecipient(
    rawTarget: string,
    senderAgentId: string,
  ): { agentId: string; alias: string | null; warning?: string; error?: string } {
    const { agentStateManager, messageQueue } = this.deps;
    const agents = agentStateManager.getAllAgents();
    const wanted = rawTarget.trim().toLowerCase();

    // Prefer a handle when the recipient holds one: it is the only address
    // that still works after the recipient restarts.
    const routeFor = (agentId: string) =>
      messageQueue.getHandleRoute(agentId) ?? messageQueue.getAlias(agentId);

    // 1. Exact session ID.
    const exact = agents.find((a) => a.id === rawTarget);
    if (exact) return { agentId: exact.id, alias: routeFor(exact.id) };

    // 2. A full route, or an alias. Both are unique, so a match is exact.
    const senderCwd = agentStateManager.getAgent(senderAgentId)?.cwd ?? null;
    const directOwner = messageQueue.getRouteOwner(wanted);
    if (directOwner) return { agentId: directOwner, alias: wanted };

    // 3. A bare handle. Prefer one claimed in the sender's own project, then
    //    fall back to any project — messaging is cross-project by design, and
    //    the sender usually has no idea where the recipient claimed its name.
    const bare = wanted.replace(/^@/, '');
    const localRoute = buildHandleRoute(senderCwd, bare);
    const localOwner = messageQueue.getRouteOwner(localRoute);
    if (localOwner) return { agentId: localOwner, alias: localRoute };

    const holders = messageQueue.findHandleHolders(bare);
    if (holders.length === 1) {
      return { agentId: holders[0].agentId, alias: holders[0].route };
    }
    if (holders.length > 1) {
      return {
        agentId: rawTarget,
        alias: null,
        error: `Handle "${bare}" is claimed in ${holders.length} projects (${holders.map((h) => h.route).join(', ')}). `
          + 'Send to the full route or to a session ID.',
      };
    }

    // 4. Bare agent name. Runtimes report a constant name, so this usually
    //    matches several sessions — say so instead of picking one.
    const byName = agents.filter((a) => (a.name ?? '').trim().toLowerCase() === wanted);
    if (byName.length > 1) {
      const options = byName.map((a) => messageQueue.getAlias(a.id) ?? a.id);
      return {
        agentId: rawTarget,
        alias: null,
        error: `"${rawTarget}" is the runtime name shared by ${byName.length} running agents. `
          + `Address one of them directly: ${options.join(', ')}. `
          + 'eh_list_agents shows which is which.',
      };
    }
    if (byName.length === 1) {
      return { agentId: byName[0].id, alias: routeFor(byName[0].id) };
    }

    // 5. Unknown target — queue it against whatever route we already associate
    //    with this ID, so a reconnecting session still receives it.
    //
    // Name both possibilities instead of guessing between them — a session ID
    // and a handle are not reliably distinguishable by shape. The old wording,
    // "No running agent matches", described only the session-ID case, so an
    // unclaimed handle read as a routing failure and was repeatedly
    // misdiagnosed as one.
    const warning = `Nothing currently matches "${rawTarget}". `
      + `If that is a handle, no agent holds it right now — handles are claimed with eh_claim_handle `
      + `and exist only while Event Horizon knows that agent. If it is a session ID, that agent is not connected. `
      + `Call eh_list_agents to see current addresses. `
      + `The message is queued and will be delivered if "${rawTarget}" becomes reachable.`;

    return { agentId: rawTarget, alias: routeFor(rawTarget), warning };
  }

  /** Handle a JSON-RPC request and return a response. */
  async handleRequest(body: unknown): Promise<JsonRpcResponse> {
    const req = body as Partial<JsonRpcRequest>;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return this.error(req.id ?? null, -32600, 'Invalid JSON-RPC request');
    }

    switch (req.method) {
      case 'initialize':
        return this.handleInitialize(req);
      case 'tools/list':
        return this.handleToolsList(req);
      case 'tools/call':
        return this.handleToolsCall(req);
      default:
        return this.error(req.id ?? null, -32601, `Unknown method: ${req.method}`);
    }
  }

  private handleInitialize(req: Partial<JsonRpcRequest>): JsonRpcResponse {
    return this.success(req.id ?? null, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'Event Horizon', version: '2.0.0' },
    });
  }

  private handleToolsList(req: Partial<JsonRpcRequest>): JsonRpcResponse {
    return this.success(req.id ?? null, {
      tools: MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
  }

  private async handleToolsCall(req: Partial<JsonRpcRequest>): Promise<JsonRpcResponse> {
    const params = req.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (!params?.name) {
      return this.error(req.id ?? null, -32602, 'Missing tool name in params');
    }

    const toolName = params.name;
    const args = params.arguments ?? {};

    const toolDef = MCP_TOOLS.find((t) => t.name === toolName);
    if (!toolDef) {
      return this.error(req.id ?? null, -32602, `Unknown tool: ${toolName}`);
    }

    // Validate required params
    const required = (toolDef.inputSchema.required ?? []) as string[];
    for (const key of required) {
      if (args[key] === undefined || args[key] === null || args[key] === '') {
        return this.error(req.id ?? null, -32602, `Missing required parameter: ${key}`);
      }
    }

    try {
      const result = await this.executeTool(toolName, args);
      return this.success(req.id ?? null, {
        // Without indentation, which would cost the agent tokens.
        content: [{ type: 'text', text: JSON.stringify(result) }],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.error(req.id ?? null, -32000, msg);
    }
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { lockManager, agentStateManager, fileActivityTracker, planBoardManager, messageQueue } = this.deps;

    // First, because a worker may change the plan for which it was started. The
    // link also lets eh_stop_agent(sessionId) find the underlying process later.
    if (name === 'eh_claim_task') this.linkWorker(args.agent_id as string, planIdArg(args), args.task_id as string | undefined);
    const refusal = await this.refusal(name, args);
    if (refusal) return refusal;

    switch (name) {
      case 'eh_check_lock': {
        const filePath = args.file_path as string;
        const agentId = args.agent_id as string;
        const result = lockManager.query(filePath, agentId);
        return {
          locked: !result.allowed,
          ...(result.allowed ? {} : { owner: result.owner, ownerAgent: result.ownerAgent, reason: result.reason }),
        };
      }

      case 'eh_acquire_lock': {
        const filePath = args.file_path as string;
        const agentId = args.agent_id as string;
        const agentName = (args.agent_name as string) ?? agentId;
        const reason = args.reason as string | undefined;
        const result = lockManager.acquire(filePath, agentId, agentName, reason);
        return {
          acquired: result.allowed,
          ...(result.allowed ? {} : { owner: result.owner, ownerAgent: result.ownerAgent, reason: result.reason }),
        };
      }

      case 'eh_release_lock': {
        const filePath = args.file_path as string;
        const agentId = args.agent_id as string;
        lockManager.release(filePath, agentId);
        return { released: true };
      }

      case 'eh_list_agents': {
        const agents = agentStateManager.getAllAgents();
        const locks = lockManager.getActiveLocks();

        return {
          agents: agents.map((a) => {
            const alias = messageQueue.getAlias(a.id);
            const handle = messageQueue.getHandle(a.id);
            return {
              id: a.id,
              name: a.name,
              type: a.type,
              state: a.state,
              cwd: a.cwd ?? null,
              // `alias` is unique and readable but belongs to this session
              // only; `handle` is what the agent claimed and is the one address
              // that keeps working after it restarts.
              alias,
              handle,
              address: handle ?? alias ?? a.id,
              locks: locks.filter((l) => l.agentId === a.id).map((l) => ({
                file: l.path,
                reason: l.reason,
              })),
            };
          }),
        };
      }

      case 'eh_file_activity': {
        const scope = await this.readScope(args);
        if ('error' in scope) return scope;
        const filePath = typeof args.file_path === 'string' && args.file_path ? args.file_path : undefined;
        const since = typeof args.sinceMs === 'number' ? args.sinceMs : undefined;
        const files = filePath && scope.base ? [filePath, path.resolve(scope.base, filePath)] : filePath ? [filePath] : undefined;
        const own: FileActivityEntry[] = [];
        const foreign = new Set<string | undefined>();
        for (const entry of fileActivityTracker.query(files, since)) {
          const ofAgent = entry.cwd ?? agentStateManager.getAgent(entry.agentId)?.cwd;
          const ofFile = path.isAbsolute(entry.filePath) ? path.dirname(entry.filePath) : ofAgent;
          // Also what others do to the files of this workspace, and what its agents do elsewhere.
          if (await scope.includes(ofFile) || (ofAgent && await scope.includes(ofAgent))) own.push(entry);
          else foreign.add(ofFile);
        }
        const base = new AnswerBase(scope.base);
        const { rows, total } = fileRows(own, base, countArg(args.limit, since === undefined ? 20 : 100, 500));
        return { ...base.header(), entries: rows, ...(total > rows.length && { more: total - rows.length }), ...await scope.leftOut(foreign) };
      }

      case 'eh_wait_for_unlock': {
        const filePath = args.file_path as string;
        const agentId = args.agent_id as string;
        const agentName = (args.agent_name as string) ?? agentId;
        const timeoutSec = Math.min(typeof args.timeout_seconds === 'number' ? args.timeout_seconds : 30, 60);
        const result = await lockManager.waitForUnlock(filePath, agentId, agentName, timeoutSec * 1000);
        return {
          acquired: result.allowed,
          ...(result.allowed ? {} : { owner: result.owner, ownerAgent: result.ownerAgent, reason: result.reason }),
        };
      }

      // ── Plan coordination tools ────────────────────────────────────────────

      case 'eh_load_plan': {
        const content = typeof args.content === 'string' ? args.content : undefined;
        const agentId = args.agent_id as string;
        const rebindId = typeof args.plan_id === 'string' && args.plan_id ? args.plan_id : undefined;

        const file = await this.planFile(args);
        if (!file && !content) {
          throw new Error('Pass file_path (path to the plan .md inside your project). `content` is only a legacy fallback.');
        }

        let board: PlanBoard;
        let diff: MergeDiff | null = null;
        let applied = true;
        let absPath: string | null = null;

        if (file) {
          if ('error' in file) return { loaded: false, error: file.error };
          const { planRoot } = file;
          absPath = file.absPath;
          let markdown: string;
          try {
            markdown = await readPlanFile(absPath);
          } catch (err) {
            return { loaded: false, error: `Failed to read plan file: ${err instanceof Error ? err.message : String(err)}` };
          }

          const rebindTarget = rebindId ? planBoardManager.getPlan(rebindId) : null;
          if (rebindId && rebindTarget && rebindTarget.id === rebindId && rebindTarget.sourceFile === 'inline') {
            const res = planBoardManager.rebindPlan(rebindId, markdown, absPath, planRoot);
            if (!res.success || !res.board) return { loaded: false, error: res.error ?? 'Rebind failed' };
            board = res.board;
            diff = res.diff ?? null;
            applied = res.applied ?? true;
          } else {
            const res = planBoardManager.loadOrMergePlan(markdown, absPath, agentId, planRoot);
            board = res.board;
            diff = res.diff;
            applied = res.applied;
          }
        } else {
          board = planBoardManager.loadPlan(content!, 'inline', agentId, (await this.namedProject(args))?.root);
        }

        // Auto-assign orchestrator role to the agent that loaded the plan
        if (agentId) {
          const agent = this.deps.agentStateManager.getAgent(agentId);
          const agentType = agent?.type ?? null;
          try { this.deps.roleManager.assignRole('orchestrator', agentType, agentId); } catch { /* role may not exist */ }
        }

        const watching = absPath !== null && board.sourceFile !== 'inline';
        if (watching) {
          try { this.deps.onPlanLoaded?.(board.id, board.sourceFile); } catch { /* host callback failure must not fail the load */ }
        }

        const summary = queryPlan(board, { sinceRevision: Number.MAX_SAFE_INTEGER });
        return {
          loaded: applied,
          plan_id: board.id,
          name: board.name,
          revision: board.revision,
          taskCount: board.tasks.length,
          counts: summary.counts,
          ...(diff ? { merged: applied, diff } : {}),
          ...(!applied && diff ? {
            error: diff.duplicateIds.length > 0
              ? `Plan file has duplicate task IDs (${diff.duplicateIds.join(', ')}); live plan unchanged`
              : 'Too many task IDs changed at once (suspected renumbering); live plan unchanged. Never renumber task IDs.',
          } : {}),
          watching,
        };
      }

      case 'eh_get_plan': {
        const planId = planIdArg(args);
        const plan = await this.planFor(args.agent_id as string, planId);
        if (!plan) {
          const { error, ...rest } = this.noPlan(planId);
          return { loaded: false, message: error, ...rest };
        }
        const strArray = (v: unknown): string[] | undefined =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
        return { loaded: true, ...queryPlan(plan, {
          status: strArray(args.status) as TaskStatus[] | undefined,
          taskIds: strArray(args.task_ids),
          sinceRevision: typeof args.since_revision === 'number' ? args.since_revision : undefined,
          fields: strArray(args.fields) as PlanQueryField[] | undefined,
        }) };
      }

      case 'eh_get_task': {
        const planId = planIdArg(args);
        const taskId = args.task_id as string;
        const plan = await this.planFor(args.agent_id as string, planId);
        if (!plan) {
          return { found: false, ...this.noPlan(planId) };
        }
        const task = taskDetail(plan, taskId);
        if (!task) return { found: false, plan_id: plan.id, error: `Task not found: ${taskId}` };
        return { found: true, plan_id: plan.id, revision: plan.revision, task };
      }

      case 'eh_cancel_task': {
        const planId = planIdArg(args);
        const taskId = args.task_id as string;
        const agentId = args.agent_id as string;
        const reason = args.reason as string;
        const plan = await this.planFor(agentId, planId);
        if (!plan) return { success: false, ...this.noPlan(planId) };
        const result = planBoardManager.cancelTask(plan.id, taskId, agentId, reason);
        if (!result.success) return { success: false, error: result.error };
        return { success: true, status: result.status, assignee: result.assignee ?? null };
      }

      case 'eh_list_plans': {
        const plans = planBoardManager.getAllPlans();
        return {
          plans: plans.map((p) => ({
            plan_id: p.id,
            name: p.name,
            status: p.status,
            sourceFile: p.sourceFile,
            totalTasks: p.tasks.length,
            doneTasks: p.tasks.filter((t) => t.status === 'done').length,
            lastUpdatedAt: p.lastUpdatedAt,
          })),
          count: plans.length,
        };
      }

      case 'eh_claim_task': {
        let taskId = args.task_id as string | undefined;
        const agentId = args.agent_id as string;
        const agentName = (args.agent_name as string) ?? agentId;
        const agentType = args.agent_type as string | undefined;
        const planId = planIdArg(args);

        // Auto-select best task when task_id is empty/missing
        if (!taskId || taskId.trim() === '') {
          if (!agentType) {
            throw new Error('agent_type is required when task_id is omitted (for auto-selection)');
          }
          const plan = await this.planFor(agentId, planId);
          if (!plan) return { claimed: false, ...this.noPlan(planId) };

          const { roleManager: rm, agentProfiler: ap } = this.deps;
          const getMetrics = this.deps.getMetrics;

          const available = plan.tasks.filter((t) =>
            t.status === 'pending' && (!t.assignee || t.assignee === agentId),
          );

          if (available.length === 0) {
            return { claimed: false, error: 'No available tasks to claim' };
          }

          // Score each task (same algorithm as eh_recommend_task)
          const scored = available.map((task) => {
            let score = 0;
            const reasons: string[] = [];

            if (task.role) {
              const role = rm.getRole(task.role);
              const assignments = rm.getAllAssignments();
              const assignedType = assignments.find((a) => a.roleId === task.role)?.agentType;
              if (assignedType === agentType) {
                score += 40;
                reasons.push(`Role match: ${task.role}`);
              } else if (role) {
                const taskWords = `${task.title} ${task.description}`.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
                const roleWords = `${role.name} ${role.description}`.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
                const overlap = taskWords.filter((w) => roleWords.includes(w)).length;
                const kwScore = Math.min(overlap * 10, 40);
                score += kwScore;
                if (kwScore > 0) reasons.push(`Keyword match: ${kwScore}%`);
              }
            }

            const profile = ap.getProfile(agentType);
            const byRole = profile?.byRole as Record<string, { successRate?: number }> | undefined;
            if (byRole && task.role && byRole[task.role]) {
              const roleStats = byRole[task.role];
              const successScore = (roleStats.successRate ?? 0) * 30;
              score += successScore;
              if (successScore > 0) reasons.push(`Success rate: ${Math.round((roleStats.successRate ?? 0) * 100)}%`);
            }

            if (getMetrics) {
              const metrics = getMetrics(agentId);
              if (metrics) {
                const loadScore = (1 - metrics.load) * 20;
                score += loadScore;
              }
            }

            const dependentCount = plan.tasks.filter((t) => t.blockedBy.includes(task.id)).length;
            const depScore = Math.min(dependentCount * 5, 10);
            score += depScore;
            if (depScore > 0) reasons.push(`Blocks ${dependentCount} tasks`);

            return { task, score, reasons };
          });

          scored.sort((a, b) => b.score - a.score);
          const best = scored[0];
          taskId = best.task.id;

          const claimResult = planBoardManager.claimTask(taskId, agentId, agentName, plan.id);
          if (!claimResult.success) {
            return { claimed: false, error: claimResult.error, plan_id: claimResult.planId, task: claimResult.task ? { id: claimResult.task.id, status: claimResult.task.status, assignee: claimResult.task.assigneeName } : undefined };
          }
          return {
            claimed: true,
            auto_selected: true,
            plan_id: claimResult.planId,
            task: { id: claimResult.task!.id, title: claimResult.task!.title, status: claimResult.task!.status },
            recommendation: {
              score: Math.round(best.score),
              reasons: best.reasons,
            },
          };
        }

        const plan = await this.planFor(agentId, planId);
        if (!plan) return { claimed: false, ...this.noPlan(planId) };
        const result = planBoardManager.claimTask(taskId, agentId, agentName, plan.id);
        if (!result.success) {
          return { claimed: false, error: result.error, plan_id: result.planId, task: result.task ? { id: result.task.id, status: result.task.status, assignee: result.task.assigneeName } : undefined };
        }
        return { claimed: true, plan_id: result.planId, task: { id: result.task!.id, title: result.task!.title, status: result.task!.status } };
      }

      case 'eh_update_task': {
        const agentId = args.agent_id as string;
        const agentName = (args.agent_name as string) ?? agentId;
        const status = args.status as string;
        const note = args.note as string | undefined;
        const planId = planIdArg(args);

        const taskIds: string[] = Array.isArray(args.task_ids)
          ? args.task_ids.filter((x): x is string => typeof x === 'string' && x !== '')
          : typeof args.task_id === 'string' && args.task_id !== '' ? [args.task_id] : [];
        if (taskIds.length === 0) {
          throw new Error('Missing required parameter: task_id (or task_ids)');
        }

        const validStatuses = ['in_progress', 'done', 'failed', 'blocked', 'aborted'];
        if (!validStatuses.includes(status)) {
          throw new Error(`Invalid status: ${status}. Must be one of: ${validStatuses.join(', ')}`);
        }

        const plan = await this.planFor(agentId, planId);
        if (!plan) {
          const missing = this.noPlan(planId);
          return { updated: [], failed: taskIds.map((id) => ({ id, error: missing.error })), revision: 0, ...missing };
        }
        return planBoardManager.updateTasks(taskIds, agentId, status as TaskStatus, note, agentName, plan.id);
      }

      case 'eh_archive_plan': {
        const planId = args.plan_id as string;
        const result = planBoardManager.archivePlan(planId);
        if (!result.success) return { archived: false, error: result.error };
        try { this.deps.onPlanClosed?.(planId); } catch { /* host callback failure must not fail the archive */ }
        return { archived: true, plan_id: planId };
      }

      case 'eh_delete_plan': {
        const planId = args.plan_id as string;
        const result = planBoardManager.deletePlan(planId);
        if (!result.success) return { deleted: false, error: result.error };
        try { this.deps.onPlanClosed?.(planId); } catch { /* host callback failure must not fail the delete */ }
        return { deleted: true, plan_id: planId };
      }

      // ── Agent messaging tools ──────────────────────────────────────────────

      case 'eh_send_message': {
        const agentId = this.resolveAgentId(args.agent_id as string);
        const agentName = (args.agent_name as string) ?? agentId;
        const message = args.message as string;
        const rawTarget = (args.to_agent_id as string | undefined)
          ?? (args.to_agent_name as string | undefined);
        if (!rawTarget) {
          return { sent: false, error: 'Provide either to_agent_id or to_agent_name.' };
        }

        // Always 'peer': anything sent through this tool came from an agent, so
        // a caller passing agent_id="event-horizon" can't forge a system notice.
        if (rawTarget === '*') {
          const msg = messageQueue.send(agentId, agentName, '*', message, { kind: 'peer' });
          return { sent: true, messageId: msg.id, to: 'broadcast' };
        }

        const target = this.resolveRecipient(rawTarget, agentId);
        if (target.error) {
          return { sent: false, error: target.error };
        }
        const msg = messageQueue.send(agentId, agentName, target.agentId, message, {
          kind: 'peer',
          toAlias: target.alias,
        });
        return {
          sent: true,
          messageId: msg.id,
          to: target.agentId,
          to_alias: target.alias,
          resolved_from: target.agentId !== rawTarget ? rawTarget : undefined,
          warning: target.warning,
        };
      }

      case 'eh_claim_handle': {
        const agentId = this.resolveAgentId(args.agent_id as string);
        const cwd = agentStateManager.getAgent(agentId)?.cwd ?? this.defaultRoot() ?? null;
        // A handle is only blocked by an agent that is still running — the
        // replacement for a stopped agent takes the name back.
        const result = messageQueue.claimHandle(
          agentId, cwd, args.handle as string,
          (holder) => !!agentStateManager.getAgent(holder),
        );
        if (!result.ok) {
          return { claimed: false, error: result.error, held_by: result.heldBy };
        }
        return {
          claimed: true,
          handle: result.handle,
          route: result.route,
          note: 'Other agents can now reach you with eh_send_message(to_agent_id: "'
            + result.handle + '"). Re-claim this handle after a restart to keep the address.',
        };
      }

      case 'eh_get_messages': {
        const rawAgentId = args.agent_id as string;
        const agentId = this.resolveAgentId(rawAgentId);
        const kindArg = args.kind as string | undefined;
        const kind = kindArg === 'peer' || kindArg === 'system' ? kindArg : 'all';
        const limit = typeof args.limit === 'number'
          ? Math.max(1, Math.min(args.limit, 200))
          : undefined;

        const { messages, pending } = messageQueue.getUnread(agentId, {
          kind,
          fromAgentId: args.from_agent_id as string | undefined,
          excludeFrom: args.exclude_from as string | undefined,
          limit,
        });

        return {
          messages: messages.map((m) => ({
            id: m.id,
            from: m.fromAgentName,
            fromAgentId: m.fromAgentId,
            kind: m.kind,
            broadcast: m.toAgentId === '*',
            message: m.message,
            timestamp: m.timestamp,
          })),
          count: messages.length,
          pending,
          resolved_from: agentId !== rawAgentId ? rawAgentId : undefined,
        };
      }

      case 'eh_list_roles': {
        const { roleManager } = this.deps;
        return {
          roles: roleManager.getAllRoles(),
          assignments: roleManager.getAllAssignments(),
        };
      }

      case 'eh_assign_role': {
        const roleId = args.role_id as string;
        const agentType = args.agent_type as string;
        const { roleManager } = this.deps;
        try {
          roleManager.assignRole(roleId, agentType, null);
          return { assigned: true, role_id: roleId, agent_type: agentType };
        } catch (e) {
          return { assigned: false, error: (e as Error).message };
        }
      }

      case 'eh_get_agent_profile': {
        const agentType = args.agent_type as string;
        const { agentProfiler } = this.deps;
        const profile = agentProfiler.getProfile(agentType);
        if (!profile) return { error: 'No profile data for this agent type' };
        return profile;
      }

      case 'eh_recommend_agent': {
        const roleId = args.role_id as string;
        const { agentProfiler } = this.deps;
        return { recommendations: agentProfiler.recommendForRole(roleId) };
      }

      // ── Verification ──────────────────────────────────────────────────────

      case 'eh_verify_task': {
        const taskId = args.task_id as string;
        const planId = planIdArg(args);
        const plan = await this.planFor(args.agent_id as string, planId);
        if (!plan) {
          return { verified: false, ...this.noPlan(planId) };
        }
        const task = plan.tasks.find((t) => t.id === taskId);
        if (!task) {
          return { verified: false, error: `Task not found: ${taskId}` };
        }
        if (task.status !== 'done') {
          return { verified: false, error: `Task is not done (status: ${task.status}). Only done tasks can be verified.` };
        }
        if (!task.verifyCommand) {
          // No verify command — mark as passed by default
          planBoardManager.setVerification(plan.id, taskId, 'passed');
          return { verified: true, exitCode: 0, output: 'No verify command defined — auto-passed.', verificationStatus: 'passed' };
        }

        const command = task.verifyCommand;
        const cwd = plan.projectRoot ?? this.defaultRoot()
          ?? agentStateManager.getAgent(args.agent_id as string)?.cwd ?? process.cwd();
        const permit = await this.deps.permitVerify?.({ project: cwd, command, taskId })
          ?? { allowed: false, error: 'Event Horizon cannot ask the user about the verify command yet. Try again in a few seconds.' };
        if (!permit.allowed) return { verified: false, error: permit.error };
        // The plan can have changed while the question was open.
        const now = planBoardManager.getPlan(plan.id)?.tasks.find((t) => t.id === taskId);
        if (now?.status !== 'done' || now.verifyCommand !== command) {
          return { verified: false, error: 'The task changed while the user was asked about its verify command. Call eh_verify_task again.' };
        }
        try {
          const result = await runVerifyCommand(command, cwd);

          const mtm = this.deps.modelTierManager;
          if (result.exitCode === 0) {
            planBoardManager.setVerification(plan.id, taskId, 'passed');
            if (mtm && task.modelTier && task.role && task.complexity) {
              mtm.recordAttempt(task.modelTier, task.role, task.complexity, true, 0);
            }
            return { verified: true, exitCode: 0, output: result.output, verificationStatus: 'passed' };
          } else {
            const agentId = args.agent_id as string;
            planBoardManager.setVerification(plan.id, taskId, 'failed', {
              agentId,
              agentName: agentId,
              text: `Verification failed (exit ${result.exitCode}): ${result.output.slice(0, 500)}`,
            });
            if (mtm && task.modelTier && task.role && task.complexity) {
              mtm.recordAttempt(task.modelTier, task.role, task.complexity, false, 0);
            }
            return { verified: false, exitCode: result.exitCode, output: result.output, verificationStatus: 'failed' };
          }
        } catch (err) {
          planBoardManager.setVerification(plan.id, taskId, 'failed');
          return { verified: false, exitCode: -1, output: `Execution error: ${String(err)}`.slice(0, 2000), verificationStatus: 'failed' };
        }
      }

      // ── Phase 1: Retry, recommendations, shared knowledge ──────────────────

      case 'eh_retry_task': {
        const taskId = args.task_id as string;
        const planId = planIdArg(args);
        const plan = await this.planFor(args.agent_id as string, planId);
        if (!plan) return { retried: false, ...this.noPlan(planId) };
        let escalatedModel: string | null = null;
        const result = planBoardManager.retryTask(taskId, plan.id, (modelTier) => {
          escalatedModel = this.deps.modelTierManager?.getNextTier(modelTier) ?? null;
          return escalatedModel;
        });
        if (!result.success) {
          return { retried: false, error: result.error };
        }
        const task = result.task!;

        return {
          retried: true,
          plan_id: result.planId,
          task: { id: task.id, title: task.title, status: task.status, retryCount: task.retryCount, modelTier: task.modelTier },
          uncascaded: result.uncascaded,
          retryAfterMs: result.retryAfterMs,
          escalatedModel,
        };
      }

      case 'eh_recommend_task': {
        const agentId = args.agent_id as string;
        const agentType = args.agent_type as string;
        const planId = planIdArg(args);
        const plan = await this.planFor(agentId, planId);
        if (!plan) {
          return { recommendation: null, ...this.noPlan(planId) };
        }

        const { roleManager: rm, agentProfiler: ap } = this.deps;
        const getMetrics = this.deps.getMetrics;
        const mtm = this.deps.modelTierManager;
        const agentModel = this.deps.agentStateManager.getAgent(agentId)?.modelName ?? null;

        // Find available tasks (pending or blocked-but-unblocked)
        const available = plan.tasks.filter((t) =>
          t.status === 'pending' && (!t.assignee || t.assignee === agentId),
        );

        if (available.length === 0) {
          return { recommendation: null, message: 'No available tasks to claim' };
        }

        // Score each task
        const scored = available.map((task) => {
          let score = 0;
          const reasons: string[] = [];

          // 1. Role keyword match (40%)
          if (task.role) {
            const role = rm.getRole(task.role);
            const assignments = rm.getAllAssignments();
            const assignedType = assignments.find((a) => a.roleId === task.role)?.agentType;
            if (assignedType === agentType) {
              score += 40;
              reasons.push(`Role match: ${task.role}`);
            } else if (role) {
              // Keyword matching: check if task title/desc overlaps with role description
              const taskWords = `${task.title} ${task.description}`.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
              const roleWords = `${role.name} ${role.description}`.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
              const overlap = taskWords.filter((w) => roleWords.includes(w)).length;
              const kwScore = Math.min(overlap * 10, 40);
              score += kwScore;
              if (kwScore > 0) reasons.push(`Keyword match: ${kwScore}%`);
            }
          }

          // 2. Profiler success rate (30%)
          const profile = ap.getProfile(agentType);
          const byRole = profile?.byRole as Record<string, { successRate?: number }> | undefined;
          if (byRole && task.role && byRole[task.role]) {
            const roleStats = byRole[task.role];
            const successScore = (roleStats.successRate ?? 0) * 30;
            score += successScore;
            if (successScore > 0) reasons.push(`Success rate: ${Math.round((roleStats.successRate ?? 0) * 100)}%`);
          }

          // 3. Load preference (20% — prefer less busy agents)
          if (getMetrics) {
            const metrics = getMetrics(agentId);
            if (metrics) {
              const loadScore = (1 - metrics.load) * 20;
              score += loadScore;
            }
          }

          // 4. Dependency priority (10% — tasks blocking more downstream work)
          const dependentCount = plan.tasks.filter((t) => t.blockedBy.includes(task.id)).length;
          const depScore = Math.min(dependentCount * 5, 10);
          score += depScore;
          if (depScore > 0) reasons.push(`Blocks ${dependentCount} tasks`);

          // 5. Cost fit (additional factor — agent model tier vs the model
          //    recommended for this task's complexity)
          let recommendedModel: string | null = null;
          if (mtm && task.complexity) {
            recommendedModel = mtm.getRecommendedModel(task.complexity, task.role ?? '');
            const cf = costFitScore(agentModel, recommendedModel, task.complexity);
            score += cf;
            if (cf > 0) reasons.push(`Cost fit: model matches ${recommendedModel}`);
            else if (cf < 0) reasons.push(`Cost penalty: ${agentModel} costlier than ${recommendedModel}`);
          }

          return { task, score, reasons, recommendedModel };
        });

        scored.sort((a, b) => b.score - a.score);
        const best = scored[0];

        return {
          recommendation: {
            task_id: best.task.id,
            title: best.task.title,
            role: best.task.role,
            recommendedModel: best.recommendedModel,
            score: Math.round(best.score),
            reasons: best.reasons,
          },
          alternatives: scored.slice(1, 4).map((s) => ({
            task_id: s.task.id,
            title: s.task.title,
            score: Math.round(s.score),
          })),
        };
      }

      case 'eh_write_shared': {
        const { sharedKnowledge } = this.deps;
        const agentId = args.agent_id as string;
        const agentName = (args.agent_name as string) ?? agentId;
        const key = args.key as string;
        const value = args.value as string;
        const scope = (args.scope as 'workspace' | 'plan') ?? 'plan';
        const planId = planIdArg(args) ?? (scope === 'workspace' ? undefined : (await this.defaultPlanFor(agentId))?.id);
        if (scope !== 'workspace' && !planId) return { written: false, key, scope, ...this.noPlan() };
        const project = scope === 'workspace'
          ? await this.projectToWrite(args)
          : { root: this.deps.planBoardManager.getPlan(planId)?.projectRoot ?? undefined };
        if ('error' in project) return { written: false, key, scope, error: project.error };
        // Parse valid_until — accept ISO 8601 string or epoch ms
        let validUntil: number | undefined;
        if (args.valid_until) {
          const raw = args.valid_until as string;
          const parsed = Number(raw);
          validUntil = Number.isFinite(parsed) ? parsed : new Date(raw).getTime();
          if (!Number.isFinite(validUntil)) validUntil = undefined;
        }
        const tier = (args.tier === 'L0' || args.tier === 'L1' || args.tier === 'L2') ? args.tier : undefined;
        const entry = sharedKnowledge.write(key, value, scope, agentName, agentId, planId, validUntil, tier, undefined, project.root);
        return { written: true, key: entry.key, scope: entry.scope, project: entry.projectRoot, author: entry.author, validUntil: entry.validUntil, tier: entry.tier };
      }

      case 'eh_read_shared': {
        const { sharedKnowledge } = this.deps;
        const key = args.key as string | undefined;
        const named = typeof args.project === 'string' && args.project !== '' ? await this.findProject(args.project) : undefined;
        if (named && 'error' in named) return { entries: [], count: 0, error: named.error };
        const own = named
          ? { project: named.root, planId: NO_PLAN_ID }
          : await this.knowledgeScopeOf(args.agent_id as string, args.cwd);
        const includeExpired = args.include_expired === true;
        const entries = sharedKnowledge.read(key, planIdArg(args) ?? own.planId, includeExpired, own.project);
        return {
          entries: entries.map((e) => ({
            key: e.key,
            value: e.value,
            scope: e.scope,
            project: e.scope === 'workspace' ? projectOf(e) : e.projectRoot,
            author: e.author,
            updatedAt: e.updatedAt,
            validUntil: e.validUntil,
            expired: e.validUntil ? e.validUntil < Date.now() : false,
            tier: e.tier ?? (e.scope === 'workspace' ? 'L1' : 'L2'),
          })),
          count: entries.length,
        };
      }

      case 'eh_get_shared_summary': {
        const { sharedKnowledge } = this.deps;
        const own = await this.knowledgeScopeOf(args.agent_id as string, args.cwd);
        return { summary: sharedKnowledge.getSummary(own.project, planIdArg(args) ?? own.planId) };
      }

      case 'eh_delete_shared': {
        const { sharedKnowledge } = this.deps;
        const agentId = args.agent_id as string;
        const key = args.key as string;
        const scope = args.scope as 'workspace' | 'plan';
        const planId = planIdArg(args) ?? (scope === 'workspace' ? undefined : (await this.defaultPlanFor(agentId))?.id);
        if (scope !== 'workspace' && !planId) return { deleted: false, key, scope, ...this.noPlan() };
        if (scope !== 'workspace') return { deleted: sharedKnowledge.delete(key, scope, agentId, planId), key, scope };
        const project = await this.projectToWrite(args);
        if ('error' in project) return { deleted: false, key, scope, error: project.error };
        // The user may have assigned the agent's entry to all projects.
        const deleted = [project.root, ALL_PROJECTS].some((p) => sharedKnowledge.delete(key, scope, agentId, undefined, p));
        return { deleted, key, scope };
      }

      // ── Phase 2: Orchestrator & spawn tools ──────────────────────────────

      case 'eh_claim_orchestrator': {
        const rawAgentId = args.agent_id as string;
        const agentId = await this.actingAgent(args);
        const planId = planIdArg(args);
        const connectedIds = new Set(this.deps.agentStateManager.getAllAgents().map((a) => a.id));
        const plan = await this.planFor(rawAgentId, planId);
        if (!plan) return { claimed: false, ...this.noPlan(planId) };
        const result = planBoardManager.claimOrchestrator(agentId, plan.id, connectedIds);
        if (!result.success) {
          return { claimed: false, error: result.error };
        }
        // Assign orchestrator role in RoleManager so it appears in Roles tab
        const agent = this.deps.agentStateManager.getAgent(agentId);
        const agentType = agent?.type ?? null;
        try { this.deps.roleManager.assignRole('orchestrator', agentType, agentId); } catch { /* role may not exist */ }
        return { claimed: true, agent_id: agentId, resolved_from: rawAgentId !== agentId ? rawAgentId : undefined };
      }

      case 'eh_spawn_agent': {
        const agentId = await this.actingAgent(args);
        // Authority, runtime and cwd below are those of the resolved agent, so the plan is too.
        const explicitPlanId = planIdArg(args);
        const plan = await this.planFor(agentId, explicitPlanId);
        if (!(await this.mayOrchestrate(agentId, plan, args))) {
          if (!plan) return this.noPlan(explicitPlanId);
          // Include diagnostic info to help debug orchestrator mismatches
          const orchId = plan.orchestratorAgentId ?? '(none)';
          return { error: `Only the orchestrator can spawn agents. Your agent_id="${agentId}" but the orchestrator is "${orchId}". Use eh_claim_orchestrator first, then use the SAME agent_id in all subsequent calls.` };
        }
        const { spawnRegistry } = this.deps;
        if (!spawnRegistry) {
          return { error: 'Spawn registry not available' };
        }
        const role = args.role as string | undefined;
        const prompt = args.prompt as string;

        // Resolve agent_type + cwd from orchestrator state in a single lookup.
        // Precedence for agent_type: explicit param → orchestrator's own type.
        // This implements the "prefer my own type" rule without requiring the
        // orchestrator LLM to know and pass its own type.
        const orchestrator = this.deps.agentStateManager.getAgent(agentId);
        let agentType = (args.agent_type as string | undefined)?.trim() || undefined;
        if (!agentType) {
          agentType = orchestrator?.type;
        }
        // Last-ditch fallback: infer runtime from the orchestrator's agent_id
        // prefix when AgentStateManager has no registered type yet. OpenCode
        // sessions often reach eh_spawn_agent before any agent.spawn event has
        // set a known type, leaving `orchestrator?.type` as undefined or
        // "unknown" even though the id clearly reveals the runtime.
        if (!agentType || agentType === 'unknown') {
          const lowerAgentId = agentId.toLowerCase();
          if (lowerAgentId.includes('opencode')) agentType = 'opencode';
          else if (lowerAgentId.includes('claude')) agentType = 'claude-code';
          else if (lowerAgentId.includes('cursor')) agentType = 'cursor';
        }
        if (!agentType || agentType === 'unknown') {
          return {
            error: `agent_type could not be resolved. Pass agent_type explicitly, or ensure the orchestrator (agent_id="${agentId}") is registered with a known runtime type.`,
          };
        }

        const folder = await this.workerFolder(args.cwd as string | undefined, orchestrator?.cwd, plan);
        if ('error' in folder) return folder;
        const { cwd } = folder;

        const model = args.model as string | undefined;
        // Without a default plan (all archived) the worker is spawned without one.
        const planId = explicitPlanId ?? plan?.id;
        const taskId = args.task_id as string | undefined;
        const interactive = args.interactive === true;

        // Budget precheck: under hard enforcement, refuse to spawn when the
        // target plan is already over budget — before spending on a new agent.
        if (planId && this.deps.budgetManager?.shouldHalt(planId)) {
          const remaining = this.deps.budgetManager.getRemaining(planId).remaining;
          return { error: 'budget_exceeded', planId, remaining };
        }

        // Sync skills before spawning
        if (this.deps.syncSkills) {
          await this.deps.syncSkills(agentType);
        }

        const result = await spawnRegistry.spawn(agentType, { prompt, role, cwd, model, planId, taskId, interactive, spawnedBy: agentId });
        return result;
      }

      case 'eh_stop_agent': {
        const agentId = await this.actingAgent(args);
        if (!(await this.mayOrchestrate(agentId, await this.defaultPlanFor(agentId), args))) {
          return { error: 'Only the orchestrator can stop agents.' };
        }
        const { spawnRegistry } = this.deps;
        if (!spawnRegistry) {
          return { error: 'Spawn registry not available' };
        }
        const targetAgentId = args.target_agent_id as string;
        const target = this.deps.agentStateManager.getAgent(targetAgentId);
        const result = await spawnRegistry.stop(targetAgentId, { type: target?.type, cwd: target?.cwd });
        return result;
      }

      case 'eh_stop_all_workers': {
        const agentId = await this.actingAgent(args);
        if (!(await this.mayOrchestrate(agentId, await this.defaultPlanFor(agentId), args))) {
          return { error: 'Only the orchestrator can stop all workers.' };
        }
        const { spawnRegistry } = this.deps;
        if (!spawnRegistry) {
          return { error: 'Spawn registry not available' };
        }
        const result = await spawnRegistry.stopAll(await this.workersOf(agentId, spawnRegistry, args));
        return result;
      }

      case 'eh_purge_stale_agents': {
        const { purgeStaleAgents } = this.deps;
        if (!purgeStaleAgents) {
          return { error: 'Lifecycle manager not available' };
        }
        const among: string[] = [];
        for (const { id } of agentStateManager.getAllAgents()) {
          const target = { roots: uniqueRoots([await this.callerRoot({ agent_id: id })]) };
          if ((await this.accessTo(target, args)) === 'change') among.push(id);
        }
        const purged = purgeStaleAgents(among);
        return { purged, count: purged.length };
      }

      case 'eh_reassign_task': {
        const agentId = await this.actingAgent(args);
        const planId = planIdArg(args);
        const board = await this.planFor(args.agent_id as string, planId);
        if (!board) return { reassigned: false, ...this.noPlan(planId) };
        if (!(await this.mayOrchestrate(agentId, board, args))) {
          return { error: 'Only the orchestrator can reassign tasks.' };
        }
        const taskId = args.task_id as string;
        const newAgentId = args.new_agent_id as string;
        const newAgentName = (args.new_agent_name as string) ?? newAgentId;
        const task = board.tasks.find((t) => t.id === taskId);
        if (!task) {
          return { reassigned: false, error: `Task not found: ${taskId}` };
        }
        // Reset task to pending
        task.status = 'pending';
        task.assignee = null;
        task.assigneeName = null;
        task.claimedAt = null;
        board.lastUpdatedAt = Date.now();
        // Re-claim for new agent
        const claimResult = planBoardManager.claimTask(taskId, newAgentId, newAgentName, board.id);
        if (!claimResult.success) {
          return { reassigned: false, error: claimResult.error };
        }
        return {
          reassigned: true,
          task: { id: claimResult.task!.id, title: claimResult.task!.title, status: claimResult.task!.status, assignee: newAgentName },
        };
      }

      case 'eh_get_team_status': {
        const agentId = args.agent_id as string;
        const planId = planIdArg(args);
        const board = await this.planFor(agentId, planId);
        if (!(await this.mayOrchestrate(agentId, board, args))) {
          return board ? { error: 'Only the orchestrator can get team status.' } : this.noPlan(planId);
        }
        const agents = this.deps.agentStateManager.getAllAgents();
        const getMetrics = this.deps.getMetrics;
        // Pull context layers per agent (CIP Phase 3) so orchestrator sees who's near limit
        const contextLayers = this.deps.tokenAnalyzer?.getContextLayers() ?? {};

        const agentInfos = agents.map((a) => {
          const m = getMetrics?.(a.id);
          const currentTask = board?.tasks.find((t) => t.assignee === a.id && (t.status === 'claimed' || t.status === 'in_progress'));
          const ctx = contextLayers[a.id];
          return {
            id: a.id,
            name: a.name,
            type: a.type,
            state: a.state,
            currentTask: currentTask ? { id: currentTask.id, title: currentTask.title, status: currentTask.status } : null,
            load: m?.load ?? 0,
            cost: m?.estimatedCostUsd ?? 0,
            // Context window pressure — orchestrator should avoid assigning new tasks to agents > 0.8
            contextUsageRatio: ctx?.usageRatio ?? null,
            contextTokensUsed: ctx?.totalUsed ?? null,
            contextWindowSize: ctx?.contextWindowSize ?? null,
          };
        });

        let planProgress = null;
        if (board) {
          const done = board.tasks.filter((t) => t.status === 'done').length;
          planProgress = {
            plan_id: board.id,
            name: board.name,
            done,
            total: board.tasks.length,
            percent: board.tasks.length > 0 ? Math.round((done / board.tasks.length) * 100) : 0,
          };
        }

        return { agents: agentInfos, planProgress, ...(board ? {} : this.noPlan(planId)) };
      }

      case 'eh_auto_assign': {
        const agentId = args.agent_id as string;
        const planId = planIdArg(args);
        const board = await this.planFor(agentId, planId);
        if (!board) return { assigned: [], ...this.noPlan(planId) };
        if (!(await this.mayOrchestrate(agentId, board, args))) {
          return { error: 'Only the orchestrator can auto-assign tasks.' };
        }

        // Use plan's configured strategy, or override via param, fallback to capability-match
        const strategy = (args.strategy as string) ?? (board.strategy !== 'manual' ? board.strategy : 'capability-match');

        const connected = this.deps.agentStateManager.getAllAgents();
        if (connected.length === 0) {
          return { assigned: [], error: 'No agents connected' };
        }
        const target = await this.planTarget(board);
        const access = await Promise.all(connected.map((a) => this.accessTo(target, { agent_id: a.id })));
        const agents = connected.filter((_, i) => access[i] === 'change');
        if (agents.length === 0) {
          return { assigned: [], error: 'No connected agent works in the workspace of this plan. To give a task to an agent of another workspace, name it with eh_reassign_task.' };
        }

        let pending = board.tasks.filter((t) => t.status === 'pending' && !t.assignee);
        if (pending.length === 0) {
          return { assigned: [], message: 'No unassigned pending tasks' };
        }

        const { roleManager: rm, agentProfiler: ap } = this.deps;
        const getMetrics = this.deps.getMetrics;
        const mtm = this.deps.modelTierManager;
        const assignments: Array<{ taskId: string; assignedTo: string; assignedToName: string; reason: string; recommendedModel?: string | null }> = [];
        let agentIndex = 0;

        // dependency-first: BFS to count transitive blocked dependents per task, sort by criticality
        if (strategy === 'dependency-first') {
          const criticalityMap = new Map<string, number>();
          for (const task of pending) {
            // BFS: count transitive dependents
            let count = 0;
            const queue = [task.id];
            const visited = new Set<string>();
            while (queue.length > 0) {
              const currentId = queue.shift()!;
              for (const t of board.tasks) {
                if (visited.has(t.id)) continue;
                if (t.blockedBy.includes(currentId)) {
                  count++;
                  visited.add(t.id);
                  queue.push(t.id);
                }
              }
            }
            criticalityMap.set(task.id, count);
          }
          // Sort by criticality (descending)
          pending = [...pending].sort((a, b) => (criticalityMap.get(b.id) ?? 0) - (criticalityMap.get(a.id) ?? 0));
        }

        for (const task of pending) {
          let bestAgent = agents[0];
          let bestScore = -1;
          let bestReason = 'default';

          // Model recommended for this task's complexity — used for cost-fit
          // scoring in capability-match and surfaced in the assignment record.
          const recommendedModel = mtm && task.complexity
            ? mtm.getRecommendedModel(task.complexity, task.role ?? '')
            : null;

          if (strategy === 'round-robin' || strategy === 'dependency-first') {
            bestAgent = agents[agentIndex % agents.length];
            bestReason = strategy === 'dependency-first'
              ? `dependency-first (round-robin, criticality: ${board.tasks.filter((t) => t.blockedBy.includes(task.id)).length} direct dependents)`
              : 'round-robin';
            agentIndex++;
          } else if (strategy === 'least-busy') {
            let minLoad = Infinity;
            for (const a of agents) {
              const m = getMetrics?.(a.id);
              const load = m?.load ?? 0;
              if (load < minLoad) {
                minLoad = load;
                bestAgent = a;
                bestReason = `least busy (load: ${Math.round(load * 100)}%)`;
              }
            }
          } else {
            // capability-match
            for (const a of agents) {
              let score = 0;
              const reasons: string[] = [];

              if (task.role) {
                const roleAssignments = rm.getAllAssignments();
                const assignedType = roleAssignments.find((asgn) => asgn.roleId === task.role)?.agentType;
                if (assignedType === a.type) {
                  score += 40;
                  reasons.push(`Role match: ${task.role}`);
                }
              }

              const profile = ap.getProfile(a.type);
              const byRole = profile?.byRole as Record<string, { successRate?: number }> | undefined;
              if (byRole && task.role && byRole[task.role]) {
                score += (byRole[task.role].successRate ?? 0) * 30;
              }

              if (getMetrics) {
                const m = getMetrics(a.id);
                if (m) score += (1 - m.load) * 20;
              }

              const depCount = board.tasks.filter((t) => t.blockedBy.includes(task.id)).length;
              score += Math.min(depCount * 5, 10);

              // Cost fit — reward tier match, lightly penalize an oversized tier
              // (heavier on low-complexity tasks). Neutral when unknown.
              score += costFitScore(a.modelName, recommendedModel, task.complexity);

              if (score > bestScore) {
                bestScore = score;
                bestAgent = a;
                bestReason = reasons.length > 0 ? reasons.join(', ') : `capability score: ${Math.round(score)}`;
              }
            }
          }

          const result = planBoardManager.claimTask(task.id, bestAgent.id, bestAgent.name, board.id);
          if (result.success) {
            assignments.push({ taskId: task.id, assignedTo: bestAgent.id, assignedToName: bestAgent.name, reason: bestReason, recommendedModel });
          }
        }

        return { assigned: assignments, count: assignments.length, strategy };
      }

      case 'eh_get_session': {
        const agentId = args.agent_id as string;
        const taskId = args.task_id as string;
        const { sessionStore } = this.deps;
        if (!sessionStore) {
          return { hasSession: false, message: 'Session store not available' };
        }
        const sessionId = sessionStore.get(agentId, taskId);
        return sessionId
          ? { hasSession: true, sessionId }
          : { hasSession: false };
      }

      case 'eh_sync_skills': {
        const agentId = args.agent_id as string;
        if (!(await this.mayOrchestrate(agentId, await this.defaultPlanFor(agentId), args))) {
          return { error: 'Only the orchestrator can sync skills.' };
        }
        const targetType = args.target_agent_type as string;
        if (!this.deps.syncSkills) {
          return { error: 'Skill sync not available' };
        }
        const result = await this.deps.syncSkills(targetType);
        return result;
      }

      // ── Phase 3: Heartbeat, worktree, budget tools ──────────────────────

      case 'eh_heartbeat': {
        const agentId = args.agent_id as string;
        const { heartbeatManager } = this.deps;
        if (!heartbeatManager) return { error: 'Heartbeat manager not available' };
        heartbeatManager.beat(agentId);
        // Opportunistically link this session UUID to a recent unlinked spawn
        // so eh_stop_agent(sessionId) can find the underlying process later.
        this.linkWorker(agentId);
        return { status: 'alive', agent_id: agentId, timestamp: Date.now() };
      }

      case 'eh_create_worktree': {
        const agentId = args.agent_id as string;
        if (!(await this.mayOrchestrate(agentId, await this.defaultPlanFor(agentId), args))) {
          return { error: 'Only the orchestrator can create worktrees.' };
        }
        const { worktreeManager } = this.deps;
        if (!worktreeManager) return { error: 'Worktree manager not available' };
        const targetAgentId = args.target_agent_id as string;
        const taskId = args.task_id as string;
        const cwd = args.cwd as string | undefined;
        if (!cwd) return { error: 'cwd is required for worktree creation' };
        try {
          const wt = await worktreeManager.create(targetAgentId, taskId, cwd);
          return { created: true, path: wt.path, branch: wt.branch, agent_id: targetAgentId, task_id: taskId };
        } catch (e) {
          return { created: false, error: (e as Error).message };
        }
      }

      case 'eh_remove_worktree': {
        const agentId = args.agent_id as string;
        if (!(await this.mayOrchestrate(agentId, await this.defaultPlanFor(agentId), args))) {
          return { error: 'Only the orchestrator can remove worktrees.' };
        }
        const { worktreeManager } = this.deps;
        if (!worktreeManager) return { error: 'Worktree manager not available' };
        const targetAgentId = args.target_agent_id as string;
        const taskId = args.task_id as string;
        const cwd = args.cwd as string | undefined;
        if (!cwd) return { error: 'cwd is required for worktree removal' };
        const merge = (args.merge as boolean) ?? false;
        try {
          await worktreeManager.remove(targetAgentId, taskId, cwd, merge);
          return { removed: true, agent_id: targetAgentId, task_id: taskId, merged: merge };
        } catch (e) {
          return { removed: false, error: (e as Error).message };
        }
      }

      case 'eh_get_budget': {
        const planId = planIdArg(args);
        const { budgetManager } = this.deps;
        if (!budgetManager) return { error: 'Budget manager not available' };
        const board = await this.planFor(args.agent_id as string, planId);
        if (!board) return this.noPlan(planId);
        const summary = budgetManager.getRemaining(board.id);
        const breakdown = budgetManager.getBreakdown(board.id);
        return {
          plan_id: board.id,
          ...summary,
          warning: budgetManager.isWarning(board.id),
          exceeded: budgetManager.isExceeded(board.id),
          breakdown,
        };
      }

      case 'eh_request_budget_increase': {
        const planId = args.plan_id as string;
        const requestedAmount = args.requested_amount_usd as number;
        const reason = (args.reason as string) ?? 'No reason provided';
        const { budgetManager, showBudgetRequest } = this.deps;
        if (!budgetManager) return { error: 'Budget manager not available' };
        const currentLimit = budgetManager.getLimit(planId) ?? 0;
        if (showBudgetRequest) {
          const approved = await showBudgetRequest(planId, currentLimit, requestedAmount, reason);
          if (approved) {
            budgetManager.setLimit(planId, requestedAmount);
            return { approved: true, new_limit: requestedAmount };
          }
          return { approved: false, message: 'User declined the budget increase' };
        }
        return { error: 'Budget request UI not available' };
      }

      // ── Phase 4: Observability tools ───────────────────────────────────

      case 'eh_get_traces': {
        const { traceStore } = this.deps;
        if (!traceStore) return { error: 'Trace store not available' };
        const filterAgentId = args.filter_agent_id as string | undefined;
        const spanType = args.span_type as SpanType | undefined;
        const scope = await this.readScope(args);
        if ('error' in scope) return scope;
        const foreign = new Set<string | undefined>();
        const inScope = async <T extends Pick<TraceSpan, 'agentId' | 'metadata'>>(spans: readonly T[]): Promise<T[]> => {
          const own: T[] = [];
          for (const span of spans) {
            if (filterAgentId && span.agentId !== filterAgentId) continue;
            const folder = (span.metadata.cwd as string | undefined) ?? agentStateManager.getAgent(span.agentId)?.cwd;
            if (await scope.includes(folder)) own.push(span);
            else foreign.add(folder);
          }
          return own;
        };
        const ofType = <T extends Pick<TraceSpan, 'spanType'>>(spans: T[]): T[] => (spanType ? spans.filter((s) => s.spanType === spanType) : spans);
        const all = await inScope(traceStore.finished());
        const finished = ofType(all);
        const open = ofType(await inScope(traceStore.open()));
        const shown = finished.slice(-countArg(args.limit, 30, 200));
        const base = new AnswerBase(scope.base);
        for (const { agentId } of shown) {
          const agent = agentStateManager.getAgent(agentId);
          base.agent(agentId, { name: agent?.name, type: agent?.type });
        }
        const spans = spanRows(shown, base);
        return {
          ...base.header(), spans,
          aggregate: traceStore.getAggregate(undefined, all), totalSpans: finished.length, openSpans: open.length,
          ...await scope.leftOut(foreign),
        };
      }

      // ── Cost insights ──────────────────────────────────────────────────────

      case 'eh_get_cost_insights': {
        const { tokenAnalyzer, modelTierManager: mtm } = this.deps;
        if (!tokenAnalyzer) return { error: 'Token analyzer not available' };
        const insights = tokenAnalyzer.getInsights();
        // Enrich with model efficiency from ModelTierManager
        if (mtm) {
          const stats = mtm.getStats();
          for (const [model, roles] of Object.entries(stats)) {
            let totalAttempts = 0, totalSuccesses = 0, totalCost = 0;
            for (const role of Object.values(roles)) {
              totalAttempts += role.attempts;
              totalSuccesses += role.successes;
              totalCost += role.avgCostUsd * role.attempts;
            }
            insights.modelEfficiency[model] = {
              successRate: totalAttempts > 0 ? totalSuccesses / totalAttempts : 0,
              avgCost: totalAttempts > 0 ? totalCost / totalAttempts : 0,
              attempts: totalAttempts,
            };
          }
        }
        // Agents read recommendations as prose; the typed actions are for the Cost panel.
        const recommendations = tokenAnalyzer.getRecommendations().map((r) => r.text);
        return { insights, recommendations };
      }

      case 'eh_search_events': {
        const { eventSearch } = this.deps;
        if (!eventSearch) return { error: 'Event search not available (persistence may be disabled)' };
        const query = args.query as string;
        const scope = await this.readScope(args);
        if ('error' in scope) return scope;
        // Saved calls of the knowledge tools can contain entries of another project.
        const filter: EventSearchOptions = { hideKnowledge: true };
        if (args.agent_id_filter) filter.agentId = args.agent_id_filter as string;
        if (args.type) filter.type = args.type as string;
        if (typeof args.since === 'number') filter.since = args.since;

        const own: Array<string | null> = [];
        const foreign: Array<string | null> = [];
        for (const folder of eventSearch.workspaces?.() ?? []) ((await scope.includes(folder)) ? own : foreign).push(folder);
        const limit = countArg(args.limit, 20, 200);
        const offset = countArg(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
        const ofOwn = foreign.length > 0 ? { ...filter, workspaces: own } : filter;
        // One more than asked tells whether there are others.
        const found = eventSearch.search(query, { ...ofOwn, limit: limit + 1, offset }) as AgentEvent[];
        const left = foreign.length > 0 ? eventSearch.searchWorkspaces?.(query, { ...filter, workspaces: foreign }) ?? [] : [];

        const base = new AnswerBase(scope.base);
        const events = eventRows(found.slice(0, limit), base, { query, full: args.full === true });
        return {
          ...base.header(), count: events.length, events,
          ...(found.length > limit && { nextOffset: offset + limit }),
          ...await scope.leftOut(left),
        };
      }

      case 'eh_extract_concepts': {
        const { isAgentExtractionEnabled } = this.deps;
        if (isAgentExtractionEnabled && !isAgentExtractionEnabled()) {
          return { error: 'eh_extract_concepts disabled. Enable eventHorizon.projectGraph.allowAgentLLMExtraction to use this tool.' };
        }
        const graph = await this.graphFor(args);
        if ('error' in graph) return graph;
        const { store, root: workspace } = graph;

        const sourceFile = args.source_file as string;
        const rawNodes = (args.nodes as Array<Record<string, unknown>>) ?? [];
        const rawEdges = (args.edges as Array<Record<string, unknown>>) ?? [];
        const confidenceFloor = typeof args.confidence_floor === 'number' ? args.confidence_floor : 0.5;
        const now = Date.now();

        const fileHash = createHash('sha256').update(sourceFile).digest('hex').slice(0, 12);
        const toSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_');

        let nodesInserted = 0;
        let nodesDropped = 0;
        const labelToId = new Map<string, string>();

        for (const raw of rawNodes) {
          const label = String(raw.label ?? '');
          const confidence = Number(raw.confidence ?? 0);

          if (confidence < confidenceFloor) {
            nodesDropped++;
            continue;
          }

          const tag = confidence < 0.5 ? 'AMBIGUOUS' : 'INFERRED';
          const id = `concept:${fileHash}:${toSlug(label)}`;
          labelToId.set(label, id);

          const node = {
            id,
            label,
            type: (raw.type as string) || 'concept',
            tag,
            confidence,
            sourceFile,
            sourceLocation: raw.sourceLocation as string | undefined,
            properties: (raw.properties as Record<string, unknown>) ?? {},
            workspace,
            createdAt: now,
            updatedAt: now,
          };
          store.upsertNode(node as Parameters<typeof store.upsertNode>[0]);
          nodesInserted++;
        }

        let edgesInserted = 0;
        let edgesDropped = 0;

        for (const raw of rawEdges) {
          const sourceLabel = String(raw.sourceLabel ?? '');
          const targetLabel = String(raw.targetLabel ?? '');
          const relationType = String(raw.relationType ?? 'references');
          const confidence = Number(raw.confidence ?? 0);

          let sourceId = labelToId.get(sourceLabel);
          if (!sourceId) {
            const found = store.searchNodes(sourceLabel, { limit: 1 });
            sourceId = found.find((n) => n.label === sourceLabel)?.id;
          }
          let targetId = labelToId.get(targetLabel);
          if (!targetId) {
            const found = store.searchNodes(targetLabel, { limit: 1 });
            targetId = found.find((n) => n.label === targetLabel)?.id;
          }

          if (!sourceId || !targetId) {
            edgesDropped++;
            continue;
          }

          const edgeId = `edge:${sourceId}:${toSlug(relationType)}:${targetId}`;
          const edge = {
            id: edgeId,
            sourceId,
            targetId,
            relationType,
            tag: 'INFERRED' as const,
            confidence,
            sourceFile,
            createdAt: now,
          };
          store.upsertEdge(edge as Parameters<typeof store.upsertEdge>[0]);
          edgesInserted++;
        }

        return {
          inserted: { nodes: nodesInserted, edges: edgesInserted },
          dropped: { nodes: nodesDropped, edges: edgesDropped },
        };
      }

      case 'eh_build_graph': {
        const { projectGraphScanner, projectGraphLifecycle, scanRegistry } = this.deps;
        if (!projectGraphLifecycle || !projectGraphScanner) {
          return { error: NO_GRAPHS };
        }
        if (!scanRegistry) {
          return { error: 'scan registry not wired — extension activation incomplete' };
        }
        const project = await this.projectFor(args);
        if ('error' in project) return project;
        const { root } = project;
        // Reuse an in-flight scan instead of spawning a duplicate. Idempotent
        // for callers that retry on slow networks or accidentally double-fire.
        const existing = scanRegistry.findRunning(root);
        if (existing) {
          return {
            scanId: existing.scanId,
            status: 'started',
            project: root,
            note: 'A scan is already in progress; returning the existing scanId.',
          };
        }
        const handle = scanRegistry.start(root);
        // The scanner reports once per file.
        const progress = { report: (): void => scanRegistry.incrementProcessed(handle.scanId) };
        // Not awaited: the answer must not wait for the scan. Agents ask for its status.
        projectGraphLifecycle.build(root, (store, signal) =>
          projectGraphScanner.scanWorkspace({ root, folders: [root], store, signal }, progress, { force: true }),
        ).then(
          (summary) => scanRegistry.finish(handle.scanId, summary),
          (err: unknown) => scanRegistry.fail(handle.scanId, err instanceof Error ? err.message : String(err)),
        );
        return { scanId: handle.scanId, status: 'started', project: root };
      }

      case 'eh_scan_status': {
        const { scanRegistry } = this.deps;
        if (!scanRegistry) {
          return { error: 'scan registry not wired — extension activation incomplete' };
        }
        const scanId = args.scan_id as string | undefined;
        if (!scanId) return { error: 'scan_id is required' };
        const handle = scanRegistry.get(scanId);
        if (!handle) {
          return {
            scanId,
            status: 'failed',
            error: `Unknown scanId: ${scanId}. The window that ran the scan may have been closed, which ends the scan and keeps the previous graph. Start a new scan with eh_build_graph.`,
          };
        }
        return {
          scanId: handle.scanId,
          project: handle.root,
          status: handle.status,
          filesProcessed: handle.filesProcessed,
          filesMatched: handle.filesMatched,
          durationMs: handle.durationMs,
          summary: handle.summary,
          error: handle.error,
        };
      }

      case 'eh_query_graph': {
        const graph = await this.graphFor(args);
        if ('error' in graph) return { ok: false, message: graph.error };
        const engine = new GraphQueryEngine(graph.store);

        const op = args.op as string;
        const nodeId = args.node_id as string | undefined;
        const sourceId = args.source_id as string | undefined;
        const targetId = args.target_id as string | undefined;
        const filePath = args.file_path as string | undefined;
        const queryStr = args.query as string | undefined;
        const depth = typeof args.depth === 'number' ? args.depth : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        const sinceMs = typeof args.since_ms === 'number' ? args.since_ms : undefined;
        const nodeType = args.type as GraphNodeType | undefined;
        const tag = args.tag as 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS' | undefined;
        const relationTypes = Array.isArray(args.relation_types)
          ? (args.relation_types as RelationType[])
          : undefined;
        const direction = args.direction as 'in' | 'out' | 'both' | undefined;

        switch (op) {
          case 'search':
            if (!queryStr) return { error: 'query is required for op=search' };
            return engine.search(queryStr, { type: nodeType, tag, limit: limit ?? 25 });
          case 'callers':
            if (!nodeId) return { error: 'node_id is required for op=callers' };
            return engine.callers(nodeId, depth ?? 2);
          case 'callees':
            if (!nodeId) return { error: 'node_id is required for op=callees' };
            return engine.callees(nodeId, depth ?? 2);
          case 'neighbors':
            if (!nodeId) return { error: 'node_id is required for op=neighbors' };
            return engine.neighbors(nodeId, { relationTypes, direction: direction ?? 'both', limit: limit ?? 50 });
          case 'path':
            if (!sourceId) return { error: 'source_id is required for op=path' };
            if (!targetId) return { error: 'target_id is required for op=path' };
            return engine.shortestPath(sourceId, targetId, { maxDepth: depth ?? 6, relationTypes });
          case 'explain':
            if (!nodeId) return { error: 'node_id is required for op=explain' };
            return engine.explain(nodeId);
          case 'recent_activity':
            if (!filePath) return { error: 'file_path is required for op=recent_activity' };
            return engine.recentActivity(filePath, sinceMs ?? Date.now() - 24 * 60 * 60 * 1000);
          default:
            return { error: `Unknown op: ${op}` };
        }
      }

      case 'eh_curate_context': {
        const taskDescription = args.task_description as string | undefined;
        if (!taskDescription) return { error: 'task_description is required' };

        const tokenBudget = typeof args.token_budget === 'number' ? args.token_budget : 4000;
        const seedFiles = Array.isArray(args.seed_files) ? (args.seed_files as string[]) : undefined;
        const includeActivity = typeof args.include_activity === 'boolean' ? args.include_activity : undefined;
        const includeKnowledge = typeof args.include_knowledge === 'boolean' ? args.include_knowledge : undefined;

        const { ContextCurator } = await import('./projectGraph/contextCurator.js');
        const graph = await this.graphFor(args);
        if ('error' in graph) return { ok: false, message: graph.error };
        const curator = new ContextCurator(new GraphQueryEngine(graph.store));
        if (this.deps.fileReadCache) curator.setFileReadCache(this.deps.fileReadCache);
        return curator.curate({ taskDescription, tokenBudget, seedFiles, includeActivity, includeKnowledge });
      }

      case 'eh_get_cached_read': {
        const scope = await this.readScope(args);
        if ('error' in scope) return { found: false, ...scope };
        const given = args.path as string;
        const file = scope.base ? path.resolve(scope.base, given) : given;
        const entry = this.deps.fileReadCache?.get(given) ?? this.deps.fileReadCache?.get(file);
        if (!entry) return { found: false };
        const folder = path.dirname(entry.path);
        if (!(await scope.includes(folder))) return { found: false, ...await scope.leftOut([folder]) };
        return {
          found: true,
          ...filePart(
            entry.content,
            typeof args.offset === 'number' ? args.offset : undefined,
            typeof args.limit === 'number' ? args.limit : undefined,
          ),
          tokenEstimate: entry.tokenEstimate,
          mtimeMs: entry.mtimeMs,
          readers: [...entry.readers],
        };
      }

      case 'eh_rescan_files': {
        const { projectGraphScanner, projectGraphLifecycle } = this.deps;
        if (!projectGraphLifecycle || !projectGraphScanner) {
          return { error: NO_GRAPHS };
        }
        const project = await this.projectFor(args);
        if ('error' in project) return { ok: false, ...project };
        const { root, cwd } = project;

        const paths = Array.isArray(args.paths) ? args.paths.map((p) => path.resolve(cwd, String(p))) : [];
        const sinceMs = typeof args.sinceMs === 'number' ? args.sinceMs : undefined;

        try {
          const summary = await projectGraphLifecycle.update(root, (store, signal) =>
            projectGraphScanner.rescanFiles({ root, folders: [root], store, signal }, paths, { sinceMs }));
          return summary ?? { ok: false, error: noGraph(root) };
        } catch (err) {
          return { error: `Rescan failed: ${(err as Error).message ?? String(err)}` };
        }
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private success(id: number | string | null, result: unknown): JsonRpcResponse {
    return { jsonrpc: '2.0', result, id };
  }

  private error(id: number | string | null, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', error: { code, message }, id };
  }
}
