# Privacy & Data

Event Horizon is designed to run entirely on your machine. This page explains exactly what it does, what it stores, and what it never does.

---

## The short version

- **100% local.** The event server binds to `127.0.0.1` — the loopback interface. Nothing is sent to any remote server.
- **No accounts.** There is no sign-up, no login, no license key.
- **No API keys.** Event Horizon never makes model calls. It does not need — and never asks for — an Anthropic, OpenAI, or any other API key.
- **No telemetry.** No analytics, no crash reporting, no usage tracking, no phone-home.
- **Agents go on without it.** If Event Horizon is closed, your agents run as usual. The hooks give up quietly and store the report for later.

---

## What runs on your machine

| Component | What it is | Network exposure |
|-----------|-----------|------------------|
| Event server | An HTTP server that receives agent hook payloads, run by one of your editor windows | `127.0.0.1:28765` only (loopback) |
| Window link | Keeps your other editor windows up to date. Each window proves itself with a key that only your user account can read | Same port, loopback only |
| WebSocket endpoint | Optional `/ws` for external tools to subscribe to events | `127.0.0.1:<port>/ws` only, [toggleable](configuration.md#eventhorizonwebsocketenabled) |
| MCP server | Exposes the [54 coordination tools](mcp-tools.md) to agents | Local, registered with the agent CLI |
| SQLite databases | Persist events, knowledge and telemetry | Local files, never transmitted |

The server binds to the loopback interface, so it is not reachable from your local network or the internet — only processes on the same machine can reach it.

---

## What gets stored, and where

All editors on your computer share one folder, `~/.event-horizon`, readable only by your user (on macOS and Linux):

| In `~/.event-horizon` | Content |
|------|---------|
| `generation-<n>/session-state.json` (and `.bak`) | Current state of the session: agents, plans, messages, achievements, the access token and more |
| `generation-<n>/event-horizon.db` | Events, knowledge, sessions and costs |
| `generation-<n>/telemetry.sqlite` | Claude Code telemetry |
| `generation-<n>/unsaved-events.json` | Events not yet in the database when the last window closed |
| `current.json` | Names the `generation-<n>` folder in use |
| `window.key` | Key with which your windows recognize each other |
| `outbox/` | [Stored reports](#stored-reports) |
| Hook scripts, `eh-curl.conf`, backups | What the hooks need, including the access token |
| `claude-worker-mcp.json` | How Claude Code workers reach the MCP tools. Contains no secret |

Earlier versions kept data in each editor. It is added to this folder once, and the old files stay untouched.

When [persistence](configuration.md#eventhorizonpersistenceenabled) is enabled (the default), the database contains:

- **Events** — the agent activity stream (tool calls, prompts, task updates)
- **Shared knowledge** — entries written by you or your agents
- **Achievements** — which ones you've unlocked and their tier progress
- **Agent profiles** — success rate, speed, and cost stats per agent type per role

Events are **auto-pruned** after [`eventHorizon.persistence.retentionDays`](configuration.md#eventhorizonpersistenceretentiondays) days (30 by default), on startup.

The **project knowledge graph** is stored separately, per project, in `<project>/.eh/graph.db`. It is built only when you run [`/eh:optimize-context`](skills.md#ehoptimize-context) or call `eh_build_graph` — never in the background. Add `.eh/` to your `.gitignore` so you don't commit it.

To keep no event history, set `eventHorizon.persistence.enabled` to `false`. Events are then not written to a database. The session state is still saved.

### Stored reports

When a hook cannot deliver a report because nothing answers, it stores it in `~/.event-horizon/outbox`. A report can contain prompts and tool input. Event Horizon processes the reports when it is back and deletes them. They are kept for at most 7 days and 50 MB. Files that cannot be read are moved to `outbox/bad` (at most 5 MB). Permission requests are not stored.

---

## What leaves your machine

Nothing, by default.

The two ways data *could* leave are both things **you** initiate:

1. **Export Data** (`Event Horizon: Export Data…`) writes a file to a location you choose. What happens to that file afterward is up to you.
2. **Agent LLM extraction.** If you keep [`eventHorizon.projectGraph.allowAgentLLMExtraction`](configuration.md#eventhorizonprojectgraphallowagentllmextraction) enabled, an agent can call `eh_extract_concepts` to add inferred nodes to the graph. That call runs through *the agent's* model — Event Horizon itself still makes no outbound calls, but the agent does. Disable the setting if you want the graph to stay strictly local-only.

---

## Agent hooks

Connecting an agent writes a hook into that agent's configuration (see [Agent Setup](setup/claude-code.md)). The hook is a small piece of config that tells the agent CLI to `POST` event payloads to `127.0.0.1:28765`.

- The hook only ever talks to localhost.
- If Event Horizon isn't running, the hook gives up within seconds, [stores the report](#stored-reports), and the agent continues normally.
- Removing the extension does not remove the hooks automatically. To fully disconnect, see the **Disconnecting** section in each [agent setup guide](setup/claude-code.md).

---

## Open source

Event Horizon is MIT licensed. The full source — extension host, webview, connectors, renderer — is on [GitHub](https://github.com/HeytalePazguato/event-horizon). You can audit exactly what it does.
