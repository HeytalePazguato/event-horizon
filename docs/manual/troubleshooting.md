# Troubleshooting & FAQ

Common problems and their fixes. If your issue isn't here, check the [GitHub issues](https://github.com/HeytalePazguato/event-horizon/issues).

---

## Connection problems

### No planet appears when I start an agent

Work through these in order:

1. **Is the panel open?** The extension activates when you open the Event Horizon panel. Open it (++ctrl+shift+e++ ++h++) and start the agent again.
2. **Is the agent connected?** Open the [connection wizard](getting-started.md#3-connect-an-agent) (Command Center → Connect) and re-install for your agent type.
3. **Is the agent running inside your workspace?** Agents are matched to the universe by their working directory.
4. **What does the status bar say?** Hover the Event Horizon item. If it reports a problem, see [Status messages](#status-messages).
5. **Check the hook exists.** See the per-agent setup guide for where the hook lives ([Claude Code](setup/claude-code.md), [OpenCode](setup/opencode.md), [Copilot](setup/copilot.md), [Cursor](setup/cursor.md)).

### Status messages

The tooltip of the Event Horizon status bar item shows the state of the [shared session](windows-and-projects.md). Problems are also shown once as a notification. Event Horizon keeps trying on its own, every few seconds.

| Message | Meaning | What to do |
|---------|---------|------------|
| `Connecting to the shared session.` | The window is starting. | Wait a moment. |
| `Reconnecting to the shared session.` | The host window has gone and another one is taking over. | Wait a moment. |
| `Shared with N other windows. This window hosts the session.` | Normal. | Nothing. |
| `Shared with N other windows. Another window hosts the session.` | Normal. | Nothing. |
| `Event Horizon: a window with an older version uses port 28765. Reload all windows.` | A window still runs a version before 3.5. | Run **Developer: Reload Window** in every editor window. |
| `Event Horizon: this window runs an older version than the others. Update Event Horizon here and reload this window.` | This editor has an older version installed than the host. | Update the extension in this editor, then choose **Reload Window**. |
| `Event Horizon: <editor> runs an older version. Update Event Horizon there and reload its windows.` | Another editor, which hosts the session, is older. | Update the extension in that editor and reload its windows. |
| `Event Horizon: the host window in <editor> does not answer. Reload it or close it.` | The host window hangs. Nothing can take over while it holds the port. | Reload or close that window. If it does not react, end its process (see below). |
| `Event Horizon: the window in <editor> on port 28765 does not answer. This window does not receive agent events.` (or `window or program`) | Whatever has the port does not answer. | Reload or close that window, or end the program (see below). |
| `Event Horizon: port 28765 is used by another window or program. This window does not receive agent events.` | Another program has the port. | Close that program (see below). |
| `Event Horizon: could not connect to the shared session on port 28765.` followed by a reason | The window cannot join or start the session. | Follow the reason. Then run **Developer: Reload Window**. |

Two reasons that can follow the last message:

- `Damaged window key: <file>. Delete the file and reload all windows.` Do what it says.
- `The shared data could not be opened.` Check that your user can read and write `~/.event-horizon`.

A separate message, `the saved history could not be read and is not updated`, names a database file that is damaged. Event Horizon leaves that file as it is. Move it away to start a new history.

### Port already in use

Event Horizon always uses port `28765`. It does not pick another port, so agent hooks always find it. Your editor windows share that port; only **another program** can take it away.

1. Find the process ID (PID) that uses the port.
    - **Windows:** open a terminal and run `netstat -ano | findstr 28765`. The number at the end of the `LISTENING` line is the PID. Open **Task Manager**, go to the **Details** tab and find that PID.
    - **macOS and Linux:** run `lsof -i :28765`. The `PID` column holds the process ID, and `COMMAND` shows the program name.
2. Check the name first, so you do not stop the wrong program. Then close it, or end the process.
3. Wait a few seconds. One of your windows takes the port by itself.

You do not need to reconnect your agents. Their hooks already point at `28765`.

### A call failed once when I closed a window

That can happen at the moment another window takes over. Run the call again. See [What to expect at a switch](windows-and-projects.md#what-to-expect-at-a-switch).

### Agents in WSL, a container or over SSH are missing

Those systems have a session of their own. Open the Event Horizon panel in the window that is connected to that system.

### My agent connected, then went gray

A gray status dot means **lost** — no heartbeat for over five minutes. Usually the agent's process ended without a clean shutdown (terminal killed, crash).

- If the agent is genuinely done, run **Event Horizon: Clear Stale Agents** to remove it.
- If it should still be alive, check the agent's terminal — it may have hit a permission prompt or crashed.

---

## Agent spawning problems

### A worker disappeared after I reloaded a window

Workers end with the window that holds their terminal, also on a reload. Their unfinished tasks become free after 10 seconds, and the worktree stays on disk.

### An agent says it may not change a project

Agents of other workspaces may only read a project and send messages. Open both folders in one window, or let the plan's orchestrator give the agent a task. See [Access between projects](windows-and-projects.md#access-between-projects).

### Knowledge entries show `No project`

These are older entries whose project is not known. No agent receives them until you assign them in the [Knowledge tab](knowledge-graph.md#shared-knowledge).

### Spawned workers exit immediately

- Check the **Event Horizon — Agents** output channel — Event Horizon captures the last several KB of a failed spawn's output there.
- For **Claude Code**: expired OAuth tokens cause silent exit-1. Event Horizon shows a notification with an **Open Claude Terminal** button — re-authenticate there.
- For **Windows**: paths with spaces and `.cmd` shims were a historical failure source — make sure the extension is up to date.

### Spawned workers get stuck

The [watchdog](orchestration.md#the-watchdog) auto-fails workers silent for [`eventHorizon.watchdog.timeoutMinutes`](configuration.md#eventhorizonwatchdogtimeoutminutes) minutes and notifies the orchestrator. If workers get stuck often, they're probably hitting permission prompts — adjust the agent's permission settings, or use [`eventHorizon.spawnTerminalFocus`](configuration.md#eventhorizonspawnterminalfocus) set to `focus-on-interaction` so you see them.

### Copilot won't pick up spawned work

Expected — [GitHub Copilot is not spawnable](setup/copilot.md#capabilities). An orchestrator can't launch a Copilot worker. Drive Copilot yourself; it can still claim and update plan tasks.

---

## Visualization problems

### File-collision lightning never shows

Lightning arcs only draw when two agents touch the **same file**. If you expect collisions and see none, confirm both agents are actually working in the same directory (check the [File Activity](operations-dashboard.md#file-activity) heatmap).

### The view feels sluggish

- Lower [`eventHorizon.animationSpeed`](configuration.md#eventhorizonanimationspeed) — or raise it; either way it re-tunes the ticker load.
- For a slow [Project Graph canvas](knowledge-graph.md#the-project-graph-canvas), lower [`eventHorizon.projectGraph.canvasMaxNodes`](configuration.md#eventhorizonprojectgraphcanvasmaxnodes).

### Ships never appear between agents

Ships mean two agents are [cooperating](the-universe.md#ships-data-transfers-between-agents): they work in the same workspace, which is the same project or two folders open in one window. If no ships fly, confirm both report a real `cwd` (not the filesystem root). OpenCode occasionally reports `/`. Event Horizon uses the open folder instead only when a single folder is open in all windows.

---

## Knowledge graph problems

### "No project graph yet"

The graph is **never built automatically**. Run [`/eh:optimize-context`](skills.md#ehoptimize-context) in any connected agent to build it.

### The graph has stale or missing files

`/eh:optimize-context` always rebuilds from scratch, so re-running it fixes stale rows. If specific files are missing, they may be over [`eventHorizon.projectGraph.maxFileSizeKb`](configuration.md#eventhorizonprojectgraphmaxfilesizekb), or in a skipped vendor/generated directory.

### "Open a folder in VS Code" message

Each project has its own graph at `<project>/.eh/graph.db`. Event Horizon needs to know which project is meant: open the folder, or pass `cwd` in the tool call.

### The graph shows files of another folder

An older graph was shared by several folders. Build it again with `/eh:optimize-context`.

---

## FAQ

??? question "Does Event Horizon slow my agents down?"
    Hardly. The hooks send a short request to localhost and give up within seconds. If Event Horizon is closed, the agent continues, and the report is stored for later. See [Stored reports](privacy.md#stored-reports).

??? question "Does it need an API key or account?"
    No. Event Horizon never makes model calls and has no accounts. See [Privacy & Data](privacy.md).

??? question "Does it send my code anywhere?"
    No. Everything runs on `127.0.0.1`. The only ways data leaves are things you initiate — see [What leaves your machine](privacy.md#what-leaves-your-machine).

??? question "Can I use it without git?"
    Yes. Only [worktree isolation](file-locking.md#worktree-isolation) needs git. File locking, visualization, orchestration, and the knowledge graph all work in any folder.

??? question "Can different agent types work together?"
    Yes — it's a first-class workflow. A Claude Code orchestrator can spawn OpenCode workers, agents of different types exchange [ships](the-universe.md#ships-data-transfers-between-agents) and [messages](mcp-tools.md#messaging), and they all share one plan and knowledge base.

??? question "Where is my data stored?"
    Events, knowledge, plans, achievements and profiles go in `~/.event-horizon`, shared by all editors. Each project graph goes in `<project>/.eh/graph.db`. Nothing is transmitted. See [Privacy & Data](privacy.md#what-gets-stored-and-where).

??? question "How do I fully remove it?"
    Uninstall the extension, then remove the hooks from each connected agent (the per-agent [setup guides](setup/claude-code.md#disconnecting) cover this) and optionally delete the `.eh/` folder from your workspaces.

??? question "It works in VS Code — does it work in Cursor / VSCodium / Windsurf?"
    Yes. Event Horizon is published to [Open VSX](getting-started.md#1-install-the-extension) for VS Code-compatible editors. See the [Cursor setup guide](setup/cursor.md) for the one editor that's both a host and a connectable agent.

---

## Getting more help

- **Output channels** — `Event Horizon — Agents` captures spawn diagnostics.
- **Events tab** — the [searchable event log](operations-dashboard.md#events-logs) is the source of truth for what actually happened.
- **GitHub** — [report an issue](https://github.com/HeytalePazguato/event-horizon/issues) with the relevant output-channel text attached.
