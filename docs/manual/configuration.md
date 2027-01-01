# Configuration Reference

Every Event Horizon setting, grouped by area. Settings live under the **Event Horizon** section of VS Code Settings (++ctrl+comma++ → search "Event Horizon"), or you can edit `settings.json` directly.

!!! tip "Workspace vs. user settings"
    Most settings work at either the user level (all projects) or the workspace level (one project); exceptions are noted. File-locking changes need a hook reinstall, noted per setting.

!!! info "Several windows"
    All windows share [one session](windows-and-projects.md). Settings that act on the whole session count as set in the window that hosts it, so keep the same values in all your editors.

---

## Connected Programs

Open the settings window of Event Horizon (the gear in the tab) and scroll to **Connected Programs**. This is not a VS Code setting: the list belongs to the [shared session](windows-and-projects.md) and is the same in all windows.

- **The list** shows every program that may use the [MCP tools](mcp-tools.md), with its name, whether it is an agent that you connected, signed in or uses a key, since when, and when it was last used. **Remove** ends its access at once. Programs that you refused are in the list too; remove one to be asked about it again. Agents that you connect in Event Horizon get their access without a sign-in. If you remove it, it stays removed until you connect the agent again.
- **Ask About New Programs** is on by default. Off means that every new program is refused without a question. Programs in the list keep their access.
- **Create Key** is for a program that cannot sign in through the browser. Enter its name, copy the key and put `Authorization: Bearer <key>` into the headers of its MCP settings, with the address `http://127.0.0.1:28765/mcp`. You see the key only once. The command **Event Horizon: Create Key for an MCP Program** does the same. Make one key for each program.

When another program signs in, the browser shows a code. Type it into the field at the top of your editor window, and only if you have just started the sign-in. The code does not belong in the terminal. After three wrong codes the program is not connected.

---

## File management & isolation

### eventHorizon.fileLockingEnabled

**Type:** boolean &middot; **Default:** `false`

Hard-block conflicting writes — an agent must acquire a lock before writing a file, and a second agent's write is stopped while the lock is held. **Requires reinstalling hooks** (reconnect your agents after toggling). See [File Locking](file-locking.md#file-locking).

### eventHorizon.worktreeIsolation

**Type:** boolean &middot; **Default:** `false`

Give each spawned agent its own git worktree — a separate working copy of the repo on its own branch. Eliminates file conflicts entirely. Works with any git host. For workers that an orchestrator starts, the value of the window that hosts the [shared session](windows-and-projects.md) counts. Disable if you don't want the extra branches. See [File Locking → Worktree isolation](file-locking.md#worktree-isolation).

---

## Appearance

### eventHorizon.animationSpeed

**Type:** number &middot; **Default:** `1` &middot; **Range:** 0.25–3.0

Animation speed multiplier for the whole Universe view. `0.25` is slow-mo, `3.0` is fast-forward.

### eventHorizon.fontSize

**Type:** string &middot; **Default:** `default` &middot; **Options:** `small` (87%), `default`, `large` (115%)

UI font size for the Event Horizon panel — affects all text in both views.

### eventHorizon.defaultView

**Type:** string &middot; **Default:** `universe` &middot; **Options:** `universe`, `operations`

Which view opens when you open Event Horizon — the cosmic [Universe](the-universe.md) or the [Operations dashboard](operations-dashboard.md).

### eventHorizon.planShowAllColumns

**Type:** boolean &middot; **Default:** `false`

