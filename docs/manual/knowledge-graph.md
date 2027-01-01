# Shared Knowledge & Project Graph

Event Horizon has two related knowledge systems:

- **Shared knowledge** — a live context base that humans and agents both write to.
- **The project graph** — a queryable map of your codebase's structure, built on demand.

Both live in the [Operations Dashboard → Knowledge tab](operations-dashboard.md#knowledge).

---

## Shared knowledge

A shared knowledge base where humans and agents contribute context in real time. Agents write to it with [`eh_write_shared`](mcp-tools.md#shared-knowledge) and read it with `eh_read_shared`; you can type entries directly in the Knowledge tab.

### Scope

| Scope | Lifetime |
|-------|----------|
| **Workspace knowledge** | Persists across sessions. It belongs to one project, or to all projects |
| **Plan knowledge** | Lives with the plan — archived or deleted alongside it |

### Projects

Workspace knowledge is kept per project:

- An agent receives the entries of its own project and those for **All projects**. What it writes goes to its own project.
- With the `project` parameter (name or path), `eh_read_shared` reads another project. With `cwd`, an agent that Event Horizon does not know states its project folder.
- Two projects can use the same key. Each project holds up to 200 entries.

The Knowledge tab shows the project of this window first. Use the filter to see another project or everything, and the **Assign to...** menu to move an entry to another project or to all projects. Moving is refused when the target already has an entry with the same key. Entries imported from instruction files stay with their project.

Older entries whose project is not known are listed under **No project**. No agent receives them until you assign them.

### Source

Every entry is tagged with where it came from:

- **`user`** — typed into the UI by you
- **`agent`** — written by an agent via `eh_write_shared`
- **`auto`** — auto-discovered from an instruction file (see below)

Re-scans never overwrite `user`- or `agent`-authored entries.

### Auto-discovered knowledge

With [`eventHorizon.knowledge.autoDiscover`](configuration.md#eventhorizonknowledgeautodiscover) on (the default), Event Horizon scans the folders of all open windows for instruction files and surfaces them in the Knowledge tab:

- `CLAUDE.md`, `AGENTS.md`
- `.cursorrules`
- `copilot-instructions.md`, `.github/copilot-instructions.md`
- `.claude/rules/**/*.md`

Each file becomes its own entry, tagged `source: auto`, assigned a **tier** (root instructions → L1, rules files → L2). A file watcher keeps them in sync — create, edit, or delete an instruction file and the entry updates within about a second.

---

## The project graph

The project graph is a **queryable map of your codebase** — functions, classes, imports, calls, doc sections, and the rationale comments tying them together. Agents query it for high-signal context instead of re-reading the whole project on every task.

!!! info "Built only when you ask"
    The graph is **never** built in the background. Opening a folder does not create it. It is built only when you run [`/eh:optimize-context`](skills.md#ehoptimize-context) or an agent calls `eh_build_graph`. The scan runs **locally** — no model calls, no telemetry.

### What's in it

| Extracted from | What lands in the graph |
|----------------|-------------------------|
| **Code** (TS, JS, TSX, PHP, Python, C#) | Functions, classes, methods, interfaces, imports, calls, extends/implements, via tree-sitter. Imports lead to the file, and method calls to the method of the right class where the types tell it |
| **Markdown** | Headings, links to source files, backticked identifier references |
| **Code comments** | `// WHY:`, TODO, FIXME markers and JSDoc/TSDoc tags, attached to the function or class they describe |
| **Agent activity** | `task.complete` events become activity nodes linked to the files they touched |
| **Shared knowledge** | Knowledge entries become graph nodes with references to the code they mention |

Inferred edges carry a **provenance tag** — `EXTRACTED`, `INFERRED`, or `AMBIGUOUS` — and a confidence score, so you can tell hard facts from guesses.

### Where it lives

Each project has **its own graph** at `<project>/.eh/graph.db`. The graph tools use the project of the calling agent. Pass `cwd` when Event Horizon does not know your project; if no project can be told, the tool returns an error. In a window with several folders, the tab shows the graph of the first one. A running scan ends if the window that hosts the [session](windows-and-projects.md) closes; the previous graph stays, and you can start the scan again.

Add `.eh/` to your `.gitignore`. (Event Horizon's own repo already does — never commit the graph DB.)

### Building it

Run [`/eh:optimize-context`](skills.md#ehoptimize-context) in any connected agent. The skill:

1. Builds or rebuilds the project graph (always from scratch — no stale rows for deleted files).
2. Tiers your instruction files into L0/L1/L2/L3.
3. If you pass a task description, hands the agent a curated, token-budgeted slice of the graph for that task.

As of 3.0.4, the build is **async** — `eh_build_graph` returns a scan ID immediately and the skill polls `eh_scan_status` for progress, so a large scan doesn't block the agent.

### Tuning the scan

| Setting | Controls |
|---------|----------|
| [`projectGraph.enabled`](configuration.md#eventhorizonprojectgraphenabled) | Master switch |
| [`projectGraph.maxFiles`](configuration.md#eventhorizonprojectgraphmaxfiles) | File-count cap; bigger workspaces need manual confirmation |
| [`projectGraph.maxFileSizeKb`](configuration.md#eventhorizonprojectgraphmaxfilesizekb) | Skip files larger than this |
| [`projectGraph.includeMarkdown`](configuration.md#eventhorizonprojectgraphincludemarkdown) | Extract concepts from markdown |
| [`projectGraph.allowAgentLLMExtraction`](configuration.md#eventhorizonprojectgraphallowagentllmextraction) | Let agents add `INFERRED` nodes via `eh_extract_concepts` |
| [`projectGraph.canvasMaxNodes`](configuration.md#eventhorizonprojectgraphcanvasmaxnodes) | Max nodes rendered on the canvas at once |

Vendor and generated files (`vendor/`, `__pycache__/`, `bin/`, `obj/`, `*.min.js`, `*.generated.cs`, …) are skipped automatically.

---

## The Project Graph canvas

The Knowledge tab renders the graph as a **visual canvas** — rounded-square nodes colour-coded by type, edges connecting them, on a dark blueprint grid.

!!! note "📷 Screenshot needed"
    *The Project Graph canvas with a node selected, its 1/2/3-hop neighbours highlighted by distance, and the detail drawer open.*

- **Click a node** → a detail drawer opens with callers, callees, references, rationale, recent agent activity, and a **Reveal in editor** button.
- **Click a node** → its 1-, 2-, and 3-hop neighbours are highlighted, coloured by distance.
- **Search** → unrelated nodes dim so you can navigate huge graphs at a glance.
- **Filter pills** → narrow by node type or tag.
- **Pan** with mouse drag, **zoom** with the wheel.

The canvas uses a Barnes-Hut layout with viewport culling, so thousands of nodes stay responsive. If pan/zoom feels sluggish on an enormous monorepo, lower `canvasMaxNodes`.

---

## Querying the graph

Agents query the graph with the [graph MCP tools](mcp-tools.md#project-graph):

| Tool | Purpose |
|------|---------|
| `eh_query_graph` | Search, find callers/callees/neighbours, shortest path, explain, recent activity |
| `eh_curate_context` | Get a task-aware, token-budgeted slice of the graph |
| `eh_extract_concepts` | Agent-driven LLM extraction of inferred concepts (opt-in) |
| `eh_rescan_files` | Re-extract specific files only |
| `eh_build_graph` / `eh_scan_status` | Start a scan / poll its progress |

The `eh:research`, `eh:debug`, `eh:work-on-plan` and `eh:orchestrate` skills use the graph where it costs fewer tokens than grep, and they also work without a graph.

### Answers of `eh_query_graph`

Answers are short, because agents pay for each token:

```json
{
  "relativeTo": "/home/me/shop",
  "of": "Cart.save src/cart.ts:42",
  "callers": {
    "src/checkout.ts": ["Checkout.pay:18,31"],
    "src/__tests__/cart.test.ts": ["top level:12"]
  }
}
```

- Paths count from `relativeTo`. Each row is a name with its line. For `callers` the lines are those of the calls.
- A `?` after a row means that the target was found by its name alone.
- `node_id` accepts what the answers show: `save`, `Cart.save`, `src/cart.ts`, `src/cart.ts:save` or `src/cart.ts:42`. If a name has several meanings, the answer lists them.
- `callers` and `callees` go one step. Pass `depth` for more.
- Long lists come in parts. Pass `nextOffset` as `offset` for the next one.
- Calls into libraries and built-in functions are only counted, as `unresolved`.
- `search` takes names or plain words and puts the best matches first: names before comments, source before tests.

### When grep is better

The graph does not contain constants, text, JSX elements, or types in annotations. Calls through callbacks and some interfaces are missing. For these, and for a name that occurs only a few times, grep is the better or cheaper choice.

### Curated context

`eh_curate_context` returns the files, functions, calls and knowledge entries that matter for a task. `token_budget` (default 4000, at least 200) covers the whole answer, counted as four characters per token. `cut` says how many entries did not fit, and `cached` lists files that `eh_get_cached_read` can return.

### Graphs that are out of date

Answers have a `stale` note (`note` in a curated context) when files changed since the scan, and name those of the answer. `eh_rescan_files` updates them. A graph that an older version of Event Horizon built still opens, but it misses many calls and imports. The note then says to run `/eh:optimize-context`, which builds it again.
