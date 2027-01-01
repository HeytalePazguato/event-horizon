# Windows & Projects

You can work with several editor windows and several projects at once. This page explains what they share and what stays separate.

---

## One session for all windows

All local windows of all VS Code based editors on your computer share one Event Horizon session on port `28765`. Every Event Horizon tab shows the same agents, plans and history.

- One window **hosts** the session. It receives the agents' reports and saves the data. The others follow it.
- When the host window is closed or crashes, another window takes over in well under a second. Agents and tabs go on.
- The tooltip of the status bar item shows how many other windows share the session and whether this window hosts it. See [Status messages](troubleshooting.md#status-messages).

Windows in **WSL**, in **dev containers** and over **SSH** run on another system. Each of these systems has a session and data of its own.

!!! warning "After updating to 3.5"
    Reload every open editor window once (**Developer: Reload Window**). All windows must run 3.5 or later. A window that still runs an older version keeps the port or cannot join.

### What to expect at a switch

- A tool call of an agent can fail once at the moment of the switch. Repeating it works.
- Reports that hooks make while nothing answers are stored and processed later. See [Stored reports](privacy.md#stored-reports).
- A host window that hangs but does not end blocks the takeover. Reload it or close it.
- If the **only** open window crashes, up to one minute of history can be missing, and up to two minutes of telemetry.

### Settings

Settings belong to each editor, but some of them act on the whole session. For those, the value of the hosting window counts, for example file locking, the questions about verify commands, budget warning threshold and context window size. Keep them in your user settings, with the same value in every editor.

---

## Where the data is

The session keeps its data in `~/.event-horizon`, for all editors together. See [Privacy & Data](privacy.md#what-gets-stored-and-where) for the files.

Earlier versions kept data in each editor. On the first start with 3.5, the data of each editor is added once, when one of its windows joins. The old files are only read and stay as they are.

---

## Projects and workspaces

A **project** is the open folder that contains the agent's working directory. If no open folder contains it, it is the nearest folder with a git repository. A git worktree belongs to the project of its main repository.

Two projects are in the **same workspace** when one window has both open. Lying in the same parent folder on disk is not enough. To let agents of two projects change both, open the two folders in one window.

### What follows all windows

Plans and instruction files (`CLAUDE.md`, `AGENTS.md` and so on) are read from the folders of all open windows. Cooperation ships fly only between agents of one workspace.

### Access between projects

Agents of other workspaces may **read** a project and **send messages**, but not change it. Changing covers loading and updating plans, claiming tasks, writing knowledge, building the graph, and starting or stopping workers.

An agent may change a project when:

- it works in that project or in the same workspace, or
- it orchestrates the plan, or the plan's orchestrator started it or gave it a task in it.

Four tools return only results of the agent's own workspace at first: event search, file activity, traces and cached file reads. If they leave out results of other projects, the answer names these projects. To read one of them, the agent passes its name or folder as `project`.

A refused call returns an error that names the project. To ask for something, send a message with `eh_send_message`. Your own actions in the tab are not restricted.

- **Lending a task:** `eh_auto_assign` skips agents of other workspaces. The orchestrator can give such an agent a task by name with `eh_reassign_task`.
- **File locks, messages and roles** work across all projects.
- **Agents without hooks:** Event Horizon does not know their folder. With several projects open, they pass `cwd` when they change something.

!!! info "This guards against mistakes"
    It keeps agents out of each other's way. It is not protection against a hostile program: an agent states its own ID and folder.

---

## Knowledge per project

Workspace knowledge belongs to a project. An agent receives the entries of its own project and the entries for **All projects**. It can read another project with the `project` parameter of `eh_read_shared`. Each project holds up to 200 entries. See [Shared knowledge](knowledge-graph.md#shared-knowledge).

---

## One graph per project

Each project has its own [project graph](knowledge-graph.md#the-project-graph) in `<project>/.eh/graph.db`. In a window with several folders, the tab shows the graph of the first folder.

If several folders shared one graph before, that graph still holds entries of the other folders. Build it again with `/eh:optimize-context` in each project.

---

## Workers

A [spawned worker](orchestration.md#spawning-workers) opens in the window that has its project open. It can be stopped from any window. Its terminal belongs to that window, so the worker ends when the window closes **or is reloaded**. After 10 seconds its unfinished tasks are free to claim again, and the orchestrator is told. Its git worktree stays on disk.
