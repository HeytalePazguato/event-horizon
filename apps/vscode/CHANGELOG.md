# Changelog

All notable changes to the Event Horizon VS Code extension will be documented in this file.

## [Unreleased]

## [3.5.0] — 2027-01-01

### After updating
- **Reload every open editor window once.** All windows must run this version.
- **Restart OpenCode and running Claude Code sessions once.** They still hold the old access token.
- **Agents that you connected need no sign-in.** Claude Code, OpenCode, Cursor and Copilot get a key by themselves. Any other program that uses the MCP tools signs in once: the browser shows a code, and you type it into the field at the top of your editor. For a program that cannot sign in, create a key and add `Authorization: Bearer <key>` to its MCP headers.
- **Turn off `eventHorizon.verifyCommands.ask`** if your agents run unattended. Otherwise the first use of each verify command waits for your answer.
- **Build project graphs again** with `/eh:optimize-context`, once per project. Older graphs still open, but their calls and imports are incomplete.

### Added
- **All your windows share one Event Horizon.** Every local window of every VS Code based editor shows the same agents, plans and history. When the window that hosts the session is closed or crashes, another takes over in well under a second. Windows in WSL, containers and SSH have a session of their own.
- **The status bar tooltip shows the session.** It says how many windows share it, and a message tells you what to do about an outdated window, a window that hangs, or another program on the port.
- **Agent reports are no longer lost when Event Horizon is not reachable.** Hooks of Claude Code, Cursor, Copilot and OpenCode store them in `~/.event-horizon/outbox`, for at most 7 days and 50 MB. Event Horizon reads them when it is back. Permission requests are not stored.
- **Keys for programs that cannot sign in through the browser.** Create one in the settings window or with the command "Event Horizon: Create Key for an MCP Program".
- **"Connected Programs" in the settings window** lists all programs and keys. Remove ends access at once.

### Changed
- **Connecting an agent gives it the MCP tools without a sign-in.** The key is in the agent's user settings, which only you can read; do not share or commit that file. Disconnecting the agent removes the key and the MCP entry.
- **Copilot no longer needs an entry in `.vscode/mcp.json`** from VS Code 1.101 on. Event Horizon removes the one it added to your open projects.
- **Claude Code, OpenCode and Cursor workers need no MCP sign-in.** Each gets its own key, which ends with the worker.
- **Your data is now in `~/.event-horizon`, for all editors together.** On the first start the data of each editor is added once. The old files stay untouched.
- **Agents of other workspaces can read and message, not change.** Projects are in the same workspace when one window has both open. Workers and agents that a plan's orchestrator assigned may work in its plan. This prevents mistakes; it is not protection against a hostile program.
- **Shared knowledge belongs to a project.** Agents get the entries of their own project and those for all projects, and can read another with the `project` parameter. Older entries with an unknown project are listed under `No project` in the Knowledge tab and reach no agent until you assign them.
- **Each project has its own project graph.** The graph tools use the caller's project and accept `cwd`. In a window with several folders the tab shows the first.
- **Workers open in the window of their project** and can be stopped from any window. They end when that window closes or reloads, and their unfinished tasks are free again after 10 seconds.
- **Plans, instruction files and cooperation ships follow the folders of all windows.** Ships fly only between agents of one workspace.
- **Tools without `plan_id` use the agent's own plan.** That is the plan where it holds a task, then one it orchestrates, then the latest of its project. If there is none, the tool returns an error that lists the available plans. Before, it used the most recently loaded plan, even one of another project.
- **Event search, traces, file activity and cached reads return results of the agent's own workspace.** Pass `project` to read another one.
- **The project graph saves tokens.** Answers of `eh_query_graph` are much shorter: names with lines, relative paths, one step of callers by default and the rest in parts. `node_id` also accepts names and `path:line`. Programs that read the old answer format must be adapted.
- **Graph search understands plain words** and ranks the results, also in the Knowledge tab.
- **`eh_curate_context` keeps its whole answer within `token_budget`** and says what was cut. Before, large answers could exceed it many times over.
- **Graph answers say when files changed since the scan**, and the skills tell agents when the graph costs less than a text search.
- **Other tool answers use fewer tokens too.** Event search, traces, file activity and cached reads describe each agent once, use relative paths, join repeated entries and return long texts in parts. All tools answer with compact JSON.
- **`eh_verify_task` runs in the plan's project folder**, not in the first folder of the window.
- **Event Horizon starts with every editor window**, shortly after the editor is ready. Before, it started only when you ran one of its commands, such as opening its tab. Every window can now take over, and its projects are known.
- **Cursor workers run with `--force`**, because nobody can answer questions in a worker. They run every tool that your Cursor permissions do not deny. MCP servers that a repository brings along are not approved by this.
- **Event Horizon always uses port 28765.** It no longer moves to another port when 28765 is busy, so agent hooks always find it. If another program uses the port, your windows show a message and do not receive agent events until it is free. `docs/manual/troubleshooting.md` explains how to find and close that program.

### Removed
- **Crush no longer replaces a missing OpenCode.** It does not know the options that were used, so it never worked.
- **The `eventHorizon.port` setting is removed.** A value saved for it is deleted when Event Horizon starts.

### Fixed
- **A second window no longer saves over plans or rewrites hook files on its own.** Only the window that hosts the session saves plans and data. Another window changes hook files only when you connect or remove an agent there.
- **`claude --resume` no longer shows an extra agent.** Claude Code uses a temporary session until you pick one, and Event Horizon counted it.
- **The tab names an agent after its project**, also while it works in a subfolder.
- **Event search looks through all saved events**, not only the newest 50, and `eh_file_activity` respects `sinceMs`.
- **The project graph links imports to files and method calls to the right class** in TypeScript, JavaScript, Python and PHP. C# method calls are linked too. A rescan of a file no longer loses the calls from other files.
- **Recent activity in the project graph was empty on Windows.**
- **Plans of other projects could not be loaded.** `eh_load_plan` refused a plan with "Plan path is outside the workspace folders" when the agent's project was open in a different window from the one running the server. It now also accepts files in the agent's own project, including git worktrees.
- **Plans loaded from `content` replaced each other.** Each one now gets its own ID, based on its title.
- **Plan notes added in the Knowledge tab were not saved to the plan.** They are now saved to the plan the tab shows.
- **An agent could become orchestrator of another project's plan** when that was the only active plan.
- **Plan edits through a linked folder were not recognised.** An agent that is not the orchestrator could change a plan file that way.
- **Up to a minute of events and costs was lost when the editor closed.** They are now saved at shutdown.
- **Claude Code status updates could get lost on a busy computer** (macOS, Linux).
- **Cursor workers start an agent.** They now run in the Cursor agent CLI (`cursor-agent`), which is a separate program. Before, Event Horizon called the editor with options that it does not have. If the CLI is missing, a message shows how to install it.
- **Prompts reach agents unchanged.** Quotes, percent signs, line breaks and leading dashes in a prompt no longer cut it off, run a command or count as an option.
- **A session that only looks like a worker no longer gets the worker's rights.** It has to name the worker's task.
- **A plan file that was missing and came back unchanged** no longer stays marked as missing.
- **Setup no longer replaces a settings file of Claude Code, OpenCode, Cursor or VS Code that it cannot read.** It shows an error instead.

