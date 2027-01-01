# Connecting Cursor

Cursor connects to Event Horizon with strong support — hooks, MCP tools, spawning, and full token tracking. The one caveat is file locking.

---

## Connect

1. Open the Event Horizon panel (++ctrl+shift+e++ ++h++).
2. Click **Connect** in the [Command Center control grid](../command-center.md#right-control-grid).
3. Choose **Cursor** and click **Install**.

!!! tip "Auto-detection"
    If `cursor` or `cursor-agent` is on your `PATH` and not yet connected, Event Horizon offers one-click setup on activation. Disable with [`eventHorizon.autoDetect.enabled`](../configuration.md#eventhorizonautodetectenabled).

!!! info "Running Event Horizon inside Cursor"
    Cursor is VS Code-compatible, so the Event Horizon extension itself installs and runs inside Cursor — via the [Open VSX registry](../getting-started.md#1-install-the-extension). You can both *run* Event Horizon in Cursor and *connect* Cursor's agent to it.

---

## What gets installed

| Item | Location |
|------|----------|
| Hook configuration | Cursor's configuration |
| The MCP server registration | Cursor's MCP config |

The hooks send event payloads to `http://127.0.0.1:28765/cursor`. Hooks are re-checked and refreshed on every activation.

---

## Access to the MCP tools

Connecting Cursor in Event Horizon also gives it the [MCP tools](../mcp-tools.md). You do not have to sign in: Event Horizon writes a key for Cursor into `~/.cursor/mcp.json`, which only you can read. Do not share or commit that file while the key is in it.

See the access, and remove it, under [Connected Programs](../configuration.md#connected-programs). After you removed it, connect the agent again in Event Horizon, or sign in: connect **event-horizon** in the MCP settings of Cursor. Then:

1. Your browser opens a page with a code of four characters.
2. Go back to the editor window that you used last. A field is open at the top.
3. Type the code there and press Enter. The code does not belong in the terminal.

---

## Capabilities

| Feature | Supported |
|---------|:---------:|
| Hooks (live event stream) | ✅ |
| MCP tools | ✅ |
| File locking | ⚠️ Not supported |
| Spawnable by an orchestrator | ✅ With the [Cursor agent CLI](#spawn-cursor-workers) |
| Token tracking | ✅ Full |

Cursor agents can orchestrate, and be spawned as workers if the agent CLI is installed. They **cannot hold file locks**, though — so if you run Cursor agents on a shared working tree alongside others, prefer [worktree isolation](../file-locking.md#worktree-isolation) to keep them from colliding.

Cursor appears as a **volcanic planet** in the Universe.

---

## Spawn Cursor workers

Workers run in the Cursor agent CLI, `cursor-agent`. It is a separate program: the `cursor` command only opens the editor, so Event Horizon never uses it for a worker.

1. Install the CLI:

    === "Windows (PowerShell)"

        ```powershell
        irm 'https://cursor.com/install?win32=true' | iex
        ```

    === "macOS / Linux"

        ```bash
        curl https://cursor.com/install -fsS | bash
        ```

2. Sign in to Cursor with `cursor-agent login`.

Workers need no sign-in to Event Horizon. Each gets a key of its own in its environment, which ends with the worker. The entry `event-horizon` in `~/.cursor/mcp.json` has a header that names this variable. Event Horizon adds the header when it starts a Cursor worker, so leave it there. If you start `cursor-agent` yourself, run `cursor-agent mcp login event-horizon` once in each project folder.

Event Horizon finds the CLI on your `PATH` and in the folder of the installer (`%LOCALAPPDATA%\cursor-agent` on Windows, `~/.local/bin` on macOS and Linux). The installer also creates the name `agent`, which Event Horizon does not use because other programs have it too.

!!! warning "Workers run without asking"
    Nobody can answer questions in a worker, so Event Horizon starts the CLI with `--force`. It then runs every tool and shell command that your Cursor permissions do not deny. MCP servers that a repository brings along in `.cursor/mcp.json` are not approved by this.

If a team administrator has turned off **Run Everything**, the CLI refuses to start as a worker.

---

## Verify it's working

1. Start a Cursor agent session inside your workspace.
2. A **volcanic planet** appears in the Universe.
3. Run a prompt — the planet shows a [pulsing ring](../the-universe.md#planet-state-indicators).

---

## Troubleshooting

??? failure "No planet appears"
    - Confirm the Event Horizon panel is open.
    - Re-run **Connect** to rewrite the hook configuration.

??? failure "Cursor workers do not start"
    - **Only the Cursor editor is installed**: install the [agent CLI](#spawn-cursor-workers).
    - **cursor-agent starts the Grok CLI**: `cursor-agent update --channel grok` replaced the Cursor CLI, and Event Horizon cannot start workers with its replacement. To go back, run `cursor-agent update --channel cursor`.
    - **The worker ends at once**: run `cursor-agent login`, then check the **Event Horizon — Agents** output channel.

??? failure "Cursor agents colliding on files with other agents"
    Cursor can't hold file locks, so [`eventHorizon.fileLockingEnabled`](../configuration.md#eventhorizonfilelockingenabled) won't protect Cursor agents. Turn on [`eventHorizon.worktreeIsolation`](../configuration.md#eventhorizonworktreeisolation) instead — each agent works in its own git worktree.

---

## Disconnecting

Remove the Event Horizon hook entry from Cursor's configuration. Re-running **Connect** rewrites it if you want to reconnect later.
