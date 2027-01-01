# Multi-Agent Orchestration

This is the heart of Event Horizon. Instead of you babysitting three terminals, **one agent becomes the project manager** — it plans the work, spawns a team, assigns roles, enforces locks, tracks the budget, retries failures, and reports back.

---

## The core idea

You give one agent a goal. It runs the [`/eh:create-plan`](skills.md#ehcreate-plan) skill:

```
/eh:create-plan Build a REST API with auth, a database layer, and tests
```

That agent **auto-becomes the orchestrator**. It now has elevated MCP tools to spawn agents, assign tasks, monitor the team, and control the budget. It breaks the goal into parallel tasks with dependencies, spawns worker agents in **visible VS Code terminals**, and manages the run to completion.

You watch it happen — on the [Kanban board](operations-dashboard.md#plans-kanban) and in the [Universe](the-universe.md), where the orchestrator wears a golden star and tasks orbit as debris.

!!! note "📷 Screenshot needed"
    *Mid-orchestration: an orchestrator planet with the golden star, three worker planets, the Kanban board showing tasks moving across columns.*

---

## Plans

A **plan** is a structured breakdown of work: a set of tasks, each with dependencies, acceptance criteria, and a verify command.

| Concept | What it is |
|---------|-----------|
| **Task** | A unit of work — claimed by one agent, has a status and a verify step |
| **Dependency** | Task B is *blocked* until task A completes; blocked tasks auto-unblock |
| **Acceptance criteria** | What "done" means for the task — the worker self-checks against this |
| **Verify command** | A command run to confirm the task actually works (tests, build, lint) |

Plans live in the [Operations Dashboard → Plans tab](operations-dashboard.md#plans-kanban) as a Kanban board with a dependency DAG. They're created and managed through skills and [MCP tools](mcp-tools.md#plans-and-tasks) — you don't hand-edit them.

### Verify commands

The text of a verify command comes from the plan file, which can be part of a repository of somebody else. So Event Horizon asks before it runs a command for the first time in a project:

| Answer | What happens |
|--------|--------------|
| **Run Once** | The command runs for this call. The next call asks again |
| **Always Allow** | This exact text runs in this project without a question. A changed text asks again |
| **Refuse** | The command does not run. The agent is told, and the task keeps its status |

- The question appears in the window that has the project of the plan open, otherwise in the window that hosts the [shared session](windows-and-projects.md).
- A long command, one with several lines or one with unusual characters is opened in a tab first. Each line has a number, and characters that are invisible or look like others are shown by their code, for example `<U+202E>`.
- Without an answer, the agent gets an error after 30 seconds and can go on with other work. The question stays open, and your answer counts for the next call of `eh_verify_task` within a day.
- The command runs in the project folder. Tokens, keys and passwords in environment variables with usual names, such as `GITHUB_TOKEN`, are not passed on. Apart from that it can do all that you can do, so read it first.

Allowed commands are listed in the settings window of the tab, where you can remove them. For unattended runs, turn the questions off with [`eventHorizon.verifyCommands.ask`](configuration.md#eventhorizonverifycommandsask).

### Plan scope

- **Workspace knowledge** persists across sessions and plans.
- **Plan knowledge** lives with the plan and is archived or deleted with it.

---

## Roles

Every agent can be assigned a **role** that shapes what work it picks up and how. Six are built in:

| Role | Specializes in |
|------|----------------|
| **researcher** | Exploring the codebase, gathering context, producing findings |
| **planner** | Breaking goals into structured plans |
| **implementer** | Writing the code |
| **reviewer** | Reviewing changes for correctness, style, edge cases |
| **tester** | Writing and running tests |
| **debugger** | Diagnosing bugs and applying minimal fixes |

Two more — **orchestrator** and **context-optimizer** — are claimed by behaviour rather than assigned.

### Custom roles

Define your own with the [`eventHorizon.roles.custom`](configuration.md#eventhorizonrolescustom) setting — each custom role maps to a set of skills and a block of markdown instructions sent to the agent when it takes the role. Map roles to default agent types with [`eventHorizon.roles.assignments`](configuration.md#eventhorizonrolesassignments), e.g. `{ "researcher": "claude-code", "reviewer": "copilot" }`.

### The profiler

Event Horizon tracks **success rate, speed, and cost per agent type per role** over time. That profile data — visible in the [Roles tab](operations-dashboard.md#roles) — feeds **smart task recommendations**: when there's work to assign, agents are scored by role match, historical performance, and current load.

---

## Spawning workers

The orchestrator spawns workers with the [`eh_spawn_agent`](mcp-tools.md#orchestration) MCP tool. Key things to know:

- Spawned agents run in **visible VS Code terminals** — full transparency. Click any planet to focus its terminal.
- A worker opens in the window that has its project open and can be stopped from any window. For a terminal in another window, Event Horizon tells you which window that is.
- A worker ends when its window closes or is reloaded. After 10 seconds its unfinished tasks are free again. See [Workers](windows-and-projects.md#workers).
- Worker agent type defaults to the orchestrator's own runtime (a Claude Code orchestrator spawns Claude Code workers) unless explicitly overridden.
- Workers need the command line program of their agent: `claude`, `opencode` or `cursor-agent`. The Cursor editor alone is not enough, see [Spawn Cursor workers](setup/cursor.md#spawn-cursor-workers). GitHub Copilot cannot be spawned.
- Terminal focus behaviour is controlled by [`eventHorizon.spawnTerminalFocus`](configuration.md#eventhorizonspawnterminalfocus): keep them in the background, focus immediately, or focus only when the worker needs you.

You can also spawn an agent manually from the **Spawn** button in the [Command Center control grid](command-center.md#right-control-grid).

### The watchdog

Spawned workers that go silent — stuck on a permission prompt, hung — are **auto-failed** after [`eventHorizon.watchdog.timeoutMinutes`](configuration.md#eventhorizonwatchdogtimeoutminutes) minutes (10 by default). The orchestrator is notified through the message queue so it can retry or reassign. Set the timeout to `0` to disable.

---

## Task lifecycle

```
available → claimed → in progress → done
                          ↓
                       failed → retried (with model escalation)
```

- **Atomic claiming** — a task can only be claimed by one agent; no duplicate work.
- **Dependency resolution** — completing a task auto-unblocks everything that depended on it.
- **Cascade failure with auto-retry** — a failed task is retried, escalating the model each time (a cheap model fails → a stronger one retries → the strongest escalates). See [Budget & Cost](budget.md#tiered-model-selection).

---

## Coordination primitives

Orchestration is built on a handful of [MCP tools](mcp-tools.md) that any agent can use, orchestrator or not:

- **[Messaging](mcp-tools.md#messaging)** — `eh_send_message` / `eh_get_messages` for agents to talk to each other. Read with `kind: "peer"` to see agent traffic without Event Horizon's own notices, and claim a name with `eh_claim_handle` so peers can reach you at an address that survives a restart. Agents that claim a task are given one automatically (`<role>-<task-id>`).
- **[File locking](file-locking.md)** — hard-block conflicting writes.
- **[Shared knowledge](knowledge-graph.md#shared-knowledge)** — a live context base humans and agents both write to.
- **[Heartbeats](mcp-tools.md#heartbeat-and-worktrees)** — `eh_heartbeat` keeps an agent marked alive.

---

## Running orchestration yourself

You don't have to memorize tool names. The [bundled skills](skills.md) wrap the common workflows:

| You want to… | Run |
|--------------|-----|
| Create a plan | [`/eh:create-plan`](skills.md#ehcreate-plan) |
| Manage a plan as orchestrator | [`/eh:orchestrate`](skills.md#ehorchestrate) |
| Work tasks from a plan | [`/eh:work-on-plan`](skills.md#ehwork-on-plan) |
| Check where a plan stands | [`/eh:plan-status`](skills.md#ehplan-status) |
| Verify completed tasks | [`/eh:verify-task`](skills.md#ehverify-task) |