### Security
- **Open security findings are fixed.** Dependabot updates are taken too. Overrides pin `minimatch` to 11.0.33 or later, `ws` to 8.23.4 or later, and `cross-spawn` to 7.1.2 or later. `pnpm audit` reports no known vulnerabilities.
- **The access token is no longer visible in the process list.** Hook scripts, the status line and the OpenCode plugin read it from a file that only you can read. On Linux and macOS, `~/.claude/settings.json` and Event Horizon's own files now have mode 0600.
- **The access token is renewed once with this update**, because other users of the same computer may have read the old one.
- **Event Horizon asks before a verify command of a plan runs for the first time in a project**: run once, always allow this exact command, or refuse. A changed command asks again. You can take permissions back in the settings window. Workspace settings cannot turn the question off.
- **Verify commands no longer receive tokens, keys and passwords** from environment variables with usual names.
- **A program that signs in to the MCP tools needs your permission.** You type the code from the browser into your editor, so repeated requests cannot make you allow one by mistake. Before, every program was approved without asking.
- **MCP registration no longer returns the access token**, and refresh tokens no longer work as access tokens. Scripts that know the token can still use `client_credentials`.
- **Web pages cannot use the local server.** Requests with a foreign `Host` or `Origin` get `403` on every route. Access through a forwarded port with another number is refused too.
- **Sign-in codes go only to known addresses**: a loopback address, Cursor's own handler, and the redirect pages of vscode.dev and insiders.vscode.dev. PKCE `plain` is no longer accepted.
- **Programs in a project folder are never started in place of `git` or `cmd.exe`** on Windows. Agents start with the same protection, so their cmd.exe commands need `.\` for programs in the current folder.
- **The search for installed agents uses no shell** and ignores relative folders in `PATH`.
- **The "Event Horizon — Agents" output no longer contains prompts**, and model names are checked before an agent starts.
- **A project graph file is checked before use.** Files over 200 MiB, and files that Event Horizon did not write, are refused and can no longer block the editor.
- **Unusual `.gitignore` files and file contents no longer block the editor.** If a `.gitignore` is over 1 MiB or has too many rules to check quickly, file contents from that folder are not kept.
- **Links from skill marketplaces open only with `https:`**, or `http:` for a marketplace you added yourself. Other addresses are shown in a message.
- **A plan file that was replaced by a link is reported as missing**, and the target of the link is not changed.
- **Session costs are requested only from an OpenCode server on this computer.**

### Dependencies
- TypeScript 6.0 (`^6.0.3`) in every package, and vite 8.4 (`^8.4.6`).
- tree-sitter-c-sharp 0.25.2. C# doc comments are read with the new parser.
- pixi.js 8.24, zustand 5.1.1, sql.js 1.17, web-tree-sitter 0.27.3, ws 8.23.4, @vscode/vsce 4.1.1, ovsx 1.5.1, eslint 10.17, typescript-eslint 8.79, vitest 5.1.2, turbo 2.11.19, globals 17.15.1, @types/node 26.6.12, @types/react 19.3.4, @types/sql.js 1.16.1, tsx 4.23.18.

## [3.4.0] — 2026-11-17

### Added
- **Plans load from a file and stay in sync.** `eh_load_plan` takes a `file_path` to a `.md` plan inside the workspace. Event Horizon watches the file, so every save is picked up with no reload. Paths outside the workspace folders are refused.
- **`eh_get_task`** returns the full detail of one task (description, acceptance criteria, verify command, last 20 notes) without reading the whole plan.
- **`eh_cancel_task`** lets the orchestrator cancel a task. An unclaimed task is removed at once. A claimed task enters `cancelling` until its assignee confirms with `aborted`.
- **Filtered plan reads.** `eh_get_plan` returns a compact view by default and accepts `status`, `task_ids`, `fields`, and `since_revision`, so an agent can ask only for what changed.
- **Batch task updates.** `eh_update_task` takes `task_ids` to set the same status and note on several tasks in one call.

### Changed
- **Plan files are edited by the orchestrator only.** Edits to a plan file from any other agent are rejected, and the live plan is left unchanged.
- **Reloading a plan merges by task ID.** Tasks keep their claims, assignees, and notes when the file changes. Task IDs must not be renumbered; a save that renumbers too many tasks at once is rejected and the live plan is left unchanged.
- **`content` in `eh_load_plan` is a legacy fallback.** It is used only when no file exists. Plan content should not be pasted when a file is available.
- **MCP tools manual.** `docs/manual/mcp-tools.md` documents the file-based plan flow, the new read and cancel tools, and how to edit a plan.

### Fixed
- **`eh_load_plan` ignored `file_path`.** Passing a file path loaded nothing from it, so the plan had to be pasted in as `content`. The file is now read and watched.
- **Reloading a plan dropped claims, assignees, and notes.** A reload replaced the live plan with the file's tasks, so work in progress disappeared. Reloads now merge by task ID and keep that state.

### Security
- **All 44 open Dependabot alerts are resolved.** fast-uri, js-yaml, markdown-it and undici are no longer in the dependency tree. `@azure/msal-node`, vite, source-map-js, brace-expansion and qs now resolve to patched versions.
- **minimatch is pinned to 11.0.1 or later.** eslint 10.14 pulls in minimatch 10.2.6, which has a denial-of-service issue (globparts amplification). It is only used by lint tooling, not shipped in the extension.
- **One known issue remains in lint tooling.** picomatch 4.0.7 (ReDoS with repeated extglobs), reached through typescript-eslint. No patched version has been published yet. It is not shipped in the extension.

### Dependencies
- pixi.js 8.23, zustand 5.1, sql.js 1.16, web-tree-sitter 0.27.2, ws 8.22.2, d3-force 3.0.1.
- @vscode/vsce 4.1, ovsx 1.4, eslint 10.14, typescript-eslint 8.72.2, vitest 5.1, turbo 2.11.11, globals 17.14, vite 7.3.7, @types/node 26.6.6.

## [3.3.0] — 2026-10-21

### Added
- **Measured Claude Code cost through OpenTelemetry.** Claude Code transcripts carry no cost field, so Event Horizon has been estimating Claude cost from token counts at a single assumed rate. Event Horizon now receives Claude Code's own `claude_code.cost.usage` and `claude_code.token.usage` metrics on new `/otlp/v1/metrics` and `/otlp/v1/logs` routes (OTLP over HTTP with JSON, so no protobuf dependency). Claude Code exports these counters as deltas by default; they are accumulated per series into a running session total, and exporter retries are not counted twice. User email, account and organization ids attached to every record are dropped on arrival.
- **Telemetry is turned on for you.** Setting up Claude Code hooks now also writes an OTel `env` block into `~/.claude/settings.json`, the only settings file where Claude Code honours these variables. Only per-signal `OTEL_EXPORTER_OTLP_METRICS_*` and `_LOGS_*` variables are written, never the generic ones, which may serve your trace pipeline. Capture of prompts, responses and tool contents stays off unless you set it yourself. Previous values are saved to `~/.event-horizon/telemetry-env-backup.json` and restored exactly by turning off the new `eventHorizon.claudeTelemetry.enabled` setting or removing the hooks. An explicit `CLAUDE_CODE_ENABLE_TELEMETRY=0` or a non-OTLP exporter is left alone.
- **Your existing OTel collector keeps receiving data.** If Claude Code was already exporting OTLP somewhere, Event Horizon re-sends each payload there unchanged: same bytes, content type and original headers, nothing added. Collectors set to `grpc` or `http/protobuf` would need re-encoding, which is not done; Event Horizon warns once instead of sending data they cannot read.
- **Claude Code statusLine data.** A new `/claude/status` route accepts the JSON Claude Code pipes into its statusLine command: its own session cost, the measured prompt-cache hit ratio, cache-miss causes and context-window usage. The measured hit ratio replaces the estimate in Cost Insights. A bridge wraps your existing statusLine so it looks and behaves exactly as before; your original command runs with the same input, through the same shell Claude Code would use. The new `eventHorizon.claudeStatusLine.mode` setting defaults to `chain`, which installs nothing if you have no statusLine, because a custom statusLine hides Claude Code's footer keyboard hints. Use `always` to get a compact `[model] ctx % · $cost` line, or `off` to restore your original.
- **Telemetry has its own database.** Claude Code telemetry is kept in `telemetry.sqlite`, separate from the main database, as per-minute rollups by agent, model and query source plus a capped log of API requests. Prompt and tool-content attributes are removed before anything is stored. `eventHorizon.telemetry.retentionDays` (default 7) prunes old data at startup, and **Event Horizon: Delete Stored Claude Code Telemetry** removes it all.
- **Shared knowledge reaches agents without them asking.** Knowledge was pull-only: an agent saw it only if it called `eh_read_shared`. Entries an agent has not seen now arrive with its next prompt through the prompt-submit hook, newest first and capped at 2,000 characters, each sent once per update. An agent's own entries, expired entries and auto-seeded instruction files are skipped.
- **A repeat read of a known file gets the summary first.** When a Claude Code agent is about to read a file that is in shared knowledge and has not changed on disk since, the first read is answered with the stored summary instead of the full file. Running Read again on the same path returns the full contents, because Claude Code only lets an agent edit a file it has read; each agent is intercepted at most once per file until the entry changes. Secret files are never intercepted. Turn it off with `eventHorizon.knowledge.interceptReads`.
- **File digests for frequently read files.** A digest lists a file's exported symbols, or its first lines, within a token budget and ends with a pointer to read the full file.
- **More Claude Code hook events.** `StopFailure` (a turn that ended on an API error, which looked like a normal stop), `PostCompact` (tokens before and after a compaction), `PermissionDenied` (auto mode refused a tool, so the agent is blocked rather than idle) and `PostModelSwitch` (the live model, without waiting for the transcript) are now registered. The connector already understood the first three, but they were never installed. `SessionStart` now also forwards the context size, estimated cache-rewrite cost and whether the prompt cache likely expired when a session resumes. Existing installs pick these up on the next activation.
- **Secret scanner.** Files such as `.env`, private keys, credential files and gitignored paths, and content containing known key prefixes or high-entropy tokens, are kept out of the read cache and out of digests.

### Changed
- **Agent cost comes from the best available source.** Cost now flows through one resolver ranked otel, then statusLine, then the agent's own reported cost (OpenCode), then the transcript estimate. A lower-ranked source can no longer overwrite a measured figure because its event arrived later. Estimated figures show with a `~` prefix, and an agent with no cost data shows a dash instead of a negative amount.
- **Cost is kept in a durable ledger.** Spend is recorded per agent and session in the database, so it survives an agent being removed from the universe and a VS Code restart, and the overview total still counts agents that have gone.
- **Model prices are keyed by model and verified.** Prices were three tiers fixed at older list prices: Opus was charged at retired Opus 4.1 rates, three times the current price, and Sonnet at 4.5 rates. Prices are now keyed by model id at verified current rates, and the transcript estimate prices each turn at its own model's rate instead of assuming Sonnet. An unknown model is reported as unpriced rather than charged at Sonnet rates. A test fails the build once the price table is more than 180 days old.
- **One authority decides when an agent is gone.** Process exit, terminal close, `SessionEnd`, heartbeat loss and the watchdog used to remove agents independently from about fifteen places. They now feed a single lifecycle manager, so every removal runs the same cleanup once. Purge Stale Agents and `eh_purge_stale_agents` go through it too.
- **Finished OpenCode workers leave the universe on their own.** OpenCode reports the end of every turn, including in an interactive session where you will type again, so turn end alone cannot mean "done". A worker Event Horizon spawned non-interactively is retired when its turn ends, it holds no claimed plan task and it stays quiet for 15 seconds; its own heartbeat no longer counts as activity. Sessions you started yourself are never removed for being idle.
- **The OpenCode plugin is real, tested source code.** It used to be a long JavaScript program inside a TypeScript string that was never type-checked or tested. It is now TypeScript under `apps/vscode/plugins/`, bundled at build time.
- **Shared knowledge is stored in SQLite.** The database already had a knowledge table that nothing used, while knowledge lived in memory and VS Code global state. The database is now the system of record and existing entries are imported once.

### Fixed
- **Cost recommendations do something.** They were plain lines of text. Each now has a button for its fix: add a frequently read file to shared knowledge, show the agent with a poor cache hit rate or heavy compaction, or open the plan task that cost far more than average. Clicking shows progress and then the result, including when it fails.
- **Add to Shared Knowledge works and shows it.** The button stored a one-line note ("File frequently read by multiple agents") that told agents nothing, and gave no sign it had done anything. It now stores a summary of the file (its exported symbols and size, with a pointer to read the rest) and the row shows In knowledge once added. The row stays, because it measures reads: if agents keep re-reading the file, the entry is not helping. Files that look like they hold secrets are refused with a message. Deleting the entry in the Knowledge tab shows the button again.
- **The Pre-release workflow no longer fails after five pre-releases.** It numbered tags by counting existing ones, but old pre-releases and their tags are deleted to keep five, so the count fell and the next tag already existed.
- **OpenCode 2 loads the Event Horizon plugin.** OpenCode 2 rejects version 1 plugins with "Plugin must export a default definition with an id and an effect or setup function". The installer now runs `opencode --version` and writes the matching plugin: the v1 function for OpenCode 1, and an `{ id, setup }` definition for OpenCode 2 that subscribes to OpenCode's event stream. It never writes `~/.config/opencode/package.json`. An installed plugin that no longer matches your OpenCode version is reported as stale, so upgrading OpenCode prompts a reinstall.
- **Claude agents show a cost in the Operations overview.** Claude cost was attached only by the transcript watcher at an assumed rate, and the webview recomputed each agent's cost from the latest event, so the figure was often missing or wrong. Each agent's resolved cost is now sent to the webview directly.
- **Plan budgets no longer over-count.** Every cost source reports a running session total, but each report was added to the plan budget again, so budgets filled far faster than real spend and could stop agents early. Budgets now record only the change. Transcript-priced cost, which bypassed budget accounting entirely, is now counted.
- **Session totals no longer compound.** The stored per-session cost added the running total on every event; it now takes the ledger value.
- **Measuring the database size could drop a pending save.** `getDbSizeBytes()` exported the database through `save()`, which marked it clean, so changes made just before could be skipped by the next save.
- **An agent's cost no longer disappears when it is removed.** Removing an agent deleted its metrics, so its spend vanished from the overview as soon as it finished.

- **Claude Code hooks work on Windows without Git Bash.** Every hook command used bash syntax (`|| true`, `/dev/null`), and in Windows PowerShell `curl` is a different command, so when Claude Code fell back to PowerShell no Event Horizon hook worked, including the file-lock check. Hooks now match the shell Claude Code will use: on Windows without Git Bash they run PowerShell scripts; with Git Bash, and on macOS and Linux, they keep the fast `curl` commands and the lock check runs with `sh` instead of `bash`. Hooks are rewritten on activation, so adding or removing Git Bash is picked up automatically.
- **A stalled Event Horizon can no longer hang tool calls.** Hook requests had a connect timeout but no overall timeout, so a server that accepted the connection and never answered held every tool call until Claude Code's own hook timeout. Requests now give up after 3 seconds.
- **The lock check passes payloads through intact on Debian and Ubuntu.** It piped the payload with `echo`, which under `dash` turns escaped `
` sequences in the JSON into real line breaks.

### Security
- **The auth token is no longer exposed in the process list.** The OpenCode plugin's shutdown path ran `node -e` with the bearer token in its command line, where any local process can read it. That path is gone; the plugin sends its final event with a `keepalive` request instead.

### Code quality
- **The extension type-checks cleanly again.** `projectGraph/resolution.ts` imported its graph types from a `./types.js` that has not existed since 3.0.1. The build strips type-only imports, so nothing broke at runtime, but `tsc` rejected it.

### Dependencies
- pixi.js 8.21, zustand 5.0.15, sql.js 1.14.2, web-tree-sitter 0.27, ws 8.22.
- vitest 5 (security fix in `@vitest/mocker`), eslint 10.10, typescript-eslint 8.70, turbo 2.10.12, react 19.3, tsx 4.23.13, ovsx 1.1.1, @types/node 26.2, mkdocs-material 9.7.7.
- `@types/vscode` stays at `^1.100.0`. A newer version than `engines.vscode` makes `vsce` refuse to package, and raising the engine would drop older VS Code builds and Cursor. Dependabot now leaves it alone.

### Removed
- **`eventHorizon.autoEvictLostAgents`.** Heartbeat silence alone never removes an agent now; the lifecycle manager above handles finished workers.

## [3.2.0] — 2026-08-15

### Added
- **Every agent now gets a readable address.** Event Horizon assigns each session an alias on arrival: `<project>-<runtime>-<hhmmss>`, e.g. `event-horizon-claude-143022`. Runtimes report a constant name per runtime (every Claude Code session is called `Claude Code`), so the session start time is what distinguishes agents in a project running several sessions of one runtime. Assigned once, never changed, never expired — an agent idling for hours or days keeps the address peers were given.
- **`eh_claim_handle` MCP tool.** An agent claims a short project-unique name (`csp`, `reviewer`) that survives a restart: the replacement session claims the same handle and collects everything queued for it in the interim, which an alias cannot do because a restarted session is a new session. A handle is refused only while another *running* agent holds it. Agents that claim a plan task are given one automatically (`<role>-<task-id>`), so orchestrated workers are addressable without doing anything.
- **Prompt-submit inbox notice.** A dormant CLI session can't be woken by the extension host, so peer messages sat unread until the agent happened to poll. The `UserPromptSubmit` hook now posts to a new `/claude/inbox` route and injects its reply into the turn, so the next time you send a prompt the agent starts out knowing it has mail and who it's from. Nothing is injected when the inbox is empty, and peeking never marks messages read. Installed hooks are rewritten on every activation, so this arrives with the upgrade — no re-running setup.

### Changed
- **`eh_get_messages` now filters and paginates.** New `kind` (`peer` / `system` / `all`), `from_agent_id`, `exclude_from`, and `limit` parameters. Messages carry a `kind` recording who sent them: `peer` for anything another EH-connected agent session sent via `eh_send_message`, `system` for Event Horizon's own generated notices. Results return peer messages first, then system notices, capped at 50 per call. Only the messages actually returned are marked read, and the response reports a `pending` count per kind, so a filtered read can't silently consume mail the caller never saw. Previously the tool dumped the entire inbox and marked all of it read — a real peer message could sit past the tool-output truncation point and be lost.
- **`eh_send_message` accepts readable addresses.** `to_agent_id` resolves an alias, a claimed handle, a session ID, or an agent name, and a new `to_agent_name` parameter targets by name directly. Every message is tagged with the recipient's address, so a message addressed to a handle reaches whichever session holds that handle when it is read.
- **`eh_list_agents` returns `alias`, `handle`, and `address`** — `address` holds the best way to reach that agent, so callers don't have to work out the precedence themselves.
- **`web-tree-sitter` upgraded 0.25.10 → 0.26.12**, closing an upgrade deferred twice (in 3.0.4 and again during the 11-alert security sweep). 0.26 renamed the core runtime WASM from `tree-sitter.wasm` to `web-tree-sitter.wasm` and dropped the old subpath from its `exports` map, which broke resolution in two places and runtime loading in a third:
  - `scripts/copy-tree-sitter-wasm.mjs` and `treeSitterExtractor.ts` now try the new export name and fall back to the old one, so the build works on either version.
  - `locateWasm()` normalizes the request. Emscripten asks its `locateFile` hook for whichever name *it* was compiled with, so under 0.26 it asked for a name nothing recognized, fell through to a bare filename, and `Parser.init()` died with "failed to asynchronously prepare wasm". The shipped file keeps the stable name `tree-sitter.wasm`.
  - `scripts/verify-treesitter-bundle.mjs` now passes `locateFile` the way the extension does, instead of testing emscripten's default lookup that the extension never uses.

  Verified beyond a green build: the bundle harness parses a real function, the full suite passes, and `vsce package` produces a VSIX with all 8 WASM binaries. A build that succeeds proves nothing here — the first attempt at this change built cleanly and still failed to load a parser.

### Fixed
- **Plan auto-discovery no longer floods agent inboxes.** The "N active plans available" notice was sent on every `agent.spawn` event — which fires on session resume, compaction, and every batch-mode re-invocation, not just when an agent first joins. A long-running session accumulated hundreds of identical notices (485 messages, one every ~30s, in one report) that buried real peer messages. The notice is now edge-triggered: it fires only when the set of active plans an agent has been told about actually changes, and is skipped entirely while an earlier notice sits unread.
- **Routine tool failures no longer escalate to the orchestrator.** Connectors map `PostToolUseFailure` to `agent.error`, so a grep with no match or a non-zero `Bash` exit sent the orchestrator a "worker reported an error" message. Tool-level failures are now ignored, and identical failures from the same worker are suppressed for 60s so a retry loop reports once instead of once per attempt.
- **Role instructions are sent once per agent+task.** Re-claiming or reassigning the same task resent the identical instruction block.
- **Sending to a runtime name no longer picks an arbitrary session.** `eh_send_message` targeted by a bare name (`Claude Code`) now refuses when several agents share that runtime name, and lists their aliases so the caller can pick one, instead of delivering to whichever session was seen most recently.
- **`waitForUnlock` timeout test no longer flakes under load.** It refreshed a 100ms lock from a 50ms `setInterval`, so a delayed tick let the lock lapse and the waiter acquire it. It now holds a lock whose TTL outlasts the wait.
- **CHANGELOG entries restored for 3.1.0 and 3.1.1.** Both release commits bumped only `apps/vscode/package.json`, so both versions shipped with no changelog entry and their work sat under a `[3.0.5] — Unreleased` heading. Entries reconstructed from the tags and commit history.
- **`tsconfig.json` no longer errors in the editor.** `ignoreDeprecations` was pinned to `"5.0"`, which current TypeScript rejects for `moduleResolution: "Node"`; it now names `"6.0"`, the release that drops the mode. Migrating off node10 resolution remains outstanding.
- **Aliases survive an Event Horizon restart too.** The alias embeds the clock reading from when Event Horizon first saw a session, so a restart re-derived it and handed every long-running agent a brand new address — invalidating every address already shared with peers. Aliases now persist alongside handles and are restored on activation, so `assigned once, never changes` holds across restarts and not just within one.
- **An agent in a subfolder is no longer treated as a different project.** The project half of an address came from the last path segment of the agent cwd, so a session in `event-horizon/apps/vscode` was labelled project `vscode` while its sibling at the repo root was `event-horizon` — and an agent that changed directory appeared to change project. The cwd now resolves to its containing VS Code workspace folder (deepest match wins for nested multi-root setups); a cwd outside every open folder is used as-is, since agents in other projects are the normal case.
- **Claimed handles survive an Event Horizon restart.** Handles lived only in memory, so restarting the extension voided every agent address at once. Worse, the sender then saw `No running agent matches "<handle>"` — indistinguishable from a routing failure, so an unclaimed handle was repeatedly misdiagnosed as a broken lookup. Handle ownership now persists to workspace state and is restored on activation; agent session IDs outlive an extension restart, so each address comes straight back without the agent noticing.
- **The unresolved-recipient warning now names both failure modes.** A session ID and a handle cannot be told apart by shape, so the warning no longer guesses: it states that nothing matches, explains what it means if the target was a handle versus a session ID, and points at `eh_list_agents`. The previous wording described only the session-ID case.
- **Messages queued against an unresolved name are no longer orphaned.** A send to a name that did not resolve stored the raw target with no route, and stayed undeliverable forever — even once that name became resolvable. Delivery now retries the lookup at read time, so a handle claimed later (or one that failed to resolve because of the bug above) still reaches its owner. Ambiguous names are held rather than handed to an arbitrary agent.
- **Idle agents no longer vanish from the universe.** A heartbeat gone quiet for 5 minutes emitted a synthetic `agent.terminate`, so a live but idle session was removed from the agent list and its planet disappeared. Silence is not evidence an agent exited — an idle session sends nothing — and this contradicted the rule that planets are only removed by an explicit terminate. The behaviour is now behind `eventHorizon.autoEvictLostAgents`, off by default. Real exits are still caught by `SessionEnd` and spawned-process exit, and the existing Purge Stale Agents command still cleans up on demand.
- **Tool breakdown labels no longer overlap the bars.** Labels sat in a fixed 50px box with no overflow handling, so a fully qualified MCP name like `mcp__event-horizon__eh_list_agents` wrapped across two lines and rendered on top of the chart. Labels are now clipped with an ellipsis in a wider column, and MCP tools drop their `mcp__<server>__` prefix — the trailing tool name is the part worth reading.
- **Hook changes now actually reach machines that already have hooks installed.** `isCurrentEhHook()` accepted any command Event Horizon might install, regardless of which event it was attached to. So when `UserPromptSubmit` moved to the inbox command, the old generic command still counted as current — it was neither removed as stale nor replaced, and the prompt-submit notice silently never rolled out. Freshness is now judged per event against the command that event is supposed to run, so any future per-event divergence rolls out on the next activation. Found by testing the notice on a real session and seeing nothing appear.
- **Handles now resolve across projects, which is the point of them.** `eh_send_message` built the handle route from the *sender's* working directory, so a send from one project to a handle claimed in another reported `No running agent matches "<handle>"` and queued the message against nothing. Cross-project delivery is the main thing handles exist for. Resolution now prefers a handle claimed in the sender's own project, then falls back to any project, and refuses with the candidate routes listed when a handle is claimed in more than one.
- **Selecting an agent no longer freezes the universe.** The webview effect that syncs the selected agent depended on the whole `agentMap` and `metricsMap`, both of which are replaced on every incoming event from any agent — so once an agent was selected it re-ran and pushed new store state per event across the fleet, re-rendering the command centre and Operations view each time until the webview stopped responding and VS Code dimmed it. With nothing selected the effect returned early, which is why the freeze only appeared after clicking a planet. It now depends on the selected agent's own entries, and `setSelectedAgentData` returns the existing state unchanged instead of notifying every subscriber on a no-op update.
- **OpenCode agents now report their real session cost.** The connector's accumulator starts at zero and only counts assistant messages that arrive while Event Horizon is attached, so a session already running — or one that outlived a VS Code restart — showed only what it spent since EH connected. One session at $202.68 displayed $0.62. Event Horizon now asks the OpenCode server (whose URL the plugin already sends) for the session's message history on first sight and seeds the true totals; the fetch is best-effort and leaves the live counter untouched if the server can't be reached.
- **OpenCode token totals no longer inflate on re-emitted messages.** Deduplication tracked only the single previous message id, so when updates for two messages interleaved (A, B, A') the repeat was counted again. It now tracks every message id already folded into the totals, bounded so a long conversation can't grow the set without limit.
- **A mis-derived address can now be corrected.** Addresses are deliberately never re-derived once assigned, so an address produced by a buggy rule was preserved just as faithfully — agents persisted before the project name resolved to the workspace folder kept aliases like `vscode-claude-…` for a repo called event-horizon, permanently. Persisted identity now carries a version stamp; entries written under an older stamp are dropped once and rebuilt under current rules, then stable again.

### Security
- **All 11 open Dependabot alerts resolved** (6 high, 5 moderate) without a single major bump — every fix was available inside the current major. The overrides existed already but each was pinned just below its fix line, so they satisfied the constraint while still resolving a vulnerable version:

  | package | was | now | advisories |
  |---|---|---|---|
  | `fast-uri` | `>=3.1.2` → 3.1.2 | `^3.1.5` → 3.1.5 | GHSA-4c8g-83qw-93j6, GHSA-7p8r-x3mc-p8w7, GHSA-v2hh-gcrm-f6hx |
  | `js-yaml` | `^4.2.0` → 4.3.0 | `^4.3.1` → 4.3.1 | GHSA-5p4m-2wfm-xmqj |
  | `postcss` | `>=8.5.10` → 8.5.13 | `^8.5.26` → 8.5.26 | GHSA-r28c-9q8g-f849, GHSA-fxqj-rqcc-2cmp |
  | `undici` | `^8.5.0` → 8.7.0 | `^8.9.0` → 8.10.0 | GHSA-4cwx-7wf7-3272 + 4 moderate |

  Unbounded `>=` overrides were converted to `^` so a future install can't silently pull a breaking major.

### Dependencies
- **Grouped Dependabot updates applied** (#113, #114): `eslint` 10.7.0 → 10.8.1, `globals` 17.7.0 → 17.11.0, `turbo` 2.10.5 → 2.10.10, `typescript-eslint` 8.65.0 → 8.67.0, `react`/`react-dom` 19.2.7 → 19.2.8, `@types/react` 19.2.17 → 19.2.18, `@types/react-dom` 19.2.3 → 19.2.4, `tsx` 4.23.1 → 4.23.9, `ws` 8.20.0 → 8.21.3.
- **`ws` override raised to `^8.21.2`.** The manifest asked for `^8.21.2` while `pnpm.overrides` still pinned `^8.21.0`, so installs silently resolved 8.21.1 — the override wins, and the two had drifted apart.

### CI
- **A changelog gate now blocks stable releases.** `changelog-check` compares the top dated `## [X.Y.Z]` heading in `apps/vscode/CHANGELOG.md` against `package.json`, and the `release` job depends on it. Runs on pushes to `master` and PRs targeting it, so a version bump without a changelog entry fails before the tag is created rather than after — the exact failure that lost the 3.1.0 and 3.1.1 entries.

