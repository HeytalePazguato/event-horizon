# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Event Horizon, please report it responsibly.

**Email:** Open a private issue or contact the maintainers directly via GitHub.

**Do NOT** open a public GitHub issue for security vulnerabilities.

## Scope

Event Horizon runs a localhost-only HTTP server (port 28765) to receive agent events. The server:
- Binds to `127.0.0.1` only — not reachable from the network
- Requires an access token from agents; other editor windows prove themselves with a key in `~/.event-horizon`
- Validates and constrains all input (body size, depth, string lengths)
- Rate-limits requests (200/s per IP)

The VS Code webview runs in a sandboxed browser context with a Content Security Policy. `unsafe-eval` is required by PixiJS for WebGL shader compilation.

### The access token

Agents send a token with every report. It is kept in these places, and only your user can read them (on Windows, they have the access rights of your profile):

- `~/.event-horizon`: the state of the session and the files that the hooks use.
- `~/.claude/settings.json`, when Claude Code telemetry is on. Claude Code reads the headers for telemetry from there.

The token is not in the OpenCode plugin and not in any command line, so it does not appear in the process list. If you share `~/.claude/settings.json`, for example in a dotfiles repository, remove the `OTEL_EXPORTER_OTLP_METRICS_HEADERS` and `OTEL_EXPORTER_OTLP_LOGS_HEADERS` entries from the shared copy.

### Known limits on a computer that several people use

**MCP clients are approved without asking.** While a window is open, a program of another user of the same computer can connect as an MCP client. See `docs/MCP_AUTH.md`.

**Another user can take the port first.** Editor windows check who they are talking to, but agent hooks do not. They send the token and their report, including your prompts, to whatever program answers on `127.0.0.1:28765`. While none of your editor windows is open, another user of the same computer can start a program on that port and receive them. With the token, that user can later send reports to your session and call its tools as your agents do.

Both limits concern only computers that several people use at the same time. Against the second one, keep an editor window with Event Horizon open while agents run, or remove the hooks. If a window says that another program uses the port, find out which program it is before you go on.

## Supported Versions

Only the latest release is supported with security updates.
