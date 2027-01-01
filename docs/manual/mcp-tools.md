# MCP Tools Reference

Event Horizon exposes **54 coordination tools** to your agents through an MCP server that is auto-registered when you [connect an agent](getting-started.md#3-connect-an-agent). Agents call these tools directly; you rarely invoke them by hand — the [bundled skills](skills.md) wrap the common workflows.

This page documents all 54, grouped by category. Every tool name is prefixed `eh_`.

!!! info "You don't need to memorize these"
    Skills exist precisely so agents (and you) don't have to. Reach for this reference when you're writing a custom skill, debugging an agent's behaviour, or want to understand exactly what a skill is doing under the hood.

---

## Locking and activity

Coordinate file access between agents. See [File Locking](file-locking.md).

| Tool | What it does |
|------|--------------|
| `eh_check_lock` | Check whether a file is locked, and by which agent |
| `eh_acquire_lock` | Acquire a lock on a file before writing it |
| `eh_release_lock` | Release a lock the agent holds |
| `eh_wait_for_unlock` | Block until a locked file becomes available |
| `eh_list_agents` | List all currently connected agents |
| `eh_file_activity` | Get file activity (who touched what) of your workspace, newest first; `sinceMs`, `file_path` and `limit` narrow it |
| `eh_get_cached_read` | Get the content of a file that another agent has already read, if it is in the shared read cache. A long file comes in parts |

---

## Projects and `cwd`

All windows share one session, so tools work within the [project of the calling agent](windows-and-projects.md#projects-and-workspaces). Plan, knowledge and graph tools accept `cwd`, the absolute path of your project folder, for the case that Event Horizon does not know it.

`eh_search_events`, `eh_file_activity`, `eh_get_traces` and `eh_get_cached_read` return results of your own workspace. Pass `project` with the name or folder of another project to read that one. Their answers describe each agent once under `agents`, and paths count from `relativeTo`.

Agents of other workspaces may read a project and send messages, but not change it. A refused call returns an error that says so. See [Access between projects](windows-and-projects.md#access-between-projects).

---

## Plans and tasks

Create and work [coordination plans](orchestration.md#plans).

| Tool | What it does |
|------|--------------|
| `eh_load_plan` | Load a plan from a `.md` file in the workspace by `file_path`; EH watches the file |
| `eh_get_plan` | Fetch a plan compactly, optionally filtered by status, task IDs, or `since_revision` |
| `eh_get_task` | Fetch the full detail of one task |
| `eh_list_plans` | List all plans |
| `eh_claim_task` | Atomically claim a task — no other agent can take it |
| `eh_update_task` | Update one or more tasks' status and notes (`task_ids` batches); `aborted` confirms a cancellation |
| `eh_cancel_task` | Cancel a task (orchestrator only); the assignee confirms with `aborted` |
| `eh_verify_task` | Run a task's verify command to confirm it works. The [user is asked](orchestration.md#verify-commands) before a command runs for the first time |
| `eh_retry_task` | Retry a failed task (with [model escalation](budget.md#tiered-model-selection)) |
| `eh_recommend_task` | Get scored task recommendations for an agent |
| `eh_archive_plan` | Archive a completed plan |
| `eh_delete_plan` | Delete a plan |

### Loading a plan

Pass the plan's markdown file by `file_path`:

```
eh_load_plan(agent_id: "...", file_path: "docs/plans/release-plan.md")
```

- **Project files only.** A relative path is looked up in the agent's working directory, then its project, then the open folders. The file must be inside an open folder or the agent's own project (git worktrees included) and have a `.md` extension.
- **Watched.** Event Horizon watches the file and picks up every save. You do not need to call `eh_load_plan` again after editing it.
- **Re-loading merges.** Loading a path that is already loaded merges by task ID. Claims, assignees, and notes are kept, so reloading never wipes live work.
- **`content` is a legacy fallback.** It is only used when no file exists. When `file_path` is given, `content` is ignored.

The response is a compact summary (`plan_id`, `revision`, `counts`) with no task list. Read tasks with `eh_get_plan` or `eh_get_task`.

### Reading a plan

`eh_get_plan` returns a compact view by default: each task has its `id`, `title`, `status`, `assignee`, and `blockedBy`, plus plan-wide counts and a `revision` number. Narrow it down with:

- `status`: only tasks with one of these statuses
- `task_ids`: only these tasks
- `fields`: add per-task columns such as `notes`, `acceptanceCriteria`, `verifyCommand`, or `description`
- `since_revision`: only tasks changed after that revision. Pass the `revision` from your last response. Tasks deleted since then are listed in `removed`. When nothing changed, the response says `unchanged: true`.

```
eh_get_plan(agent_id: "...", status: ["pending", "blocked"])
eh_get_plan(agent_id: "...", since_revision: 42)
```

For one task's full detail (description, acceptance criteria, verify command, and the last 20 notes), call `eh_get_task(agent_id: "...", task_id: "2.1")`. It is cheaper than reading the whole plan.

### Updating tasks

`eh_update_task` changes a task you own. Pass `task_id` for one task, or `task_ids` to apply the same status and note to several tasks at once. Statuses are `in_progress`, `done`, `failed`, `blocked`, and `aborted`. Event Horizon marks the plan's checkbox itself when a task is `done`.

`aborted` is only used to confirm a cancellation (see below). It returns `{ updated, failed, revision }`.

### Cancelling a task

Only the plan's orchestrator can cancel a task:

```
eh_cancel_task(agent_id: "...", task_id: "3.2", reason: "Superseded by 3.4")
```

- An **unclaimed** task is removed immediately.
- A **claimed or in-progress** task enters `cancelling`. Its assignee must stop work and confirm with `eh_update_task(status: "aborted")`. That removes the task and unblocks anything that depended on it.

Until the assignee confirms, any other status update it sends is rejected, and the rejection includes the `reason`, so it knows why it must stop.

### Editing a plan

The plan file is the source of truth for the plan's task list, and only the orchestrator may edit it.

1. Edit the `.md` file in your editor.
2. Save it. No reload is needed: Event Horizon re-reads the file on save and merges the changes.
3. Never renumber task IDs. Adding a task takes a new ID. A save that changes too many IDs at once is rejected as suspected renumbering, and the live plan stays as it was.

Agents working tasks should not edit the plan file. Use `eh_update_task` to report progress, and Event Horizon will tick the checkbox on `done`.

---

## Messaging

Direct agent-to-agent communication. Drives the [wormhole](the-universe.md#wormholes-communication-channels) visuals.

| Tool | What it does |
|------|--------------|
| `eh_send_message` | Send a message to one or more agents |
| `eh_get_messages` | Retrieve messages addressed to this agent |
| `eh_claim_handle` | Claim a short, workspace-unique name others can address you by |

### Two kinds of message

Every message carries a `kind`, which records **who sent it** — not how urgent or important it is:

- **`peer`** — sent by another Event Horizon-connected agent session through `eh_send_message`. The content can be anything: a finding, shared context, a bug report, a question, a heads-up that an API changed. Only sessions wired into Event Horizon (Claude Code, OpenCode, Copilot, Cursor via their connectors) can put a message in the queue; a tool outside EH has no way to send one.
- **`system`** — generated by Event Horizon itself (plan discovery, role instructions, worker-failure notices).

The split exists because the two have very different volumes. System notices are machine-generated and can outnumber agent traffic by hundreds to one, so without the distinction a peer message is unfindable.

`eh_get_messages` returns peer messages first, then system notices, capped at 50 by default. Filter with `kind`, `from_agent_id`, `exclude_from`, and `limit`:

```
eh_get_messages(agent_id: "...", kind: "peer")        # only messages from other agent sessions
eh_get_messages(agent_id: "...", exclude_from: "event-horizon")
```

Only the messages actually returned are marked read. Anything a filter or the limit held back stays unread and is reported in `pending`, so a narrow read can never silently consume mail you didn't see.

### Addressing an agent

Every agent has three addresses. `eh_list_agents` returns all of them, plus an `address` field holding the best one to use.

There are two different restarts, and they matter separately: **Event Horizon** restarting (a window reload, an extension update) and the **agent session** restarting (the CLI exits and comes back with a new session ID).

| Address | Example | Unique | Survives EH restart | Survives agent restart | Costs |
|---|---|---|---|---|---|
| **Alias** | `event-horizon-claude-143022` | yes | yes | no | nothing — assigned automatically |
| **Handle** | `csp` | yes | yes | **yes**, by re-claiming | one `eh_claim_handle` call |
| Session ID | `1059186ca1a1…-msf3uqgrxot3` | yes | yes | no | nothing |

**Alias.** Event Horizon assigns one the first time it sees a session: the project name, the runtime, and the time it first appeared, as `<project>-<runtime>-<hhmmss>`. The clock is what makes it unique — runtimes report a constant name (every Claude Code session is called `Claude Code`), so project and runtime alone would collide across a fleet. Five Claude sessions in one project get five distinct aliases:

```
event-horizon-claude-091500
event-horizon-claude-104733
event-horizon-claude-143022
```

The project half comes from the open folder containing the agent's working directory, so an agent running in `event-horizon/apps/vscode` is still in project `event-horizon`, and one that changes directory doesn't change address.

An alias is assigned once and then persisted — it does not expire, does not change, and an agent idling for hours or days keeps it. It survives Event Horizon restarting. What it cannot survive is the *agent* restarting: that is a new session with a new ID, and it gets a new alias.

**Handle.** The address that survives everything. An agent claims a short project-unique name once:

```
eh_claim_handle(agent_id: "...", handle: "csp")
eh_send_message(agent_id: "...", to_agent_id: "csp", message: "...")
```

If that session restarts, the replacement claims `csp` again and collects everything queued for it in the meantime. A handle is refused only while another *running* agent holds it — once the holder stops, its replacement takes the name over. Agents that claim a plan task are given a handle automatically (`<role>-<task-id>`, e.g. `reviewer-2.1`), so orchestrated workers are addressable without doing anything.

Send to a handle when the conversation needs to outlive a session, and to an alias for anything within one. `to_agent_id` accepts any of the three, and `to_agent_name` targets by the runtime's own name:

```
eh_send_message(agent_id: "...", to_agent_name: "OpenCode", message: "...")
```

That works only while one agent of that runtime is running. When several are, the send is refused and the error lists their aliases so you can pick one — better than silently delivering to the wrong session.

### Getting told about new mail

An idle CLI session can't be woken from outside, so messages sit in the queue until the agent calls `eh_get_messages`. Event Horizon closes that gap through the `UserPromptSubmit` hook: whenever you send a prompt, the hook injects a one-line notice into that turn if peer mail is waiting.

```
[Event Horizon] You have 2 unread messages from IC agent. Call eh_get_messages(agent_id: "…", kind: "peer") to read them.
```

Nothing is injected when the inbox is empty, and peeking never marks anything read. Only peer messages trigger a notice — system notices are not worth interrupting a turn for. Hooks update themselves: Event Horizon rewrites every installed hook on each activation, so this arrives with the extension upgrade without you re-running setup.

---

## Roles and profiling

Assign [roles](orchestration.md#roles) and read performance data.

| Tool | What it does |
|------|--------------|
| `eh_list_roles` | List all available roles (built-in and custom) |
| `eh_assign_role` | Assign a role to an agent |
| `eh_get_agent_profile` | Get success rate, speed, and cost stats for an agent |
| `eh_recommend_agent` | Recommend the best agent for a given task |

---

## Shared knowledge

Read and write the [shared knowledge base](knowledge-graph.md#shared-knowledge).

| Tool | What it does |
|------|--------------|
| `eh_write_shared` | Add a knowledge entry (workspace- or plan-scoped) |
| `eh_read_shared` | Read knowledge entries of your project; `project` reads another one |
| `eh_get_shared_summary` | Get a summary of the shared knowledge base |
| `eh_delete_shared` | Delete a knowledge entry |

---

## Orchestration

The elevated toolset an [orchestrator](orchestration.md) uses to run a team. Some of these resolve agents fuzzily (by ID prefix, type, or heartbeat) so an orchestrator that only knows a rough ID still works.

| Tool | What it does |
|------|--------------|
| `eh_claim_orchestrator` | Become the orchestrator of a plan |
| `eh_spawn_agent` | Spawn a new worker agent in a visible terminal |
| `eh_stop_agent` | Stop a specific agent |
| `eh_stop_all_workers` | Stop every worker agent for a plan in one call |
| `eh_purge_stale_agents` | Remove stale/lost agents with no running process |
| `eh_reassign_task` | Move a task from one agent to another |
| `eh_get_team_status` | Get the orchestrator's view of the whole team |
| `eh_auto_assign` | Auto-recommend and assign available tasks to free agents |
| `eh_get_session` | Get the current orchestration session |
| `eh_sync_skills` | Push the orchestrator's skill definitions to workers |

---

## Heartbeat and worktrees

Liveness and git [worktree isolation](file-locking.md#worktree-isolation).

| Tool | What it does |
|------|--------------|
| `eh_heartbeat` | Send a heartbeat — keeps the agent marked alive, resets the [watchdog](orchestration.md#the-watchdog) |
| `eh_create_worktree` | Create a git worktree for this agent |
| `eh_remove_worktree` | Clean up the agent's worktree |

---

## Budget, traces, and cost

Spending controls and cost analysis. See [Budget & Cost](budget.md).

| Tool | What it does |
|------|--------------|
| `eh_get_budget` | Get current spend and remaining budget for a plan |
| `eh_request_budget_increase` | Request a higher budget ceiling |
| `eh_get_traces` | Get execution traces of your workspace |
| `eh_get_cost_insights` | Get cost analysis — cache efficiency, duplicate reads, recommendations |

---

## Search

| Tool | What it does |
|------|--------------|
| `eh_search_events` | Search the saved events of your workspace (tool names, file paths, agent names, payload text). `offset` gets more, `full` returns long texts uncut |

---

## Project graph

Build and query the [project knowledge graph](knowledge-graph.md). Event Horizon itself never makes model calls — `eh_extract_concepts` runs through the calling agent's model.

| Tool | What it does |
|------|--------------|
| `eh_build_graph` | Start a scan of your project's graph — returns a scan ID immediately (async) |
| `eh_scan_status` | Poll the progress of a running scan |
| `eh_query_graph` | Query the graph: search by words, callers, callees, neighbours, shortest path, explain, recent activity. [Short answers](knowledge-graph.md#answers-of-eh_query_graph) with relative paths and lines |
| `eh_curate_context` | Get the files, functions, calls and knowledge that matter for a task. The whole answer stays within `token_budget` |
| `eh_extract_concepts` | Agent-driven LLM extraction of inferred concepts (opt-in, agent's own tokens) |
| `eh_rescan_files` | Re-extract specific files only, without a full rebuild |

---

## How skills map to tools

For reference, here's roughly which tools each [bundled skill](skills.md) leans on:

| Skill | Primary tools |
|-------|---------------|
| `/eh:create-plan` | `eh_load_plan`, `eh_claim_orchestrator` |
| `/eh:orchestrate` | `eh_spawn_agent`, `eh_auto_assign`, `eh_get_team_status`, `eh_reassign_task`, `eh_stop_agent` |
| `/eh:work-on-plan` | `eh_recommend_task`, `eh_claim_task`, `eh_update_task`, `eh_acquire_lock`, `eh_verify_task`, `eh_curate_context`, `eh_query_graph` |
| `/eh:verify-task` | `eh_get_plan`, `eh_verify_task`, `eh_update_task` |
| `/eh:plan-status` | `eh_list_plans`, `eh_get_plan`, `eh_get_team_status` |
| `/eh:optimize-context` | `eh_build_graph`, `eh_scan_status`, `eh_curate_context` |
| `/eh:research` | `eh_curate_context`, `eh_query_graph`, `eh_search_events`, `eh_write_shared` |
| `/eh:debug` | `eh_query_graph`, `eh_search_events` |