### Code quality
- **Lint is now warning-clean across the monorepo** (24 warnings → 0; it was already error-free). Every warning was `@typescript-eslint/no-explicit-any` in a test file. Pixi `Graphics`/`Container` and `execFile` mocks now go through narrow local interfaces cast via `unknown` instead of `any`, so a change to the real signature shows up as a type error in the tests instead of being silently swallowed.
- **Two dead `eslint-disable` directives removed.** One sat 14 lines above the `any` it was meant to suppress; the other named `no-console`, a rule that package doesn't enable. Neither suppressed anything, and both would have masked a real finding if code moved under them.

## [3.1.1] — 2026-07-21

### Changed
- **`eh:architect` chains into `eh:create-plan`** after the architecture brief is confirmed, instead of ending at the brief. Still user-invocable on its own.

### Docs
- **`eh:architect` documented** in the README and user manual; stale skill and tool counts corrected.

### Dependencies
- Consolidated grouped dependabot updates (#102-#104).

## [3.1.0] — 2026-07-20

### Added
- **Cost-aware orchestration.** New core modules — `FileReadCache`, budget enforcement, and model pricing — wired through the extension host: a shared read cache deduplicates file reads across agents, budgets can halt spawning when a plan exceeds its limit, and task routing accounts for both complexity and cost.
- **`eh:architect` skill** — a pre-planning discovery interview that produces an architecture brief before any plan exists.
- **MkDocs user manual** with GitHub Pages deployment, plus the first captured screenshots wired into the index and getting-started pages.

### Fixed
- **Duplicate-read detection now covers Copilot and Cursor**, not just Claude Code and OpenCode.
- **VSIX packaging repaired** after dependency updates broke it.

### Changed
- **Dependency bumps** (all patch-level, no behavior changes): `react` 19.2.5 → 19.2.6, `react-dom` 19.2.5 → 19.2.6, `typescript-eslint` 8.59.1 → 8.59.2, `ovsx` 0.10.11 → 0.10.12, `@types/node` 25.6.0 → 25.6.2.
- **Dependabot now groups patch/minor bumps into one PR per week.** Previously each dep produced its own PR (5 PRs/week was typical), making routine maintenance feel like daily chores. `.github/dependabot.yml` now declares `dev-dependencies` and `production-dependencies` groups so weekly runs collapse to 1-2 PRs. Major bumps still come individually so they get proper scrutiny. Consolidated dependabot updates (#89-#97) landed under the new grouping.

### Security
- **All 21 outstanding dependabot vulnerabilities resolved** via pnpm overrides (#100).

## [3.0.4] — 2026-05-09

### Added
- **`eh_scan_status` MCP tool**: pairs with `eh_build_graph` to expose live scan progress. Returns `{ status: 'running' | 'done' | 'failed', filesProcessed, filesMatched, durationMs?, summary?, error? }`. Each call is sub-second so the JSON-RPC round-trip never approaches the 10s slow-client cap, regardless of how long the underlying scan runs.

### Changed
- **`eh_build_graph` is now async-start + poll.** The tool returns immediately with `{ scanId, status: 'started' }` and runs the scan in the background; agents poll `eh_scan_status` every 2-3s until completion. Replaces the prior synchronous shape that held the MCP socket open for the duration of the scan. Fixes the "request timeout" failure on large monorepos where multi-root workspace scans took longer than the HTTP server's 10s slow-client cap, killing the connection mid-scan and leaving the agent with no way to know the build had actually completed in the extension host. Concurrent `eh_build_graph` calls now reuse the in-flight scanId instead of spawning a duplicate scan.
- **`/eh:optimize-context` skill rewritten so agents actually build the graph.** Step 1 is now a hard-imperative precondition with a 5-item checklist (start scan → poll status → report stats → handle failure → only fall through on the explicit "scanner not available" error). Previously the step was descriptive prose and agents frequently skipped to Step 2, silently degrading Step 2/3 because the graph was empty. The three EH MCP tools the skill calls (`eh_build_graph`, `eh_scan_status`, `eh_curate_context`, `eh_write_shared`) are now listed explicitly in the skill's `allowed-tools`.
- **Dependency bumps**: `tree-sitter-php` 0.23.12 → 0.24.2, `tree-sitter-javascript` 0.23.1 → 0.25.0, `eslint` 10.2.1 → 10.3.0. `web-tree-sitter` stays on 0.25.x for this release; 0.26 dropped `./tree-sitter.wasm` from its `exports` map and requires a follow-up update to `scripts/copy-tree-sitter-wasm.mjs`. `@types/vscode` stays pinned to `^1.100.0` to match `engines.vscode` (vsce refuses to package when `@types/vscode > engines.vscode`).

### Fixed
- **Project Graph: clicking a node with a filter active no longer dims the connected nodes.** When a search/filter was on, `nodeOpacity` short-circuited to 0.15 for any non-matching node — even neighbours of the selected one — so clicking a box to inspect its connections returned a faded ring of barely-visible neighbours. Selection now wins over filter inside the BFS 3-hop neighbourhood: levels 0-1 render at full opacity, level 2 at 0.98, level 3 at 0.9, regardless of the filter. Filter still applies to nodes outside the selection's reachable set, so unrelated boxes stay dim. Aligns the node opacity with the existing tier-ring rendering, which already drew green/amber/orange rings on neighbours independently of the filter.

### Security
- **fast-uri bumped to 3.1.2+** via pnpm override (GHSA: host confusion via percent-encoded authority delimiters; path traversal via percent-encoded dot segments). Dev-only transitive dep through `@vscode/vsce` → `secretlint` → `ajv`; only reached during marketplace publish, never in the runtime VSIX.

## [3.0.3] — 2026-05-01

### Changed
- **License switched to pure MIT.** Previous LICENSE was "MIT License with Commons Clause", which GitHub's licensee detector classified as a non-standard license (`spdx_id: NOASSERTION`) and blocked badges, license-aware tooling, and enterprise compliance scanners that flag Commons Clause as forbidden. Project is now plain MIT: standard permissive terms, no resale restrictions, no addenda. Aligns with how the project has always been described in marketing copy and on the marketplace listings. `package.json` `license` fields now declare `"MIT"` directly instead of `"SEE LICENSE IN LICENSE"`.

## [3.0.2] — 2026-05-01

### Fixed
- **Project graph only indexed the first folder of a multi-root workspace.** The scanner resolved the workspace as `vscode.workspace.workspaceFolders[0]` and walked only that path, so every other folder added to the same VS Code window was silently skipped — both during the initial `/eh:optimize-context` build and during the `sinceMs` rescan that orchestration uses to refresh after a plan run. Now walks every entry in `workspaceFolders`, deduping files so duplicated or nested roots don't double-index. The graph DB still lives at `<folder[0]>/.eh/graph.db`; only the walker behaviour changed.

### Security
- **postcss bumped to 8.5.10+** via pnpm override (CVE-2024 GHSA-qx2v-qp2m-jg93 — XSS via unescaped `</style>` in CSS Stringify Output). Dev-only transitive dep through `vite` / `vitest`; never shipped in the VSIX.
- **uuid bumped to 14.0.0+** via pnpm override (GHSA-w5hq-g745-h8pq — missing buffer bounds check in `v3`/`v5`/`v6` when a `buf` argument is supplied). Dev-only transitive dep through `@vscode/vsce` → `@azure/identity` → `@azure/msal-node`; only reached during marketplace publish, never in the runtime VSIX.

## [3.0.1] — 2026-04-30

### Added
- **Scope-end graph refresh during orchestration**: `/eh-orchestrate` and `/eh:work-on-plan` now refresh the project graph automatically when they finish, using the list of files their workers touched. No more manual `/eh:optimize-context` rerun after every plan run; the graph reflects reality as soon as the orchestration reports its summary. Honors the original "no autoscan, no FileSystemWatcher" rule — the trigger is still an explicit user-invoked skill, not the filesystem.
- **`eh_rescan_files` MCP tool**: new tool that takes a path list and re-extracts only those files, runs the resolution pass once, and returns a scan summary. Used by the orchestrator skills above; available to agents that need a targeted refresh after writing files.
- **Receiver-qualified call resolution**: tree-sitter extractors now record the receiver alongside the callee. `Foo.bar()` and `Bar.bar()` produce distinct placeholder IDs (`func_ref:Foo.bar` vs `func_ref:Bar.bar`) instead of collapsing into one phantom node. `this.bar`, `self.bar`, `base.X`, and PHP `$this->bar` / `Foo::bar` all carry their receivers through. Bare module-scope calls now record the calling file so the resolution pass can scope them via the file's import edges.
- **Type-annotation lookup**: `const x: Foo = ...; x.bar()` upgrades to `Foo.bar` at extraction time. Works in TypeScript variable declarators / parameters / class fields, Python annotated assignments and typed parameters, and C# typed locals (including `var x = new Foo()`). Untyped JavaScript / unannotated Python falls through to bare-receiver placeholders.
- **Post-scan resolution pass**: after a workspace scan finishes, a single pass walks every INFERRED placeholder and merges it into its EXTRACTED counterpart when the qualified ID + the existing `member_of` / `imports` / `extends` edges identify exactly one canonical match. Rules: qualified `Foo.bar` matches via class members; `this.bar` resolves through the calling scope's enclosing class; `base.bar` walks the `extends` edge; bare callees use the calling file's imports first, falling back to global uniqueness. Idempotent — running it twice produces the same final state.
- **Tree-sitter integration test (`treeSitterAllGrammars.test.ts`)** that loads every shipped grammar via the production buffer path and parses a minimal sample for each language. A regression that breaks the extension-host load path now fails CI before the release branch ships.
- **Barnes-Hut layout for the Project Graph canvas.** O(n log n) quadtree physics via `d3-force` replaces the old hand-rolled O(n²) loop. Graphs with thousands of nodes now lay out in under 2 s instead of freezing the webview, and the AABB resolver / spring-tugging fight is gone — `forceCollide` owns positions cleanly.
- **Folder & type clustering** on the Project Graph canvas. Groups nodes by their top-level directory (`folder`) or by node type (`type`), draws a hull polygon around each cluster, and supports click-to-collapse / click-to-expand into a single super-node (visual only — DB is unchanged). Default-on for graphs over 1,000 nodes; off for smaller ones. A custom `forceCluster` pull keeps cluster members cohesive against cross-cluster spring forces.
- **Search-driven focus** in the Project Graph. Matching nodes get a bright amber stroke and non-matching nodes dim to 15% opacity; when a search has exactly one match, the canvas pans + zooms to centre it over a 300 ms ease-out animation.
- **Minimap navigator** in the bottom-right of the Project Graph canvas. A 200×120 Canvas-2D rendering of the full topology with a draggable viewport rectangle — click or drag anywhere on the minimap to pan the main view there. Toggleable via a small icon in the corner; toggle state persists across reloads via `localStorage`.
- **"Showing N of M nodes" caption** in the Project Graph controls. Per-filter labels (`Showing 200 of 1,247 functions`) keep users oriented after picking a type pill. The canvas no longer silently hides nodes when the page cap is hit.
- **`eventHorizon.projectGraph.canvasMaxNodes` setting** (default 5000, range 200–50000). Hard ceiling on how many nodes the canvas requests per browse — 99% of projects fit under the default, and viewport culling keeps even the maximum responsive. Lower it on slow hardware; raise it on enormous monorepos.
- **Visible scanner errors.** The first five extraction errors per scan now log file path + message (and the first one logs a stack) to the dev tools console. v3.0.0 swallowed all of them, which is why the WASM bug below stayed hidden through a release.

### Fixed
- **Project graph never extracted any code in v3.0.0** (P0). `web-tree-sitter@0.25` calls `createRequire(import.meta.url)` inside `Parser.init`. esbuild's CJS bundle leaves `import.meta.url` undefined, so every `Parser.init` call crashed with `TypeError: filename must be a file URL ... received undefined`, every grammar load failed, and the per-file try/catch silently swallowed the result. The graph that landed in the DB contained only markdown nodes (the markdown extractor is pure JS with no WASM dependency), making it look like tree-sitter wasn't extracting code at all. Fixed by injecting a polyfill in `scripts/build-extension.mjs`: a banner that defines `__importMetaUrl` from `pathToFileURL(__filename)` and a `define` that rewrites every `import.meta.url` reference in the bundled output. Works in both prod (minified) and dev (sourcemap) builds.
- **`packages/` directories were skipped** during workspace scans. An earlier skip-filter added `packages` to `SKIP_DIRS` to avoid old .NET / NuGet `packages/` folders. That killed `pnpm` and yarn workspaces, where `packages/` is the standard first-party source directory. Removed `packages` from the skip list — `bin/` and `obj/` still cover modern .NET output.
- **First five extractor errors now log to the Extension Host channel** with the full stack trace on the first one. Prevents the next "graph contains only docs" mystery from being invisible.
- **Project Graph canvas no longer renders only doc_sections.** The 200-node browse cap returned the first-inserted rows by `created_at`, which on every codebase tested were markdown headings (the markdown extractor runs ahead of tree-sitter). Combined with the WASM bug above, this is why 3.0.0 looked like "the graph contains only docs" even when tree-sitter would have been working — and why filtering by Functions appeared to *increase* the visible-node count.
- **Duplicate function nodes** in the canvas (`_insertEventRaw` rendered twice — once with a sourceFile and once without). The cross-file placeholder now merges into the real EXTRACTED node and the call edges retarget cleanly.
- **Generic-name guard**: even when "exactly one EXTRACTED match" exists for a bare placeholder, names on the generic list (`init`, `process`, `handle`, `get`, `set`, `value`, `update`, `delete`, `add`, `run`, `parse`, `build`, `main`, `start`, `stop`, `create`, `exec`, `apply`, `load`, `save`, `render`, `reset`) refuse to merge — those names commonly co-locate by accident, and a silent merge would become wrong as soon as a second `init` appeared.

### Changed
- **Project Graph canvas now renders up to 5,000 nodes** by default instead of the previous hard-coded 200. Combined with viewport culling (off-viewport nodes and edges are not emitted into the SVG) and an automatic label-drop above 1,000 visible boxes, the full graph stays responsive on real projects.
- **Build pipeline now uses esbuild end-to-end.** `pnpm build` invokes `scripts/build-extension.mjs` instead of running `tsc` over individual files. Required to inject the WASM polyfill banner; also removes a divergence where `tsc`-built dev installs lacked the bundle-only behaviour `package:vsix` already shipped.

## [3.0.0] — 2026-04-27

### Added
- **Project knowledge graph**: a queryable map of code structure, docs, agent activity, and shared knowledge, stored locally in EventHorizonDB. User-triggered only — nothing runs in the background.
- **Project graph foundation**: SQLite tables (`graph_nodes`, `graph_edges`, `graph_file_state`) plus FTS5 full-text search inside the existing EventHorizonDB. Shrink-guard refuses extractor regressions that would delete more than 50% of a file's prior nodes.
- **Code structure extraction**: tree-sitter (WASM) extractor for TypeScript, JavaScript, and TSX. Captures functions, classes, interfaces, imports, calls, extends/implements as graph nodes and edges. SHA256 hash-based incremental updates skip unchanged files. Manual workspace scanner with progress reporting.
- **Documentation and rationale extraction**: heuristic markdown parser captures headings, links to source files, and backticked identifier references. Code-comment extractor captures `// WHY:` / TODO / FIXME markers and JSDoc/TSDoc tags, attached to the function or class they describe. All inferred edges carry an EXTRACTED / INFERRED / AMBIGUOUS provenance tag and a confidence score.
- **Four new MCP tools for graph queries**: `eh_query_graph` (search / callers / callees / neighbors / shortest path / explain / recent activity), `eh_extract_concepts` (agent-driven LLM extraction, opt-in via `eventHorizon.projectGraph.allowAgentLLMExtraction`), `eh_build_graph` (manual scan trigger), `eh_curate_context` (task-aware slice selection with token budget). EH itself never makes outbound model calls; agents that opt into extraction spend their own tokens.
- **Agent activity and shared knowledge as graph data**: `task.complete` events spawn `agent_activity` nodes with `touched`/`authored` edges to the files they modified. Shared-knowledge entries become first-class graph nodes with `references` edges to the code and concepts they mention.
- **Manual build commands**: `Event Horizon: Build Project Graph` and `Event Horizon: Rebuild Project Graph` in the Command Palette, alongside the `/eh:optimize-context` slash command. **No autoscan, no file watcher** — the graph builds only when you ask, by design.
- **Project Graph canvas in the Knowledge tab**: a PixiJS visualization with rounded-square nodes (color-coded by type), straight edge connections, soft cyan glow halos on a dark blueprint grid. Force-directed initial layout. Click a node to open a 320 px detail drawer with callers, callees, references, rationale, recent agent activity, and a "Reveal in editor" button that jumps to the source file. Search box, type/tag filter pills, and Build/Refresh/Rebuild buttons in a header strip. Pan with mouse drag, zoom with wheel.
- **PHP, Python, and .NET (C#) extraction**: tree-sitter grammars for `.php`, `.py`, and `.cs` files. Functions, classes, methods, imports, and calls land in the graph alongside the existing TS/JS/TSX content. PHP traits and enums (with `properties.kind`), Python decorators + docstrings + `# TODO` / `# FIXME` / `# WHY` rationale comments, and C# records / structs / enums + XML doc comments are first-class. Adds ~3 MB of WASM grammars to the VSIX (one per language).
- **`eventHorizon.projectGraph.maxFileSizeKb` setting**: skip files larger than this size during workspace scans (default 256 KB). Tunable for projects with unusually large hand-written source files.

### Changed
- **`eh:optimize-context` rewritten end to end**: now does three things on invocation — (1) builds or refreshes the project knowledge graph, (2) tiers instruction files (CLAUDE.md / .cursorrules / etc.) as before, (3) when invoked with a task description, hands the agent the relevant slice of the graph instead of a generic summary. `eh:research` and `eh:debug` query the graph before grep, with graceful fallback when no graph exists.
- **Project graph now stored per-workspace at `<workspace>/.eh/graph.db`**: graph data lives with the project that owns it instead of in a single global SQLite file. Events, sessions, and shared knowledge remain global. Existing graph rows from earlier 3.0.0 dev builds are dropped on upgrade — re-run `/eh:optimize-context` once after updating to rebuild.
- **Workspace-folder ambiguity fixed**: the scanner can no longer index files outside the current workspace. The graph file's location *is* the project; if no folder is open, project-graph tools surface a clear "open a folder in VS Code" message instead of silently writing into the wrong DB.
- **Activation never touches disk** — opening a folder in VS Code does NOT create `.eh/`, `.gitignore`, or `graph.db`. Those files are created only by `/eh:optimize-context` on its first run. Activation may *attach* to an existing `<folder>/.eh/graph.db` from a prior skill run, but never creates one.
- **`/eh:optimize-context` is now the only trigger** for graph builds. The Knowledge → Graph tab no longer has Build / Refresh / Rebuild buttons, and the `Event Horizon: Build Project Graph` / `Event Horizon: Rebuild Project Graph` Command Palette entries are removed. Empty state in the Knowledge tab now reads "No project graph yet — run `/eh:optimize-context` in any AI agent to build it." Search box and filter pills remain for browsing an existing graph.
- **`/eh:optimize-context` now always rebuilds from scratch.** Re-running the skill discards the prior `<workspace>/.eh/graph.db` contents in memory and writes a fresh DB on next save — no stale rows for files that were deleted or renamed between runs.
- **Knowledge → Graph tab refreshes automatically.** The webview hydrates the current graph state on connect (so reopening the panel shows an existing `<workspace>/.eh/graph.db` immediately) and re-fetches nodes/edges automatically when a `/eh:optimize-context` rebuild finishes — no manual click needed.
- **Vendor and minified files are skipped during workspace scans**: `vendor/` (Composer), `__pycache__/` / `.venv` / `venv` (Python), `bin/` / `obj/` / `packages/` (.NET / NuGet), and `target/` are now part of the directory skip list. Filename patterns (`*.min.{js,mjs,css}`, `*.bundle.js`, `*.bundled.js`, `*.umd.js`, `*-min.js`, `*.designer.cs`, `*.generated.cs`, `*.pyc`) are excluded. Files larger than `projectGraph.maxFileSizeKb` are skipped, as are files whose first non-empty line is longer than 1000 characters (catches inline-bundled vendor scripts that don't follow the naming conventions). Drops graph node count on Laravel / Symfony / .NET projects by 50–80%.
- **`treeSitterExtractor` refactored to a per-language dispatcher.** TS / JS / TSX behavior unchanged; PHP / Python / C# plug in as siblings.

## [2.1.1] — 2026-04-22

### Fixed
- **OpenCode agents exit code 1 immediately on spawn (P0)**: `OpenCodeSpawner.spawn()` was building the argv with Claude Code's CLI syntax (`['-p', prompt, '-f', 'json', '-q']`). In OpenCode those flags mean `--password`, `--file`, and nothing, so the process aborted before producing any output. Now emits the correct OpenCode form `['run', '--format', 'json', prompt]` (prompt is positional after the `run` subcommand)
- **`eh_spawn_agent` rejected OpenCode orchestrators with "agent_type could not be resolved"**: the server relied on `AgentStateManager` knowing the orchestrator's runtime type, but OpenCode sessions often reach `eh_spawn_agent` before any `agent.spawn` event has registered one, leaving the type as `undefined` or `"unknown"`. Added an agent-id-prefix fallback (`opencode` / `claude` / `cursor`) that fires only when the primary lookup returns nothing — the existing explicit-override and registered-type paths are unchanged
- **`eh:orchestrate` skill instructions**: rewritten the "Determine worker agent type" step to tell orchestrators to **always pass** `agent_type` explicitly (their own runtime as the default) rather than omitting it and relying on server inference. Server inference is now framed as a fallback, not a contract

## [2.1.0] — 2026-04-20

### Fixed
- **Demo gray-screen freeze (P0)**: clicking Demo spawned all 8 fake agents within a 0–5s burst, overlapping React + PixiJS subsystem rebuilds and crossing the Chromium watchdog threshold — the renderer process was killed without emitting a JS error. Demo spawns are now sequential with a 2s gap between each agent (`SPAWN_INTERVAL_MS` in `useDemoSimulation.ts`), and an unconditional `[EH demo-spawn]` log marks each addition. Real-agent flows never hit this because real spawns are seconds-to-minutes apart, which is why the bug only ever reproduced under the demo
- **File-collision lightning never rendered**: `sparksRef.current` was initialized once on mount with the empty initial `sparks` array and never resynced. The renderer ticker called `updateLightning(sparksRef.current, …)` with a permanently-empty array, so cyan arcs and labels for shared-file collisions never drew. Added the missing `sparksRef.current = sparks` sync next to the other prop→ref assignments
- **Spawn beams drawing to garbage endpoints + never expiring**: `BeamSystem.update` was passed the PixiJS ticker `tickTime` (accumulated seconds since page load) but compared it to `beam.startTime` which was wall-clock ms — `elapsed` came out as roughly `−1.7×10¹²`, so beams never aged past `BEAM_DURATION` and `headProgress` produced wildly off-screen `lineTo` endpoints. `BeamSystem` now uses `Date.now()` internally; all three beam-creation call sites (`useDemoSimulation`, `plan-completed` synthesis, live-event `agent.spawn`) standardised on `Date.now()` for `startTime`
- **Constellation linked author to every agent in the universe**: a knowledge entry authored by a demo agent created links to every other planet on screen — including unrelated real-agent planets that had nothing to do with the demo plan. Rewrote `knowledgeLinksComputed` to be scope-aware: plan knowledge links only among assignees of the active plan; workspace knowledge links only among agents that share a `cwd`; user-authored workspace entries get the gold tint and link all members within each workspace
- **Constellation lines didn't follow dragged planets**: `ConstellationSystem.update` was wired to a `useEffect` with `[knowledgeLinks]` deps, so it only redrew on knowledge changes — never on planet movement. Now redraws every ticker frame so lines track drags
- **Wormholes wiped every 15 seconds**: the extension host's periodic `wormhole-update` broadcast called `setWormholes(ws)` with a full-replace, deleting any wormholes seeded by the demo. The webview handler now preserves entries whose `id` starts with `demo-` and only replaces the non-demo entries
- **Wormhole portals invisible**: the wormholes container was added before the planets container, so the violet spirals rendered behind the planet sprite. Moved the container above planets/moons in `Universe.tsx`, and offset each portal 24px along the connection line so the spiral sits at the planet edge instead of dead-center
- **History replay flooded the webview on init**: `webviewProvider.hydrateWebview` queried 24 hours of session history (uncapped) and 500 historical events, replaying every row onto the React main thread. Reduced to a 10-minute window with 200-event and 50-session caps — large enough to resurrect agents that might still be alive, small enough to not blow the postMessage boundary
- **Phantom agents resurrected on reload**: the session replay treated every row in `agent_sessions` as a live agent, so workers that died without sending `agent.terminate` (terminal killed, crash) reappeared as planets every reload — building up dozens of phantoms over time. The replay now skips sessions with `sessionEnd` set or `sessionStart` older than 10 minutes
- **`pnpm build:webview -- --dev` silently dropped the `--dev` flag**: pnpm's `--` separator handling stripped the arg before it reached the esbuild script, so dev-mode builds always produced production bundles with `__EH_DEV__ = false` and diagnostic logs disabled. Added a dedicated `pnpm build:webview:dev` script that invokes `node webview/esbuild.mjs --dev` directly

### Performance
- **Eliminated O(N²) renderer rebuild cascade on agent spawn**: the planet-rebuild useEffect ran fully on every `agents` change, rebuilding asteroid belts, debris fields, planet positions, and station overlays from scratch each time. Added content-fingerprint caches (`knowledgeLinksComputed`, `planDebris`, `planTasksRec`), referential-stability for `agentStates`/`contextUsage`/`achievementCallbacks`, and wrapped `Universe` in `React.memo`. Agent additions now do incremental updates instead of full rebuilds
- **DebrisSystem cache keyed on content fingerprint**: previously rebuilt the entire debris field on every prop identity change. Now keyed on `(taskCount, lastUpdated)` with persistent `Maps` for incremental updates
- **Asteroid belt diff instead of full rebuild**: `Universe.tsx:1097-1135` now hashes member positions per workspace group and only rebuilds belts whose contour actually changed
- **Pixi ticker hot path cleanup**: ring buffer for ship trail points (replaces shift+push), persistent `planetInfos` and `astroCallbacks` refs (no more per-tick allocation), short-circuit wormhole redraw when endpoints unchanged, conditional tether redraw with persistent `Maps` in `DebrisSystem`, throttled lightning bolt count with cached non-random geometry, and a generic `GraphicsPool` backing object pools for jet spray and shooting stars
- **Stores given hard caps**: ring buffers for `timeline` and `logs` slices in `activitySlice`, O(1) LRU prune for `fileActivity`, debounced `setSingularityStats` (1s), `React.startTransition` for non-urgent state updates
- **Visibility-pause cleanup**: hidden→visible transitions now clear `activeShipsRef` and `spawnedShipIdsRef` so a long hide doesn't dump a stampede of accumulated work onto the first visible frame
- **Extension-host work bounded**: indexed `WHERE agent_id=? AND session_end IS NULL` with in-memory open-session cache, batched SQLite inserts via 250ms flush window with `BEGIN/COMMIT`, coalesced webview `postMessage` into 50–100ms `events-batch` packets, dirty-flag DB save (only writes on actual mutations), and hash-based skip when trace/insights/heartbeat/wormhole payloads are unchanged
- **Trace-span batching**: demo simulation per-tick spans collapse into a single `setTraceSpans` call instead of one per agent; demo trace cap at 500 spans

### Added
- **Demo now showcases every visualization**: seeded plan knowledge from four authors (Claude, Copilot, Cursor, Gemini) so the constellation lights up with multiple plan + workspace lines from the moment all 8 agents spawn; seeded three wormholes between cooperating workspace pairs (`claude↔opencode`, `copilot↔cursor`, `cursor↔gemini`) so the violet portals and flowing particles are visible without needing real cross-agent file correlation
- **`eh_stop_all_workers` MCP tool + `/eh:abort-plan` skill**: kills every spawned worker for a plan in one call. Backs the orchestrator-side need to abort a runaway multi-agent run without picking off agents one-by-one
- **`pnpm build:webview:dev` script**: builds the webview bundle with `__EH_DEV__ = true` so `[EH demo-diag]`/`[EH pixi-tick]` instrumentation logs fire in the webview devtools
- **`window.error` and `unhandledrejection` listeners in the webview entry**: catch any sync exception or unhandled promise rejection that previously died silently before `[EH boot]` logged

### Changed
- **`spawnRegistry` linked-session resolution**: heartbeats and task claims now backfill the spawn registry's session map so `eh_stop_agent` can resolve agents by either spawn ID or session ID (fixed a class of "agent shows in UI but `eh_stop_agent` says not found" bugs)
- **Webview `event-history` replay window**: 24h → 10min, events 500 → 200, sessions uncapped → capped 50
- **Demo-only wormholes preserved across `wormhole-update` broadcasts**: handler now merges instead of replaces

## [2.0.3] — 2026-04-19

### Fixed
- **OpenCode spawn crash on Windows paths with spaces**: `cmd.exe /s /c` strips outer quotes from the command string, breaking paths like `C:\Program Files\nodejs\opencode.cmd`. `buildFinalArgs()` now wraps the full command in an outer quote layer with `windowsVerbatimArguments: true`, matching the canonical `cross-spawn` pattern. Error was `'C:\Program' is not recognized as an internal or external command`
- **Claude Code "no stdin data" warning on spawn**: batch-mode agents (`-p`) receive their prompt via argv, not stdin. The open stdin pipe caused Claude Code to wait 3 seconds printing a noisy warning before proceeding. `child.stdin.end()` now closes it immediately
- **Claude Code silent exit code 1 on expired auth**: batch mode cannot do interactive re-authentication. When OAuth tokens expire (e.g. 12-hour corporate rotations), spawned agents fail silently with exit code 1. `parseStreamJsonFailure()` now detects `authentication_failed` / `api_error_status: 401` from stream-json stdout and shows a VS Code notification with an "Open Claude Terminal" button for re-auth
- **Stale agents persist in UI indefinitely (P0)**: agents whose processes ended without sending `agent.terminate` (terminal killed, crash, VS Code restart) were reconstructed as "alive" from SQLite event history. Two fixes: (1) `spawnRegistry.onAgentExit()` callback injects synthetic `agent.terminate` events through the full pipeline (AgentStateManager → SQLite → webview) when a process exits or terminal closes; (2) the 30-second heartbeat check auto-evicts agents with `lost` status (>5 min silence) that aren't in the spawn registry
- **Session table row explosion**: `agent_sessions` table created ~965 rows per agent instead of 1 because each `agent.spawn` event used a new timestamp as part of the `(agent_id, session_start)` primary key. Now checks for an existing open session before inserting
- **Green status dots on dead agents**: the Agents sidebar showed green for all idle agents regardless of heartbeat status. Now uses heartbeat data: green (alive), amber (stale), gray (lost)
- **API/UI agent list inconsistency**: `eh_list_agents` (in-memory) and the UI (SQLite replay) returned different agent counts after restarts. Addressed by heartbeat auto-eviction and spawn-exit terminate events keeping both in sync
- **Orchestrator role badge never showing (4th report)**: hook-connected agents (not spawned by EH) don't know their own `session_id`. When calling MCP tools like `eh_claim_orchestrator`, the AI model guesses an `agent_id` (e.g. `"claude-code"`) that doesn't match the `session_id` from hook events (e.g. `"a1b2c3d4-e5f6-..."`). Added `resolveAgentId()` to the MCP server that fuzzy-matches against known agents by ID prefix, type, or heartbeat status. Applied to `eh_claim_orchestrator`, `eh_spawn_agent`, `eh_stop_agent`, and `eh_reassign_task`

### Added
- **`Event Horizon: Clear Stale Agents` command**: command palette action that purges all stale/lost agents with no running process. Emits synthetic terminate events so cleanup propagates to SQLite and webview
- **`eh_purge_stale_agents` MCP tool**: agents can programmatically purge stale agents from the dashboard
- **Stdout capture on spawn failure**: last 8 KB of stdout is buffered and dumped to the "Event Horizon — Agents" output channel on non-zero exit. No more silent failures from stream-json CLIs
- **Error notifications on spawn failure**: all spawners (Claude, OpenCode, Cursor) now show VS Code error notifications when agents exit non-zero, directing users to the output channel for details

## [2.0.2] — 2026-04-15

### Fixed
- **Agent spawn ENOENT on Windows for npm-installed CLIs**: `resolveCommand()` used `where` to locate binaries, but on Windows `where opencode` returns both the extensionless Unix shell script (`C:\Program Files\nodejs\opencode`) and the `.cmd` shim (`C:\Program Files\nodejs\opencode.cmd`). The function picked the first result — the extensionless file — which Node cannot execute with `shell: false`, causing `spawn ENOENT`. Now prefers entries with Windows-executable extensions (`.cmd`, `.bat`, `.exe`, `.ps1`) over extensionless files, so the `.cmd` shim is selected and properly wrapped via `cmd.exe /d /s /c`. Affects all agent spawners (Claude Code, OpenCode, Cursor)
- **Orchestrator role and role badges not showing in UI**: when an agent claimed the orchestrator role via `eh_claim_orchestrator`, the role assignment was stored in `RoleManager` with an `agentId`, but the `agentRoleMap` broadcast to the webview was built exclusively from `spawnRegistry.getAgentRoleMap()` — which only knows about agents spawned through the spawn registry. Hook-connected agents (the common case) were invisible. The role map is now built from both sources. The Roles panel's Agent Assignments section also only matched roles by `agentType`, skipping `agentId`-based assignments entirely — now checks both
- **OpenCode agents showing "/" as working directory**: OpenCode's VS Code extension plugin can send `cwd="/"` when the project path resolves to the filesystem root (e.g. `URL.pathname` from `file:///`). This truthy value bypassed the workspace folder fallback injection. Root-only paths (`/`, `C:\`) are now treated as missing, so the primary workspace folder is injected instead
- **Knowledge tab Plan section showing stale entries from old plans**: all knowledge broadcasts used `getAllEntries()` without a plan ID, so plan-scoped entries were always read from the `_default` bucket — entries from whichever plan happened to not pass a `plan_id` to `eh_write_shared`. Now tracks the webview's selected plan ID and passes it through to all knowledge queries. Switching plans in the sidebar immediately refreshes the Plan knowledge section. Plan changes (load, task update, completion) also trigger a knowledge re-broadcast

### Dependencies
- `react` 19.2.4 → 19.2.5
- `react-dom` 19.2.4 → 19.2.5
- `vitest` 4.1.2 → 4.1.4
- `@types/node` 25.5.2 → 25.6.0
- `globals` 17.4.0 → 17.5.0

## [2.0.1] — 2026-04-14

### Fixed
- **Extension crash on activation: `ENOENT ... out/sql-wasm.wasm`**: the shipped 2.0.0 VSIX was missing sql.js's WASM binary. `esbuild --bundle` inlines JavaScript but cannot embed binary assets, and `vsce package --no-dependencies` strips `node_modules/` — so the WASM had nowhere to live at install time. Added `scripts/copy-sql-wasm.mjs` that copies `node_modules/sql.js/dist/sql-wasm.wasm` into `out/` as part of every build path (tsc dev, esbuild prod, VSIX packaging). `persistence.ts` now passes an explicit `locateFile` callback to `initSqlJs` that resolves via `__dirname` in prod and falls back to `require.resolve('sql.js/dist/sql-wasm.wasm')` for tests, so the WASM is always found regardless of how the extension was installed
- **Agent spawn failing with "terminal process terminated with exit code 1" on Windows**: spawners built a single shell command string using PowerShell-only syntax (`[System.IO.File]::ReadAllText(...)`) and then passed it to `cp.spawn({ shell: true })`, which on Windows defaults to `cmd.exe` via `COMSPEC`. `cmd.exe` could not parse the PowerShell syntax and exited 1 before the CLI ever ran — no output, no logs, no recourse. Rewrote every spawn path to argv-style `cp.spawn(bin, [...args], { shell: false })`: no shell between us and the CLI, no escaping, no temp files. Windows shim files (`.cmd` / `.bat` / `.ps1`) are detected and wrapped correctly. Interactive mode now uses `createTerminal({ shellPath, shellArgs })` so VS Code runs the CLI directly as the terminal's root process
- **Silent spawn failures**: added an `Event Horizon — Agents` output channel that logs every spawn (resolved path, args with prompts redacted, cwd) and mirrors stderr — so the next time a child process dies the user actually has something to read
- **OpenCode orchestrator spawning Claude workers (and vice-versa)**: `eh_spawn_agent` required `agent_type` and did nothing server-side when it was omitted, so worker runtime was entirely at the mercy of the orchestrator LLM remembering (and correctly stating) its own type. The server now defaults worker `agent_type` to the orchestrator's registered runtime — OpenCode orchestrator → OpenCode workers, Claude orchestrator → Claude workers — without the LLM having to pass anything. `agent_type` is now optional in the tool schema; explicit values still override (for `--agent` flags and `[agent: X]` task metadata). Orchestrate skill updated to instruct agents to omit the param unless overriding
- **Knowledge tab empty on extension open**: the auto-seed pass for workspace instruction files fired before the webview existed, so its `knowledge-update` broadcast was dropped and the tab stayed empty forever. `hydrateWebview` now re-broadcasts current knowledge when the webview signals `ready`, so entries show up whether they were written before or after the panel mounted
- **Kanban task cards overflowing their columns**: long auto-generated task IDs pushed cards past their grid cell width on narrow panels. Grid cells and `TaskCard` now have `minWidth: 0` + `overflowWrap: anywhere`, and the ID span no longer refuses to shrink

### Added
- **Workspace instruction file auto-discovery**: the extension now globs `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `copilot-instructions.md`, `.github/copilot-instructions.md`, and `.claude/rules/**/*.md` across every workspace folder via `vscode.workspace.findFiles`. Each file becomes its own workspace knowledge entry (no more 20-section merge) with a stable `auto:<relPath>` key, tier assignment (root instructions → L1, `.claude/rules/*` → L2), and `source: auto` tag
- **Live sync via `FileSystemWatcher`**: creating, editing, or deleting an instruction file updates the corresponding Knowledge entry within ~1s without a VS Code reload. Workspace folder add/remove triggers a full re-scan
- **`source` field on `KnowledgeEntry`**: `auto` (scanned), `user` (typed in the UI), or `agent` (written via `eh_write_shared`). `writeIfNotUserAuthored` helper ensures re-scans never overwrite user- or agent-authored entries
- **Tier grouping + auto pill in Knowledge tab**: the Workspace section now groups entries by tier with L0 / L1 / L2 sub-headers and counts. Auto-discovered entries show a dashed "auto" pill with a tooltip explaining they came from an instruction file
- **`eventHorizon.knowledge.autoDiscover` setting** (boolean, default `true`): disable to opt out of auto-scanning instruction files — useful if you only want knowledge that was explicitly written by agents or via the UI

## [2.0.0] — 2026-04-13

### Added
- **SQLite event persistence**: all agent events stored verbatim in a local SQLite database (sql.js WASM) at the extension's global storage path. Events survive VS Code reloads and restarts. Configurable via `eventHorizon.persistence.enabled` and `eventHorizon.persistence.retentionDays` (default 30 days). Auto-pruning removes events older than the retention period on activation
- **Event replay on reload**: on webview hydration, last 24 hours of historical events and agent sessions are sent to the UI. Logs tab shows previous session events, agents from recent sessions appear in the agent list
- **Full-text event search**: FTS5-indexed events searchable by payload content (tool names, file paths, agent names). Falls back to LIKE-based search when FTS5 is unavailable
- **Agent session tracking**: spawn/terminate events create session records with token usage, cost, and event count aggregates
- **WebSocket endpoint**: bidirectional WebSocket server at `/ws` path with auth token verification, debounced broadcasts (100ms batching), and ping/pong health checks. Configurable via `eventHorizon.websocket.enabled`
- **EventBus batch debouncing**: new `onBatch(prefix, handler, windowMs)` method accumulates rapid events by type prefix and delivers them as a single array after the window. Existing synchronous listeners unchanged
- **Hierarchical event metadata**: `AgentEvent` now carries optional `workspace` and `category` fields for structured filtering. `deriveEventCategory()` helper extracts category from event type prefix
- **Context layer classification**: TokenAnalyzer classifies token usage per agent into 4 layers — System Prompt (estimated from first cache creation), Conversation History, Tool Results, and Cached Tokens. Tracks usage ratio against configurable context window size (default 200k)
- **Context fuel gauge on planets**: 270-degree arc around each planet showing context window usage. Color shifts from cyan (<50%) to amber (50-80%) to red (>80%). Critical usage (>90%) triggers pulse animation. Configurable via `eventHorizon.contextGauge.enabled` and `eventHorizon.contextGauge.windowSize`
- **Context Layers panel section** in the Costs tab: per-agent stacked horizontal bars with System (blue), Conversation (teal), and Tool Results (amber) breakdown. Shows usage as "124k / 200k (62%)" with color-coded percentage
- **Temporal validity on shared knowledge**: `validFrom`/`validUntil` fields. Agents can set expiration via `eh_write_shared` (`valid_until` parameter). `eh_read_shared` excludes expired entries by default (`include_expired: true` to see them)
- **Knowledge tab temporal-validity UI**: stats header showing active / never-expire / expiring-within-24h / expired counts; "Show expired entries" toggle (default off); "Expires after" dropdown (Never / 1h / 6h / 24h / 7d / 30d) in Add and Edit forms; +24h "Extend" button on expired entries for one-click resurrection; expired entries shown dimmed with strikethrough and red "EXPIRED" badge
- **Knowledge tab 4-tier loading model**: collapsible info banner explaining how knowledge loads into agents. Tier badges (L0/L1/L2) on every entry row and section header. Tier picker in Add/Edit forms for workspace entries (L0 = critical identity, L1 = essentials). L3 explainer card directs users to Activity → Logs search or `eh_search_events` for deep search over persisted event history. New `tier` field on `KnowledgeEntry` (optional, defaults workspace→L1, plan→L2)
- **Event search engine with query sanitization**: `EventSearchEngine` wraps SQLite FTS queries with a 4-stage sanitization pipeline — short queries pass through, long queries extract last question, fall back to last meaningful sentence, then truncate to last 500 chars. Prevents 89× retrieval degradation from system-prompt contamination
- **`eh_search_events` MCP tool**: agents can full-text search persisted events. Supports filters by agent ID, type, and time range
- **Search bar in Logs panel**: press Enter to trigger persistence-backed DB search. Results replace live feed; "Clear search" button returns to live mode. Currently-selected agent and type filter are passed as search constraints
- **Cross-agent file correlation**: `CrossAgentCorrelator` tracks which files multiple agents touched within a 10-minute window. Builds wormhole connections between agent pairs that share files. Strength scales with shared file count (capped at 1.0). Prunes correlations older than 30 minutes. Broadcasts active wormholes to webview every 15s
- **Wormhole visuals on planets**: purple swirling portals at correlated agents' planets, connected by a flowing-particle line. Stronger correlations are more opaque. Portals spin in opposite directions; particles flow along the connection
- **Execution replay drill-down**: done/failed plan tasks have a "▶ View Execution" button. Opens a modal showing all events during that task's execution window — tool calls, file reads/writes, results
- **Agent CLI auto-detection**: on extension activation, scans PATH for installed agent CLIs (`claude`, `opencode`, `cursor`) and checks for the GitHub Copilot extension. When any agent is installed but missing EH hooks, shows a notification with a "Configure" button → multi-select QuickPick → runs hook setup. Toggleable via `eventHorizon.autoDetect.enabled`
- **Data export command** ("Event Horizon: Export Data..."): 3-step UI for exporting Events (JSON/CSV) or Agent Sessions (JSON) filtered by date range (24h / 7d / 30d / all). CSV escapes payload as JSON string
- **6 new settings** under `eventHorizon.*`: `persistence.enabled`, `persistence.retentionDays`, `websocket.enabled`, `contextGauge.enabled`, `contextGauge.windowSize`, `autoDetect.enabled`
- **`eh:orchestrate` skill**: new bundled skill for managing plans as an orchestrator — spawns worker agents, assigns tasks by role, monitors progress, handles failures with model escalation. Falls back to self-implementation when spawning fails. Supports `--agent` flag to override worker agent type. Agent type resolution: user override → task metadata → same as orchestrator
- **`tier` parameter on `eh_write_shared` MCP tool**: agents can self-tier their knowledge entries (L0/L1/L2). Returned in `eh_read_shared` results so agents know the tier of each entry
- **Orchestrator and role badges in Agents sidebar**: orchestrator agents show a gold `★ ORCH` badge; agents with an assigned role show a colored role badge (implementer / reviewer / tester / researcher / planner / debugger). Both badges have tooltips. Maps hydrate on webview load and rebroadcast on plan changes and agent spawn/stop
- **Worker failure notifications pushed to orchestrator**: when a worker fires `agent.error` or `task.fail`, Event Horizon now sends a message to every active plan's orchestrator describing the failure and suggesting `eh_retry_task` / `eh_reassign_task`. Self-notifications are suppressed so the orchestrator's own errors don't loop. `eh:orchestrate` skill and the Orchestrator role instructions both include the "check messages before status" pattern
- **Optional interactive spawn mode**: `eh_spawn_agent` accepts a new `interactive: true` parameter. When set, spawns Claude without `-p` so the user can type follow-up prompts in the terminal and the agent responds. Default behavior (batch `-p` mode) is unchanged — still correct for orchestrated work
- **Worker silence watchdog**: spawned workers that emit no events for 10 minutes (configurable via `eventHorizon.watchdog.timeoutMinutes`, set 0 to disable) are auto-failed. A synthetic `task.fail` fires so the orchestrator gets a notification and the child process is killed, freeing up tokens. Only workers with a claimed / in-progress task are checked; interactive workers are always excluded so they can legitimately wait for user input
- **Open VSX publishing**: stable releases (`master`) now publish to the Open VSX Registry in addition to the VS Code Marketplace. A single publish reaches Cursor, VSCodium, Windsurf, Gitpod, Eclipse Theia, Coder / code-server, and every other VS Code fork. Driven by a new `OVSX_PAT` repo secret and `ovsx` devDependency; the CI step is `continue-on-error: true` so a missing/expired token never blocks the VS Code Marketplace publish. Pre-release branches (`release/*`) do **not** publish to Open VSX — they'd collide with the eventual stable `X.Y.Z` publish since both use the same version string. Test pre-releases by downloading the VSIX from the GitHub pre-release page and installing it manually
- **Per-editor install docs**: README gains Open VSX version + downloads badges and a new `## Install` section with per-editor instructions (VS Code, Cursor, VSCodium, Windsurf, Gitpod, Eclipse Theia, Coder). New `docs/PUBLISHING.md` runbook covers token generation, namespace claim, manual publish fallback, and verification. New `docs/MARKETPLACES.md` is the canonical editor → marketplace coverage matrix and explains why Visual Studio IDE is not a target. `CONTRIBUTING.md` cross-links the publishing runbook
- **Broader editor compatibility**: `engines.vscode` lowered from `^1.110.0` to `^1.100.0` so Cursor (currently tracking VS Code 1.105.x) and other forks on slightly older VS Code bases can install the extension. No 1.110-specific APIs were in use

### Improved
- **`eh:research` skill** now instructs researchers to call `eh_search_events` and `eh_read_shared` BEFORE re-exploring the codebase. Also saves non-trivial findings via `eh_write_shared` with `valid_until` for time-bound facts
- **`eh:debug` skill** has explicit guidance to use `eh_search_events` for error recurrence, tool-call history on suspect files, prior task failures, and recent file writers. Often surfaces the introducing change in seconds vs hours of git blame
- **`eh:optimize-context` skill** rewritten around the 4-tier loading model. Goal shifts from "shrink CLAUDE.md" to "tier the content so wake-up cost is small while full detail stays available on demand". Suggests moving dated content to shared knowledge with `valid_until` instead of deleting
- **`eh:create-plan` skill** reinforces `eh_claim_orchestrator` as CRITICAL mandatory step — added to both step 10 and Rules section
- **`eh:review` skill** expanded from 5-step to 4-phase process — completeness check, build verification pipeline, code review, cross-check. Blocker/suggestion/nit severity system
- **`eh:work-on-plan` skill** added mandatory `pnpm lint && pnpm build && pnpm test` verification step after completing all tasks
- **Reviewer role** requires full verification pipeline (lint + build + test must all pass) and completeness check (all requested tasks must be done) before approving work
- **`eh_get_team_status` MCP tool** includes `contextUsageRatio`, `contextTokensUsed`, and `contextWindowSize` per agent. Orchestrators can avoid assigning new tasks to agents near their context limit

### Fixed
- **`eh_stop_agent` now actually terminates the spawned process**: previously it only disposed the VS Code terminal, but the underlying `claude -p` / `opencode` / `cursor` process kept running and burned tokens. Spawned agents are now wired to a `vscode.Pseudoterminal` backed by a real `child_process.ChildProcess`, tracked by PID. Stop performs a graceful SIGTERM and escalates to SIGKILL if the process hasn't exited within 3 seconds. User-closing the terminal also kills the process
- **Spawned agents couldn't call EH MCP tools**: `--allowedTools` only listed built-in tools (Edit, Write, Read, etc.) but not MCP tools, so spawned workers got "permission denied" errors. Now includes `mcp__event-horizon__*` and `Skill` tool patterns
- **Spawned agents had wrong working directory**: when no `cwd` was passed to `eh_spawn_agent`, it fell back to `vscode.workspace.workspaceFolders[0]` which could be empty or wrong. Now falls back to the orchestrator's `cwd` from agent state before the workspace folder
- **Demo mode crash**: OperationsView was calling `setTimeout → setState` during render body, creating an infinite re-render loop. Moved elapsed-time calculation into a proper `useEffect`
- **first_contact / ground_control achievements fired on every reload**: race condition — the agents useEffect fired before `init-medals` restored the unlocked list. Added `medalsHydrated` gate; unlocks suppressed until state is restored
- **Default-view flash**: viewMode defaulted to 'universe' and only got overwritten when `init-settings` arrived, so users who configured 'operations' as default briefly saw universe first. Added `settingsHydrated` flag; both views hidden until user preference applied
- **Phantom planets/ships when switching from Operations → Universe**: agents that terminated while Universe was hidden got queued into the spiral-out animation; on return, dozens flew to the singularity at once. Now the spiral queue + ship container are drained when becoming hidden
- **"View Execution" always empty**: was filtering events by agentId, but the plan's `assigneeId` never matches the Claude session UUID in persisted events. Removed the agentId filter; widened time window by 5 min on each side
- **Costs tab stuck at 0% forever**: agents were included in `cacheHitByAgent` even with zero token data, causing the empty-state check to fail and show all-zero metrics. Now excludes agents with no token activity
- **Costs tab showing "No Cost Data Yet" forever for Claude Code sessions**: the transcript watcher (Claude Code's richer event source) bypassed the event bus and never reached TokenAnalyzer, while simultaneously stripping the per-turn `*Delta` fields from its events. Net result: the analyzer saw zero tokens regardless of how long you worked. Transcript events now feed TokenAnalyzer directly, deltas are preserved in the payload, and TokenAnalyzer accumulates per-turn deltas in addition to cumulative totals. Cache hit ratios, context layers, and duplicate-read detection now populate as soon as the first turn completes
- **`eh_get_shared_summary` MCP tool** respects temporal validity. Expired entries are excluded by default. New optional `include_expired` parameter to opt in
- **Knowledge tab font sizes** standardized to match LogsPanel/OverviewPanel conventions — md (12) for primary content, sm (11) for metadata and controls

## [1.3.1] — 2026-04-08

### Fixed
- **Kanban column alignment (final fix)**: replaced dual-flex layout with CSS Grid — headers and cards now share the exact same grid column tracks, so they cannot diverge when the sidebar opens/closes or the panel resizes
- **Knowledge tab missing copilot-instructions.md**: the "no headings" fallback for non-markdown files only triggered when no sections had been found globally, so once CLAUDE.md populated sections, all subsequent files without markdown headings (copilot-instructions.md, .cursorrules) were silently skipped. Now tracks per-file
- **Context optimizer fired per project in multi-root workspaces**: 8 projects produced 8 separate notifications. Now collects all large instruction files first and shows ONE summary notification per session
- **Orchestrator role not claimed after creating a plan**: `eh:create-plan` now explicitly calls `eh_claim_orchestrator` after loading the plan so the orchestrator role persists across MCP calls
- **Auth token rotated on every extension restart**: hooks and MCP configs became stale after every VS Code reload. Token is now persisted in globalState and only generated once on first install
- **Stale project-level MCP server entries**: project-level `.claude.json` files with old tokens caused "SDK auth failed" errors. Now cleaned up automatically — MCP server is registered globally only
- **Spawned agents couldn't use Edit/Write tools**: agents spawned with `-p` (print mode) lacked tool permissions. Now passes `--allowedTools Edit,Write,Read,Grep,Glob,Bash,NotebookEdit` to spawn and resume commands
- **Agent profiler showed "UNKNOWN" type and "$-1.00" cost**: agents interacting only via MCP weren't in the state manager. Now infers agent type from ID pattern and defaults costs to 0. Stale profiler data in globalState is migrated on restore
- **Orchestrator spawn failures ("Only the orchestrator can spawn agents")**: `isOrchestrator()` now auto-promotes the calling agent if no orchestrator is set on the plan. Diagnostic error messages show the ID mismatch
- **Costs tab showed 0% with no data**: cache efficiency section rendered even when no agents had sent token data. Now shows "No Cost Data Yet" empty state when there's nothing meaningful to display
- **MCP tool descriptions confused the orchestrator**: `eh_spawn_agent` agent_type was confused with role names, prompt was omitted. Descriptions now include explicit examples and warnings

### Improved
- **`eh:optimize-context` skill**: now offers to create CLAUDE.md and other instruction files if none exist in the workspace (explores project, generates concise context)
- **`eh:create-plan` skill**: explicitly claims orchestrator role after loading the plan
- **Cursor token tracking**: captures input/output tokens, cache read/creation, cost, and num_turns from stop, sessionEnd, afterAgentResponse, and subagentStop hooks
- **Knowledge auto-seed recursive scan**: discovers instruction files up to 4 levels deep in nested monorepo structures
- **Orchestrator role instructions**: clearer spawn examples with all required parameters, warns against using Skill tool directly

### Security
- **Vite 7.3.1 → 7.3.2**: fixes 3 CVEs — arbitrary file read via WebSocket, path traversal in optimized deps, server.fs.deny bypass

## [1.3.0] — 2026-04-07

### Added — Token Optimization & Quality Assurance
- **Acceptance criteria in plans**: tasks now support `**Accept**:` (criteria), `**Verify**:` (command), `<!-- complexity: low|medium|high -->`, and `<!-- model: haiku|sonnet|opus -->` metadata. Parsed automatically from plan markdown and stored in PlanTask
- **Kanban complexity badges**: colored dots on task cards — green (low), amber (medium), red (high) — plus model tier label, verification status icon (checkmark/X/dash), and collapsible acceptance criteria section
- **`eh_verify_task` MCP tool**: executes a task's verify command with 60s timeout, updates verificationStatus (passed/failed), returns exit code and truncated output. Auto-passes tasks without verify commands
- **`eh:verify-task` skill**: batch-verifies all completed tasks, handles pass/fail/flaky decisions, broadcasts summary to all agents
- **ModelTierManager**: tiered model selection that recommends the cheapest viable model per task complexity + role. Tracks first-attempt success rates, drops underperformers below threshold (default 30%), persists stats across sessions
- **Model escalation on retry**: `eh_retry_task` auto-escalates to the next model tier (haiku → sonnet → opus) on verification failure. Success/failure stats feed back into recommendations
- **Self-verification in `eh:work-on-plan`**: agents must check acceptance criteria and run verify commands before marking tasks done, with up to 2 self-fix attempts on failure
- **TokenAnalyzer**: processes agent events to produce cost insights — cache hit ratios, compaction frequency, duplicate file reads, cost anomalies, and actionable recommendations. Insights forwarded to webview every 30 seconds
- **`eh_get_cost_insights` MCP tool**: returns cache efficiency, compaction pressure, duplicate reads, anomalies, model efficiency stats, and text recommendations. Orchestrators can use this for cost-aware decisions
- **Cost Insights panel**: new "Costs" tab in Operations view with 6 sections — Recommendations, Cache Efficiency (per-agent bar charts), Context Pressure (compaction frequency), Duplicate Reads (expandable with "Add to Shared Knowledge" button), Cost Anomalies, and Model Efficiency (success rate + avg cost grid). Updates live every 30 seconds
- **Context Optimizer role**: 8th built-in role with `eh:optimize-context` skill. Analyzes instruction files (CLAUDE.md, .cursorrules, copilot-instructions.md), identifies redundancy, extracts path-scoped rules and on-demand skills, reports before/after token savings. Always creates backups
- **Context optimization trigger**: on activation and file save, scans instruction files and shows a notification when they exceed the configurable token threshold (default 3000 tokens). "Optimize" button launches the context optimizer in a terminal. New `eventHorizon.contextOptimizer.threshold` setting

### Improved
- **`eh:create-plan` skill**: now requires Accept, Verify, complexity, and model metadata per task. Includes acceptance criteria clarification step and scope heuristic (low <50 lines, medium 50-200, high 200+)
- **`eh:work-on-plan` skill**: agents must update BOTH the MCP state AND the plan markdown file when completing tasks. Added "ALWAYS UPDATE THE PLAN FILE" and "ALWAYS SELF-VERIFY" rules
- **Orchestrator role instructions**: updated with tiered model workflow — use recommended models, verify completed work, handle verification failures with auto-escalation

## [1.2.1] — 2026-04-06

### Fixed
- **Cursor connect button**: the "Install" button was disabled with a "Soon" label even though the full Cursor connector (hooks, MCP registration, agent definitions) was already implemented. Now shows "Install" like the other agents
- **Kanban "All Columns" setting not persisting**: `useSettingsPersistence` fired on initial render with the Zustand default (`false`), overwriting the saved VS Code config before `init-settings` could restore it. Added a first-render skip so the saved preference is respected
- **Orchestrator role not visible in Roles tab**: `eh_load_plan` and `eh_claim_orchestrator` set the plan's orchestrator ID but never called `roleManager.assignRole()`, so the role assignment didn't appear in the UI. Both now auto-assign the `orchestrator` role
- **Spawn command fails on Windows (PowerShell)**: prompts containing double quotes, negative numbers (`-93.7474`), or special characters broke because `shellEscape()` used bash conventions (`\"`) that PowerShell doesn't recognize. Replaced inline escaping with a temp-file approach — prompt is written to `os.tmpdir()` and read via `[System.IO.File]::ReadAllText()` (PowerShell) or `$(cat ...)` (bash). Temp file auto-deleted after command runs
- **Spawn command missing `--verbose` flag**: Claude CLI requires `--verbose` when combining `-p` with `--output-format stream-json`. Added to all Claude Code spawn and resume commands
- **Kanban role tags misaligned**: role labels were crammed inline with the task ID and title, overflowing and clipping outside the card. Moved to their own row below the title, styled as rounded pills with tinted background
- **Demo crash "Cannot read properties of null (reading 'remove')"**: PixiJS app cleanup accessed `app.canvas` without null-checking `app`, which could be null if initialization failed. Added optional chaining (`app?.canvas`, `app?.destroy()`)

### Improved
- **Knowledge auto-seed expanded**: added `copilot-instructions.md` and `.copilot-instructions.md` to the instruction file scan, alongside the existing `.github/copilot-instructions.md`

## [1.2.0] — 2026-04-05

### Added — Orchestration Engine
- **Orchestrator role**: 7th built-in role, auto-promoted when an agent loads a plan via `eh_load_plan`. Any agent type can be orchestrator
- **SpawnRegistry**: pluggable backend for spawning agents in VS Code terminals — ClaudeCodeSpawner, OpenCodeSpawner, CursorSpawner. Session resume via `--resume`, role injection, model selection
- **Scheduling strategies**: `<!-- strategy: round-robin|least-busy|capability-match|dependency-first -->` in plan metadata. `eh_auto_assign` dispatches tasks automatically
- **Cascade failure + retry**: failed tasks cascade-fail dependents (`onDependencyFailure: cascade|block|ignore`). `eh_retry_task` resets and un-cascades. `<!-- maxAutoRetries: 2 -->` for auto-retry
- **Task recommendations**: `eh_recommend_task` scores tasks by role match (40%), profiler (30%), load (20%), dependency priority (10%). Auto-select on empty `eh_claim_task`
- **Shared Knowledge Store**: workspace (persistent) + plan (contextual) scopes. Both humans and agents contribute. Auto-seeded from CLAUDE.md, .cursorrules, AGENTS.md. 4 MCP tools: `eh_write_shared`, `eh_read_shared`, `eh_get_shared_summary`, `eh_delete_shared`
- **Git worktree isolation**: per-agent workspaces via `git worktree`. Toggle in Settings + Operations status bar. `eh_create_worktree` / `eh_remove_worktree` MCP tools
- **Heartbeat system**: `eh_heartbeat` MCP tool, 30s check interval, alive/stale/lost status with planet pulse animation
- **Budget controls**: per-plan spending limits (`<!-- maxBudgetUsd: 5.00 -->`), per-agent breakdown, fuel gauge in CommandCenter, warning at 80%, `eh_get_budget` / `eh_request_budget_increase` MCP tools
- **Session persistence**: SessionStore saves per-agent per-task session IDs for `--resume` on re-spawn
- **Multi-plan orchestration**: multiple active plans with independent orchestrators, budgets, and task assignments

### Added — Agent Coverage
- **Full Cursor integration**: all 20 Cursor hook events mapped (sessionStart, sessionEnd, preToolUse, postToolUse, postToolUseFailure, subagentStart, subagentStop, preCompact, + shell/file/MCP/agent/tab hooks). MCP server registered in `~/.cursor/mcp.json`. Skills synced to `~/.cursor/skills/`. Custom subagent definition at `~/.cursor/agents/event-horizon-worker.md`. One-click setup, auto-update on activation
- **Copilot expanded to 13 hooks**: added PostToolUseFailure, PermissionRequest, Notification, TeammateIdle, TaskCompleted. Richer telemetry: modelName, transcriptPath, mcpServers, duration, numTurns, stopReason
- **Claude Code expanded to 26 hooks**: added PermissionDenied, StopFailure, CwdChanged, FileChanged, TaskCreated, PostCompact, Elicitation/ElicitationResult with enriched payloads
- **Skill sync from bundled definitions**: works for all agent types without requiring Claude Code installed

### Added — Observability
- **Structured trace spans**: TraceStore with 1000-span buffer, start/end pairing, agent/type filters. `eh_get_traces` MCP tool
- **Activity tab**: merged Logs + Timeline + Traces into one tab with sub-toggle (Timeline / Traces / Logs). Traces waterfall with compact/proportional modes
- **MCP server stations**: hexagonal entities orbiting planets, green/red by connection status, pulse on tool calls, docking tubes to parent planet
- **Context compaction visualization**: planet shrink→re-inflate animation on PostCompact, orange timeline markers
- **Dependency DAG**: integrated into Plan tab as Kanban/Dependencies toggle. Topological sort layout, critical path highlighting, cycle detection warnings

### Added — Universe Visual Polish
- **Orchestrator star**: golden glow + emission rays on orchestrator planets
- **Spawn beams**: colored beams from orchestrator to workers on `eh_spawn_agent`
- **Synthesis beams**: all workers beam back to orchestrator on plan completion
- **Dependency tethers**: lines between debris with blockedBy relationships, critical path gold glow, cascade failure zigzag chains, completed chain fade-out
- **Knowledge constellations**: lines between knowledge-sharing planets (workspace=dim dotted, plan=bright solid, user=gold, agent=type-colored)
- **Budget fuel gauge**: green→yellow→red progress bar with flash at 80%+
- **Spawn animation**: nebula condensation → planet formation over ~2s
- **Heartbeat pulse**: green ring (alive), amber (stale), grey (lost)

### Added — UI & UX
- **Knowledge Panel**: Operations Dashboard tab with workspace + plan sections, add/edit/delete, search/filter, real-time updates
- **"Tell All" button**: broadcasts workspace knowledge to all agents (Universe + Operations views)
- **Retry badges**: orange "RETRY xN" on Kanban cards + debris red/gold pulse
- **Recommendation badges**: "REC: [agent-type]" teal badge on pending tasks
- **Roles panel improvements**: orchestrator pinned top-left, agent role summary section, sticky header
- **Skills panel sticky header**: search + agent filter rows fixed on scroll
- **Settings modal sticky header**: SETTINGS + X always visible
- **Worktree isolation toggle**: in Settings modal + Operations status bar
- **Status bar click-to-terminal**: QuickPick when agents need interaction
- **Spawn UI**: Quick Launch + With Prompt modes in SpawnModal
- **Enhanced demo**: showcases all features — roles, knowledge, beams, traces, budget, heartbeat, orchestrator, MCP stations, spawn animation

### Improved
- **Operations tabs consolidated**: 9 → 7 tabs (Overview, Activity, Files, Skills, Plan, Roles, Knowledge)
- **Plan tab**: Kanban + Dependencies toggle (was separate tabs)
- **39 total MCP tools** (was 19 in v1.1.0)
- **Port retry on conflict**: tries ports 28765–28770, auto-updates hooks on fallback
- **Traces uses sidebar agent selection** instead of redundant dropdown
- **Knowledge auto-seed**: scans all workspace folders + subdirectories for CLAUDE.md, .cursorrules, AGENTS.md, .github/copilot-instructions.md

## [1.1.0] — 2026-04-03

### Added
- **Agent roles system**: 6 built-in roles (researcher, planner, implementer, reviewer, tester, debugger) with customizable skill mappings and instructions. Agents receive role context automatically when claiming tasks. Users can define custom roles via `eventHorizon.roles.custom` setting
- **Agent profiling & recommendations**: historical task performance tracking per agent type per role — success rate, duration, token cost, error count. New `eh_recommend_agent` MCP tool ranks agent types by suitability for a given role based on real data
- **4 new MCP tools**: `eh_list_roles`, `eh_assign_role`, `eh_get_agent_profile`, `eh_recommend_agent` — total: 19 MCP tools
- **4 new bundled skills**: `eh:research` (codebase exploration), `eh:review` (code review), `eh:test` (test writing), `eh:debug` (bug diagnosis) — each tied to a role with structured output formats
- **Roles & Profiles panel**: new "Roles" tab in Operations View showing role definitions, agent assignments, performance profiles with success rate bars, and per-role breakdowns
- **Role tags in plan markdown**: tasks support `[role: researcher]` suffix syntax — parsed and displayed on kanban cards and orbital debris
- **Role badge in CommandCenter**: AgentIdentity panel shows the current role when an agent has a role-tagged task claimed
- **Role-colored debris glow**: orbital task debris shows a subtle glow ring in the assigned role's color, overlaying the existing status color
- **Role assignment persistence**: role assignments and agent profiles survive extension restarts via VS Code globalState
- **Role instructions on claim**: when an agent claims a task with a role, Event Horizon automatically sends role instructions and recommended skills via the messaging system
- **Role creation & editing UI**: create custom roles directly from the Roles panel ("+") with tag-based skill selector showing installed skills with autocomplete. Edit any role (including built-in) via pencil icon — edited role highlighted with orange border
- **Role-aware plan skill**: `eh:create-plan` now assigns `[role: X]` to every task in generated plans, matching tasks to the appropriate role
- **Font size accessibility setting**: `eventHorizon.fontSize` with 3 levels — Small (87%), Default, Large (115%) — applied via CSS zoom. Accessible from Settings panel and VS Code settings
- **Marketplace keywords**: added `multi-agent`, `agent-orchestration`, `orchestration`, `software-architecture`, `software-planning`, `ai-coding` for discoverability

### Improved
- **Scope label renamed**: skill scope badge "Personal" → "Global" — clearer that these skills are installed on the host machine and accessible by all agents across all projects
- **Custom tooltips on skill badges**: GLOBAL/Project/Plugin/Legacy scope badges and user-invocable/fork-context icons now show descriptive hover tooltips matching the app's tooltip style
- **Roles panel layout**: create/edit form stays fixed at top, roles grid scrolls below. Skill field uses tag-based autocomplete from installed skills instead of free text
- **Font standardization**: RolesPanel font sizes aligned with SkillsPanel hierarchy — role names 13px, descriptions 11px, form inputs 11px, using design token system

### Fixed
- **Default view override**: stale `viewMode` from globalState was overriding the VS Code `eventHorizon.defaultView` setting on every webview open. Now `readVscodeConfig()` is the single source of truth

### Security
- **Dependabot alerts resolved**: added pnpm overrides to upgrade transitive dependencies — `lodash` 4.17.23 → 4.18.1 (code injection & prototype pollution), `brace-expansion` 5.0.4 → 5.0.5 (process hang via zero-step sequences), `@xmldom/xmldom` 0.8.11 → 0.8.12 (XML injection via CDATA serialization)

## [1.0.2] — 2026-04-01

### Improved
- **OpenCode plugin cwd resolution**: plugin now tries `worktree`, `directory`, `project.path`, `project.directory`, `project.worktree`, and `process.cwd()` as fallback. Handles URL objects (file:// protocol) in addition to plain strings. OpenCode agents should now always show their workspace folder
- **OpenCode plugin sends file paths**: tool events now include `filePath` for file-touching tools, enabling file activity tracking and collision lightning in the Universe view
- **OpenCode config.json hook auth**: `~/.opencode/config.json` hook URLs are now updated with the current auth token on every activation, fixing silent 401 rejections for hooks-based setups

### Fixed
- **Sticky Kanban column headers**: column headers split into a fixed row above the scrollable task area — headers stay visible when scrolling through long task lists
- **Demo wiped real plans**: demo simulation now merges its plan with existing plans instead of replacing them. On stop, only the demo plan is removed. Demo plan prefixed with `[Demo]` for clarity
- **Demo ghost planets**: demo now cleans `agentMap` and `metricsMap` on stop (was leaving phantom planets)
- **View mode not persisted**: `eventHorizon.defaultView` setting correctly loads from VS Code settings on init instead of being overridden by stale globalState

## [1.0.1] — 2026-03-30

### Added
- **Multi-plan support**: load multiple plans simultaneously, keyed by slugified filename (e.g. `AUTH_PLAN.md` → `auth-plan`). Plans have lifecycle statuses: active, completed (auto when all tasks done), and archived
- **Plans sidebar tab**: Operations View sidebar now has Agents/Plans tabs. Plans tab shows plans grouped by status (Active/Completed/Archived) with collapsible sections, mini progress bars, and task counts. Click a plan to view its Kanban board
- **Plan management MCP tools**: `eh_list_plans` (view all plans with progress), `eh_archive_plan` (shelve a plan), `eh_delete_plan` (permanent removal). Total: 15 MCP tools
- **Plan ID on existing tools**: `eh_get_plan`, `eh_claim_task`, and `eh_update_task` now accept optional `plan_id` parameter. Defaults to the most recently loaded plan for backward compatibility
- **Copilot MCP registration**: Event Horizon MCP server auto-registered in `.vscode/mcp.json` when connecting Copilot hooks, giving Copilot agent mode access to all coordination tools
- **Copilot transcript parsing**: token usage (input/output) extracted from Copilot transcript JSON on session end for metrics display
- **Demo plan simulation**: demo mode now loads a sample plan ("REST API with Auth") with 8 tasks across 3 phases. Tasks progress live through the Kanban board — pending → claimed → in_progress → done. Dependencies unblock automatically.

### Improved
- **README rewrite**: both marketplace and GitHub READMEs restructured with value-first messaging — leads with the multi-agent coordination pitch, 3-step workflow, and feature tables instead of technical documentation
- **Sticky Kanban column headers**: column names stay visible when scrolling through long task lists
- **Kanban column toggle**: "All Columns" / "Active Only" button persisted in VS Code settings (`eventHorizon.planShowAllColumns`)
- **Plan checkbox sync**: completed tasks write `- [x]` back to the source markdown file automatically
- **View mode in settings**: `eventHorizon.defaultView` (universe/operations) now in VS Code Preferences
- **Skills panel full-size layout**: Operations View uses readable font sizes (13px names, 11px descriptions) with no height cap. Command Center retains compact sizing
- **Auto-update hooks on activation**: all installed hooks, plugins, and MCP configs refreshed on every activation — no manual reinstall needed on extension upgrade
- **Onboarding awareness**: "Connect Your First Agent" card skipped when hooks are already installed
- **Planet cleanup**: removed aggressive stale-agent timer — planets persist until explicit terminate event. Idle does not mean gone
- **Plan persistence migration**: old single-plan `planBoard` globalState auto-migrated to new `planBoards` array format

### Fixed
- **CodeQL alerts**: replaced regex backslash normalization with `split('\\').join('/')` and HTML comment regex with iterative `indexOf` loop
- **Demo ghost planets**: demo simulation now cleans `agentMap` and `metricsMap` on stop — previously left phantom planets
- **View mode not persisted**: `eventHorizon.defaultView` setting was overridden by stale globalState on init

## [1.0.0] — 2026-03-29

### Added
- **MCP Server**: JSON-RPC 2.0 endpoint at `/mcp` on the existing event server. 12 tools for agent-to-agent coordination — no external SDK required
- **File lock MCP tools**: `eh_check_lock`, `eh_acquire_lock`, `eh_release_lock`, `eh_wait_for_unlock` — agents can proactively check and acquire file locks instead of only learning about conflicts when blocked by hooks
- **Agent discovery tool**: `eh_list_agents` returns all connected agents with name, type, state, working directory, and active file locks
- **File activity tool**: `eh_file_activity` shows recent file reads/writes across all agents with optional file path filtering
- **Lock Manager extraction**: dedicated `LockManager` class with TTL-based expiration, FIFO wait queues, and path normalization. Extracted from the event server for testability and reuse
- **Transcript-based smart lock release**: locks are automatically released when an agent goes idle (`end_turn`) or writes to a different file. No manual release needed for typical workflows
- **Auto-register MCP server**: when connecting agent hooks, the MCP server entry is written to `~/.claude.json` (Claude Code) and `~/.config/opencode/opencode.json` (OpenCode) so agents discover coordination tools automatically
- **Plan Board — multi-agent task coordination**: agents can share, claim, and coordinate work through a plan loaded from any markdown checklist. In-memory board with atomic task claiming, dependency resolution, and automatic unblocking when dependencies complete
- **Plan markdown parser**: parses standard `- [ ]` / `- [x]` checklists with numbered task IDs (e.g. `1.1`, `3.2a`), `- depends: id1, id2` annotations, and `# Heading` plan titles. Supports any markdown file format
- **Plan MCP tools**: `eh_load_plan` (parse and register a plan), `eh_get_plan` (view all tasks with status/assignee), `eh_claim_task` (atomic, dependency-aware claiming), `eh_update_task` (mark progress/done/failed with notes)
- **Agent messaging**: `eh_send_message` sends targeted or broadcast (`*`) messages between agents. `eh_get_messages` retrieves unread messages with mark-as-read semantics. Per-recipient broadcast tracking
- **Plan Kanban board**: new "Plan" tab in Operations View showing tasks grouped by status (Blocked → Pending → Claimed → In Progress → Done → Failed) with progress bar, assignee badges, dependency annotations, agent notes, and toggleable empty columns
- **Plan orbital debris**: plan tasks rendered as orbital fragments around planets in the Universe view. Shape encodes status (diamonds for active, circles for done, X-crosses for failed). Color and animation match status (gold pulse for in-progress, red flash for failed, slow fade for done)
- **Plan persistence**: plan board persisted to VS Code `globalState` — survives window reloads. Restored on activation and hydrated to the webview on panel open. Completed tasks sync back to the source markdown file (checkboxes updated)
- **Plan auto-discovery**: newly spawned agents receive an automatic message notifying them about the active plan with task counts and how to get started
- **Bundled coordination skills**: three skills ship with the extension, installed to `~/.claude/skills/` on activation so all agents (Claude Code, OpenCode, Copilot) discover them automatically:
  - `/eh:create-plan` — generates a parallelism-optimized plan with scope check, file map, no-placeholders rule, self-review pass, and verify steps per task. Registers with Event Horizon via `eh_load_plan`
  - `/eh:work-on-plan [plan] [phase]` — claims tasks, marks progress, communicates breaking changes to other agents
  - `/eh:plan-status` — shows plan progress, active agents, blocked/available tasks
- **VS Code settings for view preferences**: `eventHorizon.defaultView` (universe/operations) and `eventHorizon.planShowAllColumns` now appear in Preferences > Settings and persist in `settings.json`
- **Shared formatters**: `formatTokens`, `formatCost`, `formatDuration`, `topTool`, `timeAgo` extracted from panels into `packages/ui/src/utils/formatters.ts`
- **Design tokens**: centralized colors, fonts, sizes in `packages/ui/src/styles/tokens.ts` with `agentColor()` and `stateColor()` helpers
- **Panel style objects**: reusable overlay, modal, grid, button, and table styles in `packages/ui/src/styles/panels.ts`
- **138 new tests**: MCP server (23), lock manager (17), plan board (46), message queue (23), physics (18), input handler (8), skill scanner (3). Total: 389 → 527+

### Improved
- **Webview decomposition**: 1,813-line `index.tsx` split into focused modules — `useWebviewMessages`, `useAchievementTriggers`, `useDemoSimulation`, `useSettingsPersistence` hooks + `ConnectModal`, `InfoOverlay`, `OnboardingCard` components. Index reduced to ~465 lines
- **Store split**: monolithic Zustand store split into domain stores (universe, settings, achievement, activity) with backward-compatible re-export
- **Universe ECS refactor**: 2,323-line renderer split into 8 extracted systems (AstronautSystem, ShipSystem, UFOSystem, ShootingStarSystem, MoonSystem, LightningSystem, PlanetAnimationSystem, InputHandler) + physics module. Universe reduced by 32% (734 lines extracted). All animation systems are pure functions operating on PixiJS containers
- **Entity base system**: `EntitySystem<T>` generic class for managing entity lifecycle (add/remove/update/destroyAll)
- **Auto-update hooks on activation**: all installed hooks, plugins, and MCP configs are refreshed on every extension activation — no manual uninstall/reinstall needed when the extension upgrades or the auth token rotates
- **Skills panel full-size layout**: Operations View skills tab now uses readable font sizes (13px names, 11px descriptions) and no height cap. Command Center retains compact sizing
- **Onboarding card awareness**: the "Connect Your First Agent" card no longer appears when agent hooks are already installed — it checks installed hook status at render time, not just live agent count

## [0.1.0] — 2026-03-21

### Added
- **Operations View**: full-screen dashboard alternative to the Universe. Toggle via the `$(layout)` button in the editor title bar, the `&#x2261;` button in the Command Center header, or `Ctrl+Shift+E O`. Same editor tab — the Universe is hidden (not destroyed) and the PixiJS ticker pauses to save CPU
- **Agent Sidebar**: left navigation panel (200px) in Operations view showing "All Agents" (singularity stats) + per-agent rows grouped by workspace with planet icons and state color dots. Click to select/filter
- **Overview tab**: full-width 4×3 metrics grid with 16px values, agent header (planet icon + name + type + state + cwd), horizontal tool breakdown bar chart. "All Agents" mode shows singularity stats + agent summary table with per-agent Load, Tools, Errors, Tokens, Cost columns
- **Files tab (expanded)**: sortable columns (File, Ops, Reads, Writes, Errors, Agents, Last Active) with click-to-sort arrows. Full Paths toggle, heat color legend, click-to-expand rows showing per-agent breakdown with colored dots and portal tooltips
- **Logs tab (expanded)**: full-height searchable event log with event type filter chips, auto-scroll toggle, click-to-copy entries, filtered by selected agent in sidebar
- **Timeline tab**: horizontal swimlane visualization — one row per agent, colored blocks for state changes (green), tool calls (amber), file ops (blue), and errors (red). Auto-scrolls to "now" line, hover tooltips with event details. Rolling buffer of 500 entries
- **Timeline event recording**: agent.spawn, agent.terminate, agent.error, tool.call, file.read, file.write events all feed the timeline buffer. Demo simulation also records timeline entries
- **View toggle command**: `eventHorizon.toggleView` registered as VS Code command with `$(layout)` icon in editor title bar and `Ctrl+Shift+E O` keybinding
- **Agent grouping utility**: `groupAgentsByWorkspace()` groups agents by working directory folder name, sorts alphabetically, puts "Solo" agents last. Reused by sidebar and available for future features
- **File locking — distributed lock manager for AI agents**: when enabled via `eventHorizon.fileLockingEnabled` setting (or the toggle in Settings modal / Operations status bar), agents must acquire a lock before accessing a file. If another agent holds the lock, **both reads and writes are hard-blocked** (exit code 2) — the tool does not execute and the agent sees a clear message: "BLOCKED: file is locked by Agent X. Work on other files first, retry in 30 seconds." Locks auto-expire after 30 seconds (TTL) and refresh on each write, so they persist across read-write cycles. Locks are released on agent termination. Lock check scripts are written to `~/.event-horizon/eh-lock-check.sh` (no inline bash quoting issues). New `/lock` API route on the event server (check/acquire/query/release). **Currently supported: Claude Code** (PreToolUse exit code 2 hard-blocks). OpenCode plugin has lock checking but blocking behavior is untested. Copilot hooks not yet implemented. Disabled by default — requires reinstalling hooks after enabling
- **15 new tests**: viewMode toggle (3), timeline buffer + cap (3), groupAgentsByWorkspace (6), folderName (3). Total: 254 → 269

### Improved

### Fixed

## [0.0.9] — 2026-03-21

### Added
- **Lightning arc filename label**: file collision lightning now shows the contested filename at the midpoint of the arc (9px cyan monospace text), so you can immediately see which file two agents are fighting over
- **Onboarding card (empty state)**: when no agents are running, the universe now shows a prominent welcome card with "Connect Your First Agent" and "Try Demo Mode" buttons instead of a dim hint. Includes a brief description and supported agents callout. The card disappears as soon as the first agent spawns, demo starts, or the user clicks Skip
- **Branded screenshots**: the Screenshot button now adds a footer bar to exported PNGs with the Event Horizon name, live session stats (agent count, tokens, cost, events), and a timestamp. Makes shared screenshots recognizable and informative
- **Guided tour**: 4-step walkthrough for first-time users — highlights Agent Identity, Metrics & Logs, Command Grid, and the Universe in sequence with a dimmed backdrop and green highlight ring. Auto-starts on first planet click, persisted so it never shows again. Restart anytime via the "?" button in the Command Center header
- **File Activity Heatmap**: new "Files" tab in the Command Center tracks every file read/write per agent. Shows a sorted list of most-active files with heat intensity bars, colored agent dots (matching planet colors), and operation counts. Files touched by multiple agents are highlighted amber ("contested"), files with errors show red. Sort by activity (Hot), multi-agent contention (Shared), or recency (New). Filter to show only the selected agent's files. Works with real agents and demo simulation. This is the foundation for future multi-agent coordination features — file locking, intent broadcasting, and conflict prevention
- **Native VS Code settings**: all settings now appear in `Preferences > Settings` under "Event Horizon" — port, animation speed, achievements toggle, and per-agent colors/sizes. Changes sync bidirectionally between the Settings UI, `settings.json`, and the in-app modal. The in-app Settings modal remains as a visual bonus

### Improved
- **Demo mode clarity**: demo agents are now labeled `[Demo] Claude`, `[Demo] OpenCode`, etc. — visible on planet labels and in the Command Center identity panel. An amber "DEMO 0:00" timer in the header bar shows elapsed time, and a "Clear" button lets you stop the demo instantly without hunting for the grid button
- **Extension description**: marketplace search description now emphasizes utility ("Real-time visual monitoring for Claude Code, OpenCode & Copilot") instead of aesthetics
- **Keywords**: replaced `cosmic` and `cursor` with `claude-code`, `opencode`, and `monitoring` for better marketplace discoverability

### Fixed
- **False collision lightning on startup**: CLAUDE.md, .clauderc, .cursorrules, .copilot-instructions.md, and files under `.claude/` / `.opencode/` directories are now excluded from file collision detection — these config files are read by every agent on init and were causing spurious lightning arcs between co-located Claude Code planets
- **Stars vibration in small windows**: resizing the panel no longer causes the starfield to visibly flicker. The resize observer is debounced (100ms) and stars are only recreated when the canvas size changes by more than 20px — small adjustments just reposition the existing layer
- **Tooltip/toast positioning when minimized**: command tooltips and achievement toasts now move down proportionally when the Command Center is minimized, maintaining the same relative gap instead of floating far above the collapsed header
- **Demo simulation type error**: demo agents assigned `'tool_use'` to the runtime state, which only accepts `'idle' | 'thinking' | 'error' | 'waiting'`. Tool-use phase now correctly maps to `'thinking'`

## [0.0.8] — 2026-03-16

### Added
- **Per-agent token & cost tracking**: displays cumulative token usage (input + output + cache) and estimated USD cost per agent in the Command Center Info tab. Totals shown in the singularity view. Cost estimated using Claude's per-token rates
- **Transcript watcher (Claude Code)**: tails the Claude Code JSONL transcript file in real time for richer, more accurate events than hooks alone. Provides precise waiting ring timing from `AskUserQuestion` tool use, per-turn token accumulation, and full tool metadata. Hooks remain as fallback if the transcript file is inaccessible
- **Astronaut mass variation**: astronauts now spawn with random mass (0.5–2.0). Light astronauts drift faster, curve dramatically near planets, and get flung around by gravity. Heavy astronauts move slowly, resist gravitational pull, and maintain straighter paths. Heavier astronauts appear slightly larger
- **OpenCode subagent tracking**: subagents spawned via the Task tool now appear as moons orbiting the parent OpenCode planet. Detection uses `session.created` events with `parentID` field from OpenCode's plugin hooks — no SSE connection required
- **OpenCode token & cost tracking**: OpenCode agents now display cumulative token usage and estimated cost in the Command Center Info tab, matching Claude Code's functionality. Token data is extracted from `message.updated` events and accumulated per session
- **OpenCode session discovery**: OpenCode plugin now sends heartbeat announcements every 30 seconds continuously. Event Horizon will detect running OpenCode agents within 30 seconds of starting, even if OpenCode was started hours earlier. Requires reinstalling hooks and restarting OpenCode
- **Editor-area universe panel**: the full universe now opens as an editor tab in the main working area instead of the narrow sidebar. Click the rocket icon in the editor title bar or run `Event Horizon: Open Universe` from the command palette. Keybinding: `Ctrl+Shift+E H`
- **Status bar agent counter**: a persistent rocket indicator in the bottom status bar showing the active agent count. Clicking it opens the universe. When an agent is waiting for user input, the bar blinks amber with a bell icon showing which agent needs attention

### Improved
- **Planet gravity**: planets now have a localized gravity field (3× radius). Astronauts passing nearby curve their trajectory; only those very close get captured into orbit. Exponential falloff (t⁶) keeps the edge gentle and the core strong. Larger planets pull stronger (proportional to rendered radius, including settings size override). Jetpack can escape the pull
- **Demo mode realism**: agents now spawn one by one over 3–5 seconds in random order. Each agent runs an independent state machine (idle → thinking → tool_use → completing) with randomized timing, so no two planets change state in lockstep. Agents cycle through realistic multi-tool work bursts, occasionally error, spawn/despawn subagent moons, activate skills (code-review, run-tests, etc.), and trigger file collision lightning between workspace-sharing agents

### Fixed
- **Ghost skill indicator**: the active skill dot no longer appears for built-in CLI commands (e.g. `/commit`) that are not actual installed skills
- **Planet click-to-select broken after drag feature**: clicking a planet no longer triggers the Command Center — drag handler was intercepting all clicks. Fixed by tracking whether the pointer actually moved before suppressing the click event
- **Cooperation ship spam with many agents**: when 5+ agents share a workspace, overlapping ship arcs would obscure the planets. Capped visible ships to 2 per directed pair, removed burst convoys, scaled spawn intervals by pair count so large groups don't flood the universe, and increased ship travel speed for faster visual turnover
- **Move Skill created broken paths**: the Move Skill feature allowed moving skills into category subfolders (e.g. `skills/documentation/my-skill/`), which breaks agent discovery — Claude Code, OpenCode, and Copilot only scan one level deep. Replaced the category combobox with a "Move to Root" button that only appears for skills already in subfolders, with a warning explaining the issue. Skills in subfolders now show an amber warning in the skill card. Added `metadata.category` and `metadata.tags` parsing from SKILL.md frontmatter as the correct way to categorize skills without affecting file layout
- **Marketplace search timeout**: API searches now have an 8-second timeout. Shows "Search timed out." or "Search failed." with a Retry button instead of spinning forever

## [0.0.7] — 2026-03-15

### Added
- **Sidebar badge**: VS Code activity bar icon now shows a numeric badge with the count of active agents. Updates in real time as agents connect and disconnect
- **Welcome walkthrough**: VS Code native Getting Started guide with 5 steps — open the universe, connect an agent, explore the visualization, use the Command Center, and manage skills
- **Settings modal**: gear button (&#x2699;) in the CommandCenter header opens a full settings modal with live planet previews. Customize agent colors and planet size multipliers per agent type with color pickers and size sliders (0.4–2.0×). Each agent row shows a mini SVG planet that updates in real time as you adjust settings. Colored aura ring around planets makes color changes immediately visible in the universe. Additional settings: animation speed (0.25–3×), achievements on/off toggle, event server port configuration. Includes "Reset to Defaults" button. All settings persist across VS Code restarts via `globalState`. 10 new tests (5 store, 5 renderer)
- **Auto-detect running agents** (best-effort): on activation, Event Horizon nudges agent config files so already-running sessions announce themselves. Planets appear immediately for detected sessions; any remaining sessions appear as soon as you interact with them
- **Drag to rearrange planets**: click and drag any planet to reposition it independently. Planets can't overlap each other (enforces minimum distance) or be placed on the singularity. Drag the asteroid belt to move the entire workspace group together. Asteroid belts redraw in real time to match new positions. New planets joining a moved group spawn near the group's current location. Moons, ships, and lightning arcs follow. Reset Layout button reverts everything to auto-layout. Custom positions persist for the session

### Improved
- **Skill search debounce**: search input in the Skills tab now debounces by 150ms to prevent jank with large skill collections
- **Skill agent filters**: agent type buttons are now multi-select toggles (all ON by default). Toggle off to hide skills for that agent. Renamed "OC" to "OpenCode"
- **Medal tooltip**: hovering a medal now shows a portal-based tooltip (same style and position as the command grid tooltip) with name, tier, progress count, and description
- **Header button tooltips**: Settings (gear) and Minimize/Expand buttons in the Command Center header now show tooltips on hover, matching the command grid tooltip style
- **Wider tooltips**: all portal tooltips (commands, medals, header buttons) widened from 172px to 190px to align with the right panel crest

### Security
- **flatted DoS vulnerability**: upgraded transitive dependency `flatted` from 3.3.4 to 3.4.1 via pnpm override to fix unbounded recursion DoS in `parse()` ([dependabot #9](https://github.com/nicolo-ribaudo/flatted/issues/88))

### Fixed
- **Plugin Collector achievement**: fixed double-counting on webview reload — now uses absolute count recalibration (`recalibrateTieredAchievement`) that corrects inflated persisted tiers downward
- **Medal layout overflow**: medals now display without a scrollbar for 3 rows; scrollbar only appears if more rows are needed. Command Center panels increased by 1px (133→134) with tooltip/toast positions adjusted accordingly

## [0.0.6] — 2026-03-14

### Added
- **Skills integration**: full lifecycle management for [Agent Skills](https://agentskills.io) — discover, browse, create, duplicate, move, and organize skills directly from Event Horizon
- **Skill Discovery**: scans `~/.claude/skills/`, `.claude/skills/`, `~/.claude/commands/`, `~/.config/opencode/skills/`, `~/.copilot/skills/`, and plugin directories. Live file watcher detects changes instantly. Supports both flat (`skills/<name>/`) and categorized (`skills/<category>/<name>/`) layouts
- **Skills tab** in Command Center: searchable, filterable skill list with scope badges (Personal/Project/Plugin/Legacy), agent type badges (Claude/OC/Copilot), category badges, and a "Universal" gold badge for cross-agent skills. Arrow key navigation, expand to see details, Open in Editor / Move / Duplicate actions
- **Skill orbit ring**: each planet shows a faint dotted ring with one dot per installed skill. When a skill is actively executing, the corresponding dot pulses bright cyan with a floating `/skill-name` label
- **Skill fork probe**: when a fork-context skill spawns a subagent, a cyan diamond "probe" ship launches from the planet with a matching cyan trail
- **Create Skill wizard**: 3-step guided flow (template → configure → preview) with proper SKILL.md frontmatter generation. Templates: Blank, Code Review, Test Runner, Documentation. Category folder combobox with existing categories dropdown + free text for new ones
- **Duplicate skill**: copy any skill with a new name — the SKILL.md content is cloned with the `name:` field updated
- **Move skill**: reorganize skills into category folders via inline combobox on skill cards. Empty source folders are auto-cleaned
- **Skills Marketplace browser**: hybrid approach with 4 pre-populated sources (SkillHub, SkillsMP, Anthropic Official, MCP Market). API marketplaces (SkillHub) support inline search; others open in browser. Add/remove custom marketplace URLs. Marketplace button in command grid
- **Skill activity in Logs tab**: skill invocations highlighted in cyan with `/skill-name` labels
- **"Skill Master" achievement**: tiered [1, 5, 10, 25, 50] — tracks unique skills invoked across all agents
- **"Plugin Collector" achievement**: tiered [1, 5, 10, 25, 50, 100] — tracks unique skills discovered on disk
- **30 new tests**: SKILL.md generation (14), scope deduplication (8), legacy command parsing (7), path construction (4). Total test count: 143 → 173

### Changed
- **Claude Code hooks switched to silent `command` wrapper**: hooks now use `type: "command"` with `curl ... || true` so they exit 0 even when Event Horizon is not running — eliminates `Stop hook error: ECONNREFUSED` and similar messages. The `--connect-timeout 2` flag prevents hanging. Stale hooks (including previous `http` type) are auto-detected and replaced on extension activation
- Event server returns empty 200 body on `/claude` route to avoid Claude Code misinterpreting response JSON as hook output

### Fixed
- **Workspace group overlap**: when demo simulation agents shared a workspace name with real agents, the two groups could visually stack on top of each other. Added a group-level repulsion pass in `computePlanetPositions` that detects overlapping cluster centroids and pushes entire groups apart before individual planet repulsion runs

## [0.0.5] — 2026-03-12

### Added
- **Full OpenCode event integration**: all 17 OpenCode plugin events now mapped — added `permission.asked` → waiting ring, `permission.replied`, `session.compacted`, `session.updated`, `command.executed`, `lsp.client.diagnostics`, `todo.updated`, `server.connected`, and more. OpenCode agents now show the amber waiting ring on permission dialogs
- **Visual Effect column** in README hook matrix — every lifecycle event now documents its corresponding animation (e.g. "Planet appears + pulse wave", "Amber pulsing ring", "Blue tool-use glow")
- **Workspace grouping**: agents working in the same folder/workspace are now clustered together visually. An irregular asteroid belt ring (scattered rocks with glowing highlights) surrounds each group, making workspace relationships immediately visible
- **File collision lightning**: when 2+ agents edit the same file simultaneously, a continuous lightning stream arcs between their planets. Multiple jagged bolts (cyan, white, pale blue) with glow and endpoint sparks persist as long as both agents are actively touching the same file (10-second sliding window). File paths are extracted securely from connector payloads — only the path string, never file content
- **Medals gallery**: medals tab now shows all 26 achievements — unearned ones appear as dark silhouettes with a subtle green border. Hovering an unearned medal reveals its name and how to earn it (secret medals show "Figure this one out yourself…"). Tab counter shows earned/total (e.g. `3/26`)
- **Renderer test coverage**: 45 unit tests for collision math, bezier curves, ship arc avoidance, planet placement/overlap resolution, workspace grouping, belt contour generation. Pure math extracted to `packages/renderer/src/math.ts` for testability. Total test count: 112 → 164
- **Export Stats button**: new command grid button (Row 2) downloads session metrics as a timestamped JSON file — includes agent list, per-agent metrics (load, tools, uptime, tool breakdown), singularity stats, and achievement progress
- **Screenshot button**: new command grid button (Row 2) captures the full view (WebGL universe + HTML Command Center) as a PNG image download using `html2canvas` with WebGL frame injection

### Changed
- **Webview bundle size reduced 78%**: selective PixiJS 8 imports via custom esbuild plugin (`pixi-lite`). Only loads app, rendering, graphics, text, events, and DOM modules — skips accessibility, spritesheet, filters, compressed-textures, mesh, and advanced-blend-modes. Dev: 4.1MB → 2.8MB; Prod: 4.1MB → 922KB
- Webview build migrated from esbuild CLI to `esbuild.mjs` config file to support the pixi-lite plugin and React production mode (`process.env.NODE_ENV = "production"`)
- **Demo mode overhauled**: 8 simulated agents — 1 cluster of 2, 1 cluster of 3, and 3 solo planets. Ships now only travel between planets in the same workspace. Demo collision lightning fires between workspace-sharing agents with 4–8s persistence

### Fixed
- **Achievement toast stacking**: multiple simultaneous unlocks no longer pile up infinitely. Toasts are now capped at 3 visible at a time with a 350ms stagger between entrances; overflow toasts queue automatically and a "+N more" indicator appears above the stack
- **CodeQL ReDoS**: replaced polynomial regex `/\/+$/` with iterative `while(endsWith('/'))` loop in 3 files (Universe.tsx, Tooltip.tsx, AgentIdentity.tsx)
- **Missing waiting state color**: added `waiting: '#d4944a'` to AgentIdentity state color map so waiting agents show amber instead of defaulting to white
- **Memory leak**: subagent-to-parent mapping now cleaned up on `agent.terminate`
- **Ship arc curvature**: ships flying between adjacent planets no longer have flat arcs — curve offset now scales with distance (min 30px, up to 120px at 20% of distance) for visually consistent arcs at any range
- **PixiJS memory leaks**: active ships (container + trail + route Graphics), moons, and astronauts are now explicitly destroyed on unmount instead of relying solely on `app.destroy()`. Prevents texture accumulation during long sessions with frequent panel reloads
- **Debug logging removed**: stripped verbose hook field logging from eventServer and state transition logging from webview
- **Duplicated `folderName` utility**: extracted shared helper to `packages/ui/src/utils.ts`
- **Planet-singularity overlap**: planets and asteroid belts no longer overlap the central black hole. Minimum planet distance increased to 180px, orbital bands pushed outward, and singularity avoidance enforced during repulsion passes
- **Solo planet belt overlap**: solo planets (not part of a workspace group) no longer spawn inside another group's asteroid belt. A post-placement pass computes each belt's radial extent and pushes solo planets outward until they fully clear the belt contour
- **Tooltip/toast positioning**: command tooltip and achievement toasts moved up 5px to avoid overlapping the Command Center top edge

## [0.0.4] — 2026-03-12

### Added
- **GitHub Copilot integration**: hook-based connector with one-click setup via Connect wizard. Maps all supported Copilot hook events (`SessionStart`, `Stop`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `PreCompact`). Subagent events are remapped to the parent agent so subagents appear as moons, not separate planets. Uses `curl.exe` with PowerShell-safe quoting for Windows compatibility
- **Waiting ring**: amber pulsing ring appears around a planet when the agent is waiting for user input (permission dialogs, AskUserQuestion prompts). The ring breathes in and out and clears automatically when the agent resumes work after user input. Triggered by `PermissionRequest` and `Notification(elicitation_dialog)` hooks
- **All 18 Claude Code hooks registered**: `InstructionsLoaded`, `ConfigChange`, `PreCompact`, `WorktreeCreate`, and `WorktreeRemove` now forwarded to the event server alongside the original 13 hooks
- **Workspace folder display**: the agent's working directory folder name is shown in three places — as a second line under the planet label, in the hover tooltip, and in the Command Center's Agent Identity panel
- **M-shaped Command Center**: the top border of the Command Center now follows a StarCraft-style stepped profile — side panels (Agent Identity and Commands) sit taller than the center metrics panel, with angled transitions creating a cockpit silhouette
- **Hook & Event Support Matrix** in README documenting all lifecycle events per agent and their `AgentEvent` mappings

### Fixed
- Shooting stars no longer burst-fire after the panel has been hidden — tick delta is capped and stale stars are flushed on resume
- `Notification(permission_prompt)` no longer triggers a false waiting ring on the parent planet when a subagent requests permission (GitHub [#23983](https://github.com/anthropics/claude-code/issues/23983), [#33473](https://github.com/anthropics/claude-code/issues/33473))
- Subagent `agent.waiting` events are dropped in the extension host so subagent permission requests don't affect the parent planet's ring

### Changed
- Agent Identity panel font sizes increased for readability (name: 9→11px, state: 8→9px, type: 7→8px)
- Command Center layout padding adjusted — top spacing now matches bottom spacing

### Known Limitations
- **Claude Code**: no hook fires when the user grants or denies a permission — only `PostToolUse` fires when the tool finishes executing. The waiting ring stays visible during tool execution, not just the approval prompt ([#33473](https://github.com/anthropics/claude-code/issues/33473))
- **OpenCode**: no `SubagentStart`/`SubagentStop` events — subagent moons cannot be rendered ([#16627](https://github.com/anomalyco/opencode/issues/16627))
- **GitHub Copilot**: `SessionEnd` never fires — Copilot planets persist until extension reload. `Stop` fires per-turn, not per-session

## [0.0.3] — 2026-03-09

### Added
- **Grazing Shot** achievement (tiered): astronaut flies dangerously close to the black hole without entering the gravity well
- **Conqueror** achievements: one medal per agent type when an astronaut lands on that planet (Claude Code, OpenCode, Copilot, Unknown)
- **Star Catcher** achievement (tiered): click on a shooting star as it streaks across the sky
- GitHub community health files: issue templates (bug report, feature request), PR template, Dependabot config, FUNDING.yml, `.gitattributes` for LF normalization

### Fixed
- Shooting star burst on resume: all scheduled shooting stars fired simultaneously after the panel was hidden for a while. Now caps tick delta and flushes stale stars on resume
- Removed sourcemap reference from production webview build to eliminate CSP console warning
- Workspace folder cooperation check now uses path boundary (`/project` no longer matches `/project-other`)
- Cooperation ship emitter no longer crashes if webview is disposed between async callbacks
- OpenCode connector no longer mutates the caller's input payload object
- Achievements now persist correctly when the panel is moved (e.g., sidebar to bottom panel). Hydration messages are deferred until the webview signals readiness

## [0.0.2] — 2026-03-09

### Fixed
- **Extension failed to activate** from marketplace install: workspace packages (`@event-horizon/core`, `connectors`) were not bundled into the VSIX. Extension host is now bundled with esbuild so all dependencies are inlined
- README now appears on the marketplace listing page
- LICENSE included in VSIX package
- Source maps excluded from VSIX, reducing package size from 2.4MB to ~1MB
- Stale artifacts (`%localappdata%/`, `vitest.config.*`) excluded from VSIX

## [0.0.1] — 2026-03-09

### Added
- Live universe visualization: AI coding agents appear as planets with type-specific styles (gas giant, rocky, icy, volcanic)
- Central black hole with gravitational pull on astronauts
- Data transfers rendered as ships flying curved bezier arcs between planets
- Astronauts spawned on click, affected by black hole gravity
- Subagents shown as orbiting moons with stable animation
- Command Center panel with agent identity, live metrics, event logs, and medals tabs
- StarCraft-inspired control grid with hover tooltips
- Connect wizard: one-click Claude Code hook installation
- Connect wizard: one-click OpenCode plugin installation
- 20 achievements with tiered medals and toast notifications (persisted across sessions)
- Demo simulation mode
- Camera pan/zoom with Center button
- Agent state transitions (idle, thinking, tool_use, working, error)
- Stale-agent cleanup for agents that exit without sending termination events
- UFO fly-bys with cow abductions and singularity capture
- Shooting stars, colored background stars, astronaut jetpack
- Workspace-aware agent cooperation (auto-detect agents in same workspace)
- HTTP event server on localhost:28765 with auth token, rate limiting, payload validation
- CI/CD: 3-tier release pipeline (dev → pre-release → stable) with auto-publish to VS Code Marketplace
- SECURITY.md with vulnerability disclosure policy
- 100 unit tests across core, connectors, UI store, and event server