Show all Kanban columns in the [Plan tab](operations-dashboard.md#plans-kanban), including empty ones.

### eventHorizon.achievementsEnabled

**Type:** boolean &middot; **Default:** `true`

Enable [achievement](achievements.md) medals and toast notifications.

---

## Agent colors

Per-agent-type planet colour. Each takes a hex colour string.

| Setting | Default | Agent type |
|---------|---------|-----------|
| `eventHorizon.agentColors.claudeCode` | `#88aaff` | Claude Code |
| `eventHorizon.agentColors.copilot` | `#cc88ff` | GitHub Copilot |
| `eventHorizon.agentColors.opencode` | `#88ffaa` | OpenCode |
| `eventHorizon.agentColors.cursor` | `#44ddcc` | Cursor |
| `eventHorizon.agentColors.unknown` | `#aaccff` | Unrecognized agents |

---

## Agent sizes

Per-agent-type planet size multiplier. **Range:** 0.4–2.0.

| Setting | Default | Agent type |
|---------|---------|-----------|
| `eventHorizon.agentSizes.claudeCode` | `1.35` | Claude Code |
| `eventHorizon.agentSizes.copilot` | `0.72` | GitHub Copilot |
| `eventHorizon.agentSizes.opencode` | `1.0` | OpenCode |
| `eventHorizon.agentSizes.cursor` | `0.92` | Cursor |
| `eventHorizon.agentSizes.unknown` | `1.12` | Unrecognized agents |

---

## Orchestration

### eventHorizon.spawnTerminalFocus

**Type:** string &middot; **Default:** `focus-on-interaction` &middot; **Options:** `background`, `focus`, `focus-on-interaction`

When an orchestrator [spawns a worker](orchestration.md#spawning-workers), how to handle the new terminal:

- `background` — leave it in the background
- `focus` — focus it immediately
- `focus-on-interaction` — focus it only when the worker needs your input

### eventHorizon.verifyCommands.ask

**Type:** boolean &middot; **Default:** `true` &middot; **User settings only**

Ask before a [verify command](orchestration.md#verify-commands) of a plan runs for the first time in a project. Turn it off only for unattended runs with plans that you trust: every agent can then run any command through a plan.

The setting works only in your user settings. A value in the settings of a workspace is ignored, so a repository cannot turn the questions off. With several editors, the value of the editor that hosts the [shared session](windows-and-projects.md) counts.

### eventHorizon.roles.custom

**Type:** array &middot; **Default:** `[]`

Define [custom roles](orchestration.md#custom-roles) beyond the six built-in ones. Each entry needs an `id`, `name`, and `description`, and may also carry a `skills` array and a markdown `instructions` block sent to the agent when it takes the role.

### eventHorizon.roles.assignments

**Type:** object &middot; **Default:** `{}`

Map role IDs to default agent types, e.g. `{ "researcher": "claude-code", "reviewer": "copilot" }`.

### eventHorizon.watchdog.timeoutMinutes

**Type:** number &middot; **Default:** `10` &middot; **Range:** 0–120

Auto-fail spawned workers that haven't emitted any event for this many minutes — likely stuck on a permission prompt or hung. The orchestrator is notified via the message queue. Set to `0` to disable. Interactive-mode workers are always excluded.

---

## Budget & context

### eventHorizon.budgetWarningThreshold

**Type:** number &middot; **Default:** `0.8` &middot; **Range:** 0.1–1.0

Show a [budget](budget.md) warning when plan spending reaches this fraction of the budget. `0.8` = 80%.

### eventHorizon.contextOptimizer.threshold

**Type:** number &middot; **Default:** `3000` &middot; **Range:** 500–20000

Token threshold for context-optimization suggestions. A notification appears when your instruction files (`CLAUDE.md`, `.cursorrules`, etc.) exceed this estimated token count.

### eventHorizon.contextGauge.enabled

**Type:** boolean &middot; **Default:** `true`

Show the [context fuel gauge](the-universe.md#context-fuel-gauge) — a 270° arc on each planet — shifting cyan → amber → red as the agent's context window fills.

### eventHorizon.contextGauge.windowSize

**Type:** number &middot; **Default:** `200000` &middot; **Range:** 1000–2000000

Estimated context window size in tokens, used to compute the fuel gauge. Default is 200,000 (Claude Sonnet/Opus).

---

## Knowledge

### eventHorizon.knowledge.autoDiscover

**Type:** boolean &middot; **Default:** `true`

Scan workspace instruction files (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `copilot-instructions.md`, `.claude/rules/*.md`) on activation and on change, and surface them in the [Knowledge tab](knowledge-graph.md#auto-discovered-knowledge) tagged `source: auto`. Auto entries get a tier (L1 for root instructions, L2 for rules) and never overwrite user- or agent-authored entries.

### eventHorizon.knowledge.interceptReads

**Type:** boolean &middot; **Default:** `true`

When a Claude Code agent reads a file that is in shared knowledge and has not changed on disk since the entry was written, answer the first read with the stored summary instead of the full file. Running Read again on the same path returns the full contents, so the file stays editable. Each agent is intercepted at most once per file until the entry changes. Secret files are never intercepted.

---

## Persistence

### eventHorizon.persistence.enabled

**Type:** boolean &middot; **Default:** `true`

Enable SQLite persistence for events and knowledge. Disable to run ephemerally — events are lost on reload. See [Privacy & Data](privacy.md#what-gets-stored-and-where).

### eventHorizon.persistence.retentionDays

**Type:** number &middot; **Default:** `30` &middot; **Range:** 1–365

How many days to retain persisted events before auto-pruning on startup.

---

## Claude Code telemetry

### eventHorizon.claudeTelemetry.enabled

**Type:** boolean &middot; **Default:** `true`

Have Claude Code send its own cost and usage through OpenTelemetry, so agent cost is measured rather than estimated. Writes per-signal `OTEL_*` variables into the `env` block of `~/.claude/settings.json` with prompt and tool-content capture off, and restores the previous values when turned off. See [Measured cost](setup/claude-code.md#measured-cost-opentelemetry).

### eventHorizon.telemetry.retentionDays

**Type:** number &middot; **Default:** `7`

Days of Claude Code telemetry rollups and log records to keep in `telemetry.sqlite`. Older data is removed at startup. **Event Horizon: Delete Stored Claude Code Telemetry** removes all of it.

### eventHorizon.claudeStatusLine.mode

**Type:** `chain` | `always` | `off` &middot; **Default:** `chain`

How Event Horizon reads Claude Code's statusLine data (its session cost, prompt-cache hit ratio and context usage). `chain` wraps your existing statusLine and installs nothing if you have none, because a custom statusLine hides Claude Code's footer keyboard hints. `always` also installs a compact `[model] ctx % · $cost` line. `off` removes the bridge and restores your original. See [statusLine bridge](setup/claude-code.md#statusline-bridge).

---

## WebSocket

### eventHorizon.websocket.enabled

**Type:** boolean &middot; **Default:** `true`

Enable the WebSocket endpoint at `/ws` for bidirectional agent communication. External tools can connect to `ws://127.0.0.1:<port>/ws` and receive debounced event broadcasts. Loopback only.

---

## Auto-detection

### eventHorizon.autoDetect.enabled

**Type:** boolean &middot; **Default:** `true`

On activation, scan `PATH` for installed agent CLIs (`claude`, `opencode`, `cursor`) and offer one-click hook setup for any found without configured hooks.

---

## Project graph

See [Shared Knowledge & Project Graph](knowledge-graph.md#tuning-the-scan) for context.

### eventHorizon.projectGraph.enabled

**Type:** boolean &middot; **Default:** `true`

Master switch for the [project graph](knowledge-graph.md#the-project-graph) of each project. The graph is built only on user invocation — nothing runs in the background.

### eventHorizon.projectGraph.maxFiles

**Type:** number &middot; **Default:** `5000` &middot; **Range:** 100–100000

Cap on file count for a workspace scan. Workspaces over this size require manual confirmation.

### eventHorizon.projectGraph.includeMarkdown

**Type:** boolean &middot; **Default:** `true`

Extract concepts (headings, links, identifier references) from markdown files.

### eventHorizon.projectGraph.allowAgentLLMExtraction

**Type:** boolean &middot; **Default:** `true`

Allow agents to add `INFERRED` nodes via the `eh_extract_concepts` MCP tool. Event Horizon itself never makes outbound model calls — but the agent does, on its own tokens. Disable to keep the graph strictly local-only.

### eventHorizon.projectGraph.maxFileSizeKb

**Type:** number &middot; **Default:** `256` &middot; **Range:** 16–8192

Skip files larger than this (KB) during scans. 256 KB comfortably fits hand-written source while excluding inline-bundled vendor scripts.

### eventHorizon.projectGraph.canvasMaxNodes

**Type:** number &middot; **Default:** `5000` &middot; **Range:** 200–50000

Max nodes rendered on the [Project Graph canvas](knowledge-graph.md#the-project-graph-canvas) at once. The canvas uses a Barnes-Hut layout with viewport culling, so thousands stay responsive — but 50k+ node monorepos can saturate the renderer. Lower this if pan/zoom feels sluggish; raise it to see the full graph.
