# MCP Authentication (v2.0.0)

Event Horizon's local HTTP server on `127.0.0.1:28765` implements full OAuth 2.1 authentication for its MCP endpoint, compliant with the Model Context Protocol specification (2025-06-18). This document describes the auth flow, the endpoint surface, and the security model.

## What changed in v2.0.0

Prior to v2.0.0, authentication was a single static token passed via `?token=` query-string on every request. Standard MCP clients (Claude Code, Cursor, VS Code MCP) couldn't use it — when they receive a `401`, they discover the server via RFC 9728 well-known metadata and run the full OAuth 2.1 authorization-code flow, not re-issue the request with a query-string token.

**Breaking changes:**
- `?token=<value>` query-string auth is **no longer accepted** on any endpoint. All requests must present `Authorization: Bearer <token>`.
- `/mcp` now requires a **JWT access token** obtained through the OAuth 2.1 authorization-code flow (the default for MCP clients). A `client_credentials` flow is also supported for CLI/automation callers.
- Existing users must run **"Event Horizon: Connect Claude Code"** (or the equivalent for OpenCode / Copilot / Cursor) once after upgrading to regenerate hooks and MCP configs.

Internal hooks continue to authenticate with the startup token directly via `Authorization: Bearer <startup-token>` — no OAuth flow is required for first-party callers. OAuth is specifically what MCP clients use to reach `/mcp`.

## Auth flow for MCP clients (authorization_code + PKCE + refresh_token)

This is the flow Claude Code, Cursor, and the MCP TypeScript SDK use by default. Before `/oauth/authorize` gives a code, the user confirms the sign-in in the editor. See [Who may connect](#who-may-connect).

```
┌──────────────┐                                   ┌─────────────────┐
│  MCP client  │                                   │ Event Horizon   │
│ (Claude Code)│                                   │ 127.0.0.1:28765 │
└──────┬───────┘                                   └────────┬────────┘
       │ POST /mcp  (no auth)                               │
       │ ──────────────────────────────────────────────>    │
       │                                                    │
       │ 401 + WWW-Authenticate: Bearer                     │
       │        resource_metadata="<...>"                   │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ GET /.well-known/oauth-protected-resource          │
       │ ──────────────────────────────────────────────>    │
       │ 200 { authorization_servers: [<issuer>] }          │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ GET /.well-known/oauth-authorization-server        │
       │ ──────────────────────────────────────────────>    │
       │ 200 { authorization_endpoint, token_endpoint,      │
       │       registration_endpoint,                       │
       │       grant_types_supported: [auth_code, ...],     │
       │       code_challenge_methods_supported: [S256] }   │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ POST /oauth/register                               │
       │   { redirect_uris: ["http://localhost:PORT/cb"],   │
       │     client_name, grant_types, ... }                │
       │ ──────────────────────────────────────────────>    │
       │ 201 { client_id, redirect_uris,                    │
       │       grant_types, response_types, ... }           │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ generate PKCE: code_verifier (random),             │
       │                code_challenge = SHA256(verifier)   │
       │                                                    │
       │ GET /oauth/authorize?                              │
       │   response_type=code                               │
       │   &client_id=<from DCR>                            │
       │   &redirect_uri=http://localhost:PORT/cb           │
       │   &state=<random>                                  │
       │   &code_challenge=<SHA256 of verifier>             │
       │   &code_challenge_method=S256                      │
       │ ──────────────────────────────────────────────>    │
       │                                                    │
       │ 200 page with a four-character code                │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ (the editor asks the user and shows the same code; │
       │  the page repeats the request until the answer)    │
       │                                                    │
       │ GET /oauth/authorize?...  (the same address)       │
       │ ──────────────────────────────────────────────>    │
       │                                                    │
       │ 302 Location: http://localhost:PORT/cb?            │
       │              code=<one-time code>&state=<...>      │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ POST /oauth/token  (form-encoded)                  │
       │   grant_type=authorization_code                    │
       │   &code=<from redirect>                            │
       │   &redirect_uri=<same as /authorize>               │
       │   &client_id=<from DCR>                            │
       │   &code_verifier=<plaintext PKCE verifier>         │
       │ ──────────────────────────────────────────────>    │
       │                                                    │
       │ (server verifies PKCE: SHA256(verifier) ==         │
       │  challenge stored with the code)                   │
       │                                                    │
       │ 200 { access_token (JWT, 1h),                      │
       │       refresh_token (JWT, 30d),                    │
       │       token_type: Bearer, expires_in, scope }      │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ POST /mcp                                          │
       │   Authorization: Bearer <JWT access token>         │
       │ ──────────────────────────────────────────────>    │
       │ 200 { tools/list, tools/call, ... }                │
       │ <──────────────────────────────────────────────    │
       │                                                    │
       │ (later, when access_token expires)                 │
       │                                                    │
       │ POST /oauth/token                                  │
       │   grant_type=refresh_token                         │
       │   &refresh_token=<from previous exchange>          │
       │ ──────────────────────────────────────────────>    │
       │ 200 { access_token, refresh_token, ... }           │
       │ <──────────────────────────────────────────────    │
```

## Who may connect

### Agents that you connect

Connecting Claude Code, OpenCode, Copilot or Cursor in Event Horizon is your permission. The agent needs no sign-in and gets a key of its own:

| Agent | Where its key is |
|-------|------------------|
| Claude Code | `~/.claude.json` |
| OpenCode | `~/.config/opencode/opencode.json` |
| Cursor | `~/.cursor/mcp.json` |
| Copilot | In no file. VS Code 1.101 or later gets it from the extension when it starts the server. In an older editor Copilot signs in. |

Event Horizon makes these files readable only by you. Whoever can read or copy one can use the key, so do not share or commit it. The key is an HMAC over the ID of the access, made with the startup token; the session stores only its SHA-256 hash. It counts only for `/mcp`.

**Remove** in the list ends the access and takes the key out of the settings. It stays removed until you connect the agent again; the agent can also sign in like any other program. Disconnecting an agent ends its access and removes the MCP entry.

### The code

Each sign-in of any other program opens a field in the editor. It shows the name of the program and the address that gets the result. The browser page shows a code of four characters. Typing the code into the field lets this one sign-in through. The program then appears in the list of connected programs and renews its access by itself.

This is the method that is known as number matching. A button could be clicked by mistake, or to get rid of repeated requests. The code is only on the page of the sign-in, so a program that asks in the background cannot get in. The name comes from the program itself and proves nothing: type the code only if you have just started the sign-in.

- **Three wrong codes**, or closing the field with Esc, end this sign-in. Start it again in the program.
- **Refuse this program**, the first button of the field, is remembered for this client. It is not asked about again until you remove it from the list.
- **Refuse all new programs**, the second button, lasts until you turn the questions on again in the settings window of Event Horizon.

The field opens in the editor window that you used last. If that is not known, it opens in the window that hosts the session. Only one is open at a time, at most five sign-ins wait, and after three without a permission within ten minutes no new one opens until the first of them is ten minutes old.

The browser page waits for ten minutes. A code that comes later still counts for ten minutes if the page is open: reload it. If the program has stopped waiting, start its sign-in again.

### Why every sign-in asks again

A permission is bound to one sign-in: client ID, redirect address, state and PKCE challenge. Only the program that made the challenge can exchange the code. A name or a client ID is not a secret. Another user of the computer can register with any name, and can see the client ID in the address that a browser is started with. If one of these were enough, that user could take over an earlier permission.

This asks seldom, because a program that is signed in renews its access with its refresh token, which only it has. Each renewal is valid for another 30 days. A program asks again when it was not used for 30 days, when you signed it out or removed it, or when it forgot its tokens.

PKCE works only with `S256`. With `plain`, the address of the sign-in would contain the secret of the exchange.

### Keys for programs that cannot sign in

Create a key with **Create Key** in the settings window of Event Horizon, or with the command **Event Horizon: Create Key for an MCP Program**. You see it once. Put it into the MCP settings of the program:

```json
{
  "url": "http://127.0.0.1:28765/mcp",
  "headers": { "Authorization": "Bearer eh_key_..." }
}
```

Make one key for each program. Event Horizon stores only a SHA-256 hash of it. Keys work for `/mcp` only and have no end date. Keep a key out of files that you share or commit.

### The list

**Connected Programs** in the settings window of Event Horizon shows each program with its name, its kind (connected agent, signed in, key or refused), since when, and its last use to the minute. **Remove** ends the access at once, including access and refresh tokens that were already given out. The list is part of the shared session: it is the same in all windows and survives a reload and a change of the host window.

### Workers that Event Horizon starts

A worker needs no sign-in and causes no question. It gets a key of its own in the environment variable `EH_WORKER_KEY`, and its CLI sends it in the header `X-Event-Horizon-Worker`. The key is an HMAC over the ID of the worker, made with the startup token. It counts only for `/mcp` and only while the worker is in the session's list of running workers, so it ends with the worker.

The key is in no file, command line or log. The MCP entries contain only the name of its variable:

| CLI | Where the entry is |
|-----|--------------------|
| Claude Code | `~/.event-horizon/claude-worker-mcp.json`, passed with `--mcp-config` |
| OpenCode | The environment variable `OPENCODE_CONFIG_CONTENT` of the worker. If you use this variable yourself and it is not plain JSON, the worker uses the sign-in of OpenCode instead. |
| Cursor | `~/.cursor/mcp.json`. The editor of Cursor uses the same entry, with its own key in another header. |

Workers are not in the list of connected programs. To end the access of one, stop it.

## Alternate flow: client_credentials (for scripts & CLI)

For non-browser callers — scripts, curl, custom agents — skipping the redirect dance is fine: any caller that already knows the startup token can bypass `/oauth/authorize` entirely.

```
curl -s -X POST http://127.0.0.1:28765/oauth/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials&client_id=my-script&client_secret=$STARTUP_TOKEN"

# → { "access_token": "<JWT>", "token_type": "Bearer", "expires_in": 3600 }
```

Use the returned JWT as the `Authorization: Bearer` header on `/mcp`. `client_credentials` does not issue a refresh token — re-call `/oauth/token` after expiry.

## Endpoint reference

| Method | Path                                             | Auth                                                | Purpose                                                                      | Spec              |
|--------|--------------------------------------------------|-----------------------------------------------------|------------------------------------------------------------------------------|-------------------|
| GET    | `/.well-known/oauth-protected-resource`          | Public                                              | Resource server metadata. Declares `authorization_servers`, `logo_uri`.      | RFC 9728          |
| GET    | `/.well-known/oauth-authorization-server`        | Public                                              | Authorization server metadata. Declares endpoints, grants, PKCE methods.     | RFC 8414          |
| GET    | `/logo.png`                                      | Public                                              | Event Horizon icon — referenced from `logo_uri` in RFC 9728 metadata.        | —                 |
| POST   | `/oauth/register`                                | Open (RFC 7591 default)                             | Dynamic Client Registration — returns a `client_id`, never a secret.         | RFC 7591          |
| GET    | `/oauth/authorize`                               | The user's answer in the editor                     | Authorization endpoint. Validates PKCE params, asks the user, issues code, redirects. | RFC 6749 §3.1     |
| POST   | `/oauth/token`                                   | Body credentials (client_secret or PKCE verifier)   | Token endpoint. Supports `authorization_code`, `refresh_token`, `client_credentials`. | RFC 6749 §3.2 |
| POST   | `/mcp`                                           | `Authorization: Bearer <JWT access token or key>`, or `X-Event-Horizon-Worker: <key of a worker>` | MCP JSON-RPC 2.0 endpoint. Refresh tokens are refused. 401 responses include `WWW-Authenticate`.         | MCP 2025-06-18    |
| POST   | `/claude`, `/copilot`, `/opencode`, `/cursor`    | `Authorization: Bearer <startup-token>`             | Agent hook ingestion. Internal use.                                          | —                 |
| POST   | `/events`                                        | `Authorization: Bearer <startup-token>`             | Raw AgentEvent ingestion.                                                    | —                 |
| POST   | `/lock`, `/lock/status`                          | `Authorization: Bearer <startup-token>`             | File-lock coordination.                                                      | —                 |
| WS     | `/ws`                                            | `Authorization: Bearer <startup-token>`             | Event broadcast stream.                                                      | —                 |

Every route, WebSockets included, answers `403` to a request with a foreign `Host` or `Origin` header, before anything else is checked. `Host` must be `127.0.0.1`, `localhost` or `[::1]` with the port of the server. An `Origin` is not needed; if there is one, it must be `http://` and one of these addresses.

## Internal callers (hooks, spawners, webview)

Internal callers already possess the startup token (it's written into their generated config files at install time) and therefore send it directly as `Authorization: Bearer <startup-token>` without running the OAuth flow. This keeps hook-script complexity minimal — no token refresh, no client registration, just a static bearer header.

- **Claude Code hooks**: scripts in `~/.event-horizon`. They give curl the header through `eh-curl.conf`, so the token is not in the process list; the PowerShell scripts contain it.
- **OpenCode plugin** (`~/.config/opencode/plugins/event-horizon.ts`) reads the header from `~/.event-horizon/eh-curl.conf` for each request, so the plugin file does not contain the token.
- **Copilot and Cursor hooks**: the same scripts.
- **Spawned agents** — inherit `EH_AUTH_TOKEN` via env var; their own hooks carry the Bearer header.

The token stays the same across reloads and takeovers, because it is part of the shared session. The stale-detection in each setup module identifies legacy `?token=` configs or mismatched tokens and triggers regeneration.

## Migration for existing users

After upgrading to v2.0.0:

1. Reload VS Code (or restart it). The new server code starts with fresh OAuth endpoints live.
2. Open the Command Palette → "Event Horizon: Connect Claude Code" (and/or the equivalent Copilot/OpenCode/Cursor command).
3. Existing agent sessions continue working — only new hook invocations need the refreshed config, and restart prompts happen automatically.

If you skip step 2, hooks from v1.x will return `401 Unauthorized` on every request because they still use `?token=`. The stale-detection surfaces a notification when this happens.

## Security model

- **Transport**: server binds to `127.0.0.1` only. Not reachable from the network.
- **Startup token**: 192-bit random hex, created by the first host and kept in the session state in `~/.event-horizon`. Every later host uses it. Version 3.5.0 replaces tokens of earlier versions once.
- **JWT signing**: HS256 with the startup token as the HMAC secret.
- **JWT lifetimes**: access tokens 1 hour, refresh tokens 30 days. They stay valid across reloads and takeovers until they expire or the user removes the program.
- **PKCE**: required on the `authorization_code` flow, only with S256.
- **Auth codes**: one-time, 60-second TTL, held in-memory with a 256-entry cap. Consumed (deleted) on first use; replay returns `invalid_grant`.
- **Registration is open** (RFC 7591 §1.5 default). Any program that reaches the port can register a client, so the answer contains no secret. All registered clients are public clients (`token_endpoint_auth_method: none`). The startup token is never returned by any endpoint; `client_credentials` works only for callers that already know it.
- **Constant-time comparisons**: secret, token, and PKCE comparisons all use `crypto.timingSafeEqual` to prevent timing side-channels.
- **Web pages**: a page in the browser cannot use the server. Every request with a foreign `Host` or `Origin` gets `403`. This also covers DNS rebinding, where a foreign page makes its own host name point to `127.0.0.1`.
- **Redirect addresses**: a code is sent only to `http://127.0.0.1`, `http://localhost` or `http://[::1]` with any port, to Cursor's own handler (`cursor://anysphere.cursor-mcp/oauth/...`), or to exactly `https://vscode.dev/redirect` or `https://insiders.vscode.dev/redirect`. VS Code needs these two websites in remote windows and as a fallback; they pass the code on to the editor. Registration leaves out all other addresses and fails with `invalid_redirect_uri` if none remains.
- **Other users of the same computer**: binding to `127.0.0.1` keeps the network out, but not other accounts. Such an account can start a sign-in and cause a question, under any name. It gets no access unless you type its code, which you do not see. It can also use up the limits, so that your own sign-in has to wait; a key works meanwhile.
- **Scripts with the startup token**: tokens from `client_credentials` need no question and are not in the list, because such a caller already has the token of your session.
- **Clients of earlier versions**: access that was given without a question has ended. The client signs in once more and causes a question. Its old `client_id` stays valid, but has no name to show. If it tries to renew its old access, it gets `invalid_client`, so that it registers again with its name.

## Why two different auth paths?

| Caller                           | Auth                                                      | Why                                                                                     |
|----------------------------------|-----------------------------------------------------------|-----------------------------------------------------------------------------------------|
| First-party hooks (Claude Code, OpenCode, Copilot, Cursor) | `Authorization: Bearer <startup-token>`                   | Already configured with the startup token at install time. Running an OAuth flow from a shell hook adds token-refresh complexity for no security gain. |
| Standard MCP clients (default)   | OAuth 2.1 authorization_code + PKCE + refresh_token → JWT | MCP spec default. Clients discover the server via RFC 9728, register via DCR, and run the full browser-redirect flow. The user types the code of each sign-in into the editor. |
| Agents connected in Event Horizon | `Authorization: Bearer <key>`                        | Connecting the agent is the permission. Event Horizon writes the key into the agent's user settings. |
| Programs without OAuth           | `Authorization: Bearer <key>`                             | The user makes a key for the program and pastes it into its settings.                   |
| CLI / scripts / automation       | OAuth 2.1 client_credentials → JWT                        | Skips the browser redirect. Any caller that already knows the startup token can trade it for a JWT at `/oauth/token` without DCR. |

Hooks and scripts prove that they know the startup token. A standard MCP client does not: it gets a token signed by the server after the user has allowed it, or uses a key that the user made. A third-party MCP client cannot skip the OAuth flow because `/mcp` rejects the raw startup token; conversely, hook scripts don't need OAuth because they send payloads to `/claude`, `/opencode`, etc., not `/mcp`.
