/**
 * Event server tests — exercises HTTP handling, auth, rate limiting, and payload validation.
 * Uses a real HTTP server on a random port to test the full request lifecycle.
 */

import * as http from 'http';
import * as net from 'net';
import { WebSocket } from 'ws';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AgentEvent } from '@event-horizon/core';
import {
  handleRequest,
  _setAuthToken,
  _setCallbacks,
  _clearRateLimits,
  clamp,
  checkDepth,
  sanitizePayload,
  isRateLimited,
  RATE_LIMIT_RPS,
  startEventServer,
  stopEventServer,
  getAuthToken,
  setServing,
  setCommitBarrier,
  setHostLink,
  markReportsSeen,
  getSeenReports,
  _clearSeenReports,
  _getMcpServer,
  _setMcpServer,
  setMcpAccess,
  spawnRegistry,
  lockManager,
  messageQueue,
  MAX_BODY_BYTES,
} from '../eventServer.js';
import { assertPortNotBusy } from '../port.js';
import { signJwt, verifyJwt, WORKER_HEADER, workerKey } from '../mcpOAuth.js';
import { createKey, listClients, McpClients, NO_MCP_CLIENTS, removeClient, type McpClientsState, type SignInAnswer, type SignInQuestion } from '../mcpClients.js';
import { StateHolder } from '../session/slices.js';
import { WindowRegistry } from '../session/windowRegistry.js';
import { NO_PLAN_ID } from '../mcpServer.js';
import { HostLink } from '../session/hostLink.js';
import { ReplicaLink } from '../session/replicaLink.js';
import { StateHub } from '../session/stateHub.js';
import type { WindowInfo } from '../session/protocol.js';

// ── Who may use the tools ───────────────────────────────────────────────────

let clients: StateHolder<McpClientsState>;
let questions: Array<SignInQuestion & { answer(answer: SignInAnswer | null): void }>;

/** One window, which is the host. */
function useClients(): void {
  clients = new StateHolder(NO_MCP_CLIENTS);
  questions = [];
  const windows = new WindowRegistry();
  windows.set({ windowId: 'w', editorName: 'Editor', extensionVersion: '1', folders: [] });
  const handlers = new Map<string, (params: unknown, windowId: string) => unknown>();
  const inWindow = new Map<string, (params: unknown) => unknown>();
  setMcpAccess(new McpClients({
    windowId: 'w', state: clients, windows, isHost: () => true, secret: () => 'secret', waitMs: 30_000, tellLate: () => {},
    ask: (question) => new Promise((resolve) => { questions.push({ ...question, answer: resolve }); }),
    requests: {
      handle: (method, run) => { handlers.set(method, run); },
      handleInWindow: (method, run) => { inWindow.set(method, run); },
      requestWindow: async (_id, method, params) => inWindow.get(method)!(params),
      request: async (method, params) => handlers.get(method)!(params, 'w'),
    },
  }));
}

// ── Test HTTP server on random port ─────────────────────────────────────────

let server: http.Server;
let port: number;
let baseUrl: string;
const receivedEvents: AgentEvent[] = [];

function post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: unknown; headers: http.IncomingHttpHeaders }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode!, body: JSON.parse(text), headers: res.headers });
        } catch {
          resolve({ status: res.statusCode!, body: text, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function get(path: string, headers?: Record<string, string>): Promise<{ status: number; body: unknown; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${path}`, { method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode!, body: JSON.parse(text), headers: res.headers });
        } catch {
          resolve({ status: res.statusCode!, body: text, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(() => new Promise<void>((resolve) => {
  server = http.createServer(handleRequest);
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as { port: number };
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
    resolve();
  });
}));

afterAll(() => new Promise<void>((resolve) => {
  _setAuthToken(null);
  _setCallbacks(null);
  _clearRateLimits();
  server.close(() => resolve());
}));

beforeEach(() => {
  receivedEvents.length = 0;
  _setCallbacks({ onEvent: (e) => receivedEvents.push(e) });
  _setAuthToken(null);
  _clearRateLimits();
});

// ── Pure function tests ─────────────────────────────────────────────────────

describe('clamp', () => {
  it('truncates strings', () => {
    expect(clamp('hello world', 5)).toBe('hello');
  });
  it('converts non-strings', () => {
    expect(clamp(123, 10)).toBe('123');
    expect(clamp(null, 10)).toBe('');
    expect(clamp(undefined, 10)).toBe('');
  });
});

describe('checkDepth', () => {
  it('allows shallow objects', () => {
    expect(checkDepth({ a: 1 }, 3)).toBe(true);
  });
  it('rejects too-deep objects', () => {
    const deep = { a: { b: { c: { d: 1 } } } };
    expect(checkDepth(deep, 2)).toBe(false);
    expect(checkDepth(deep, 4)).toBe(true);
  });
  it('handles primitives', () => {
    expect(checkDepth('hello', 0)).toBe(true);
    expect(checkDepth(42, 0)).toBe(true);
  });
});

describe('sanitizePayload', () => {
  it('returns empty object for null/undefined', () => {
    expect(sanitizePayload(null)).toEqual({});
    expect(sanitizePayload(undefined)).toEqual({});
  });
  it('passes valid payloads', () => {
    expect(sanitizePayload({ key: 'value' })).toEqual({ key: 'value' });
  });
  it('rejects deeply nested payloads', () => {
    let obj: Record<string, unknown> = { val: true };
    for (let i = 0; i < 15; i++) obj = { nested: obj };
    expect(sanitizePayload(obj)).toBeNull();
  });
  it('rejects oversized payloads', () => {
    const big = { data: 'x'.repeat(70_000) };
    expect(sanitizePayload(big)).toBeNull();
  });
});

describe('isRateLimited', () => {
  it('allows requests under the limit', () => {
    _clearRateLimits();
    for (let i = 0; i < RATE_LIMIT_RPS; i++) {
      expect(isRateLimited('test-addr')).toBe(false);
    }
  });
  it('blocks requests over the limit', () => {
    _clearRateLimits();
    for (let i = 0; i < RATE_LIMIT_RPS; i++) isRateLimited('test-addr-2');
    expect(isRateLimited('test-addr-2')).toBe(true);
  });
});

// ── HTTP integration tests ──────────────────────────────────────────────────

describe('HTTP server', () => {
  describe('routing', () => {
    it('rejects GET requests with 404', async () => {
      const res = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        http.get(`${baseUrl}/claude`, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }));
        }).on('error', reject);
      });
      expect(res.status).toBe(404);
    });

    it('returns 400 for unknown routes', async () => {
      const res = await post('/unknown', { hook_event_name: 'SessionStart' });
      expect(res.status).toBe(400);
    });
  });

  describe('auth', () => {
    it('rejects requests without token when auth is enabled', async () => {
      _setAuthToken('test-secret-token');
      const res = await post('/claude', { hook_event_name: 'SessionStart' });
      expect(res.status).toBe(401);
    });

    it('accepts Bearer token in Authorization header', async () => {
      _setAuthToken('test-secret-token');
      const res = await post('/claude', { hook_event_name: 'SessionStart' }, {
        Authorization: 'Bearer test-secret-token',
      });
      expect(res.status).toBe(200);
    });

    it('rejects ?token= query-string auth (v2.0.0 breaking change)', async () => {
      _setAuthToken('test-secret-token');
      const res = await post('/claude?token=test-secret-token', { hook_event_name: 'SessionStart' });
      expect(res.status).toBe(401);
    });

    it('rejects wrong token', async () => {
      _setAuthToken('test-secret-token');
      const res = await post('/claude', { hook_event_name: 'SessionStart' }, {
        Authorization: 'Bearer wrong-token',
      });
      expect(res.status).toBe(401);
    });
  });

  describe('OAuth 2.1 (RFC 6749/8414/7591/9728)', () => {
    const SECRET = 'test-startup-token-abcdef0123456789';
    beforeEach(useClients);
    afterEach(() => setMcpAccess(null));

    it('serves RFC 9728 protected-resource metadata publicly (GET, no auth)', async () => {
      _setAuthToken(SECRET);
      const res = await get('/.well-known/oauth-protected-resource');
      expect(res.status).toBe(200);
      const body = res.body as Record<string, unknown>;
      expect(typeof body.resource).toBe('string');
      expect(body.authorization_servers).toBeInstanceOf(Array);
      expect(body.bearer_methods_supported).toEqual(['header']);
    });

    it('serves RFC 8414 authorization-server metadata publicly (GET, no auth)', async () => {
      _setAuthToken(SECRET);
      const res = await get('/.well-known/oauth-authorization-server');
      expect(res.status).toBe(200);
      const body = res.body as Record<string, unknown>;
      expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token', 'client_credentials']);
      expect(body.response_types_supported).toEqual(['code']);
      expect(body.code_challenge_methods_supported).toEqual(['S256']);
      expect(typeof body.authorization_endpoint).toBe('string');
      expect(typeof body.token_endpoint).toBe('string');
      expect(typeof body.registration_endpoint).toBe('string');
    });

    it.each(['', '?redirect_uri=abc', '?redirect_uri=http://evil.example/cb'])('/oauth/authorize%s gets 400', async (query) => {
      _setAuthToken(SECRET);
      const res = await get(`/oauth/authorize${query}`);
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('invalid_request');
    });

    it('rejects /mcp with a refresh token', async () => {
      _setAuthToken(SECRET);
      const token = signJwt({ sub: 'test', iss: baseUrl, token_use: 'refresh' }, SECRET);
      const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: `Bearer ${token}` });
      expect(res.status).toBe(401);
    });

    it('DCR is open (RFC 7591) — registers without auth header', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/register', {});
      expect(res.status).toBe(201);
      expect(typeof (res.body as Record<string, unknown>).client_id).toBe('string');
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    });

    it('DCR also works when the caller happens to send a Bearer header', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/register', {}, { Authorization: `Bearer ${SECRET}` });
      expect(res.status).toBe(201);
    });

    it('mints a JWT access token on client_credentials grant', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/token', {
        grant_type: 'client_credentials',
        client_id: 'test-client',
        client_secret: SECRET,
      });
      expect(res.status).toBe(200);
      const body = res.body as Record<string, unknown>;
      expect(typeof body.access_token).toBe('string');
      expect(body.token_type).toBe('Bearer');

      const verified = verifyJwt(body.access_token as string, SECRET);
      expect(verified.valid).toBe(true);
    });

    it('rejects token request with wrong client_secret', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/token', {
        grant_type: 'client_credentials',
        client_id: 'test-client',
        client_secret: 'wrong',
      });
      expect(res.status).toBe(401);
      expect((res.body as { error: string }).error).toBe('invalid_client');
    });

    it('rejects unsupported grant types', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/token', {
        grant_type: 'password',
        username: 'a',
        password: 'b',
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('unsupported_grant_type');
    });

    it('accepts form-encoded /oauth/token bodies (MCP SDK default)', async () => {
      _setAuthToken(SECRET);
      const formBody = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'test-client',
        client_secret: SECRET,
      }).toString();
      const res = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = http.request(`${baseUrl}/oauth/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(formBody).toString(),
          },
        }, (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => {
            const t = Buffer.concat(chunks).toString('utf8');
            try { resolve({ status: r.statusCode!, body: JSON.parse(t) }); }
            catch { resolve({ status: r.statusCode!, body: t }); }
          });
        });
        req.on('error', reject);
        req.end(formBody);
      });
      expect(res.status).toBe(200);
      expect(typeof (res.body as { access_token: string }).access_token).toBe('string');
    });

    it('full authorization_code + PKCE flow via HTTP', async () => {
      _setAuthToken(SECRET);

      // Step 1 — DCR
      const dcr = await post('/oauth/register', {
        redirect_uris: ['http://localhost:9999/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        client_name: 'Test Client',
      });
      expect(dcr.status).toBe(201);
      const clientId = (dcr.body as { client_id: string }).client_id;

      // Step 2 — /authorize
      const crypto = await import('crypto');
      const verifier = 'abcdefghijklmnopqrstuvwxyz0123456789abcdef0123';
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64')
        .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
      const authUrl = `/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://localhost:9999/cb',
        state: 'abc',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`;
      const page = await get(authUrl);
      expect(page.status).toBe(200);
      expect(page.headers['content-type']).toContain('text/html');
      expect(questions).toMatchObject([{ clientId, name: 'Test Client', redirectUri: 'http://localhost:9999/cb' }]);
      expect(page.body).toContain(questions[0].code);
      const authPromise = get(authUrl);
      questions[0].answer('allow');
      const authRes = await authPromise;
      expect(authRes.status).toBe(302);
      const loc = String(authRes.headers.location ?? '');
      const code = new URL(loc).searchParams.get('code')!;

      // Step 3 — /token with authorization_code
      const tokenRes = await post('/oauth/token', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://localhost:9999/cb',
        client_id: clientId,
        code_verifier: verifier,
      });
      expect(tokenRes.status).toBe(200);
      const accessToken = (tokenRes.body as { access_token: string }).access_token;

      // Step 4 — /mcp with the JWT
      const mcpRes = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        Authorization: `Bearer ${accessToken}`,
      });
      // Without a real mcpServer wired the route returns 503; auth itself
      // should have passed (not 401). Accept either 503 or 500.
      expect([500, 503]).toContain(mcpRes.status);
      expect(mcpRes.headers['www-authenticate']).toBeUndefined();

      // Step 5: the refresh asks nobody
      const { refresh_token } = tokenRes.body as { refresh_token: string };
      const refresh = () => post('/oauth/token', { grant_type: 'refresh_token', refresh_token, client_id: clientId });
      expect((await refresh()).status).toBe(200);
      expect(questions).toHaveLength(1);

      // Step 6: the user removes the program, which ends both tokens at once
      const [program] = listClients(clients);
      expect(program).toMatchObject({ name: 'Test Client', kind: 'login', lastUsed: expect.any(Number) });
      removeClient(clients, program.id);
      expect((await post('/mcp', {}, { Authorization: `Bearer ${accessToken}` })).status).toBe(401);
      expect(await refresh()).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    });

    it('a key opens /mcp and no other route, until the user removes it', async () => {
      _setAuthToken(SECRET);
      const headers = { Authorization: `Bearer ${createKey(clients, 'my-agent')}` };
      expect((await post('/mcp', {}, headers)).status).toBe(503); // no MCP server here, but not 401
      for (const route of ['/claude', '/claude/inbox', '/copilot', '/opencode', '/cursor', '/events', '/lock', '/lock/status', '/otlp/v1/logs']) {
        expect([route, (await post(route, { hook_event_name: 'Stop', session_id: 's' }, headers)).status]).toEqual([route, 401]);
      }
      expect(receivedEvents).toHaveLength(0);
      removeClient(clients, listClients(clients)[0].id);
      expect((await post('/mcp', {}, headers)).status).toBe(401);
    });

    it('a worker needs no sign-in, and its key ends with it', async () => {
      _setAuthToken(SECRET);
      const call = async (key: string, route = '/mcp') => (await post(route, {}, { [WORKER_HEADER]: key })).status;
      const key = workerKey('claude-1-a', SECRET);
      expect(await call(key)).toBe(401);
      spawnRegistry.adopt('claude-1-a', { type: 'claude-code', terminalName: 'x', role: 'worker', taskId: '', spawnedAt: 1 });
      spawnRegistry.adopt('claude-1-b', { type: 'claude-code', terminalName: 'x', role: 'worker', taskId: '', spawnedAt: 1 });
      try {
        expect(await call(key)).toBe(503); // no MCP server here, but not 401
        expect(await call(key, '/claude')).toBe(401);
        const [, proof] = key.split('.');
        for (const wrong of [`claude-1-b.${proof}`, 'claude-1-a', 'claude-1-a.', `${key}x`, workerKey('claude-1-a', 'other'), '${env:EH_WORKER_KEY}', '']) {
          expect([wrong, await call(wrong)]).toEqual([wrong, 401]);
        }
        spawnRegistry.end('claude-1-a', 'process-exit');
        expect(await call(key)).toBe(401);
        expect(questions).toEqual([]);
      } finally {
        spawnRegistry.end('claude-1-a', 'process-exit');
        spawnRegistry.end('claude-1-b', 'process-exit');
      }
    });

    it('the unknown worker key that the editor of Cursor sends does not hinder its sign-in', async () => {
      _setAuthToken(SECRET);
      const headers = { Authorization: `Bearer ${createKey(clients, 'x')}`, [WORKER_HEADER]: '${env:EH_WORKER_KEY}' };
      expect((await post('/mcp', {}, headers)).status).toBe(503);
    });

    it('client_credentials needs no question', async () => {
      _setAuthToken(SECRET);
      const res = await post('/oauth/token', { grant_type: 'client_credentials', client_id: 'script', client_secret: SECRET });
      const { access_token } = res.body as { access_token: string };
      expect((await post('/mcp', {}, { Authorization: `Bearer ${access_token}` })).status).toBe(503);
      expect(questions).toEqual([]);
    });

    it('nobody can sign in before the clients are known', async () => {
      _setAuthToken(SECRET);
      setMcpAccess(null);
      expect((await get('/oauth/authorize')).status).toBe(503);
    });

    it('returns 401 + WWW-Authenticate with resource_metadata on /mcp without JWT', async () => {
      _setAuthToken(SECRET);
      const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.status).toBe(401);
      const wwwAuth = res.headers['www-authenticate'];
      expect(typeof wwwAuth).toBe('string');
      expect(String(wwwAuth)).toMatch(/^Bearer resource_metadata="http:\/\/.+\/\.well-known\/oauth-protected-resource"$/);
    });

    it('rejects /mcp with the startup token used as Bearer (JWT required)', async () => {
      _setAuthToken(SECRET);
      const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        Authorization: `Bearer ${SECRET}`,
      });
      expect(res.status).toBe(401);
    });

    it('rejects /mcp with an expired JWT', async () => {
      _setAuthToken(SECRET);
      const expired = signJwt({ sub: 'test', iss: baseUrl }, SECRET, -1);
      const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        Authorization: `Bearer ${expired}`,
      });
      expect(res.status).toBe(401);
    });
  });

  describe('/claude route', () => {
    it('maps SessionStart to agent.spawn', async () => {
      const res = await post('/claude', {
        hook_event_name: 'SessionStart',
        session_id: 'sess-1',
      });
      expect(res.status).toBe(200);
      expect(receivedEvents).toHaveLength(1);
      expect(receivedEvents[0].type).toBe('agent.spawn');
      expect(receivedEvents[0].agentId).toBe('sess-1');
      expect(receivedEvents[0].agentType).toBe('claude-code');
    });

    it('maps PreToolUse to tool.call with toolName', async () => {
      const res = await post('/claude', {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        tool_name: 'Read',
      });
      expect(res.status).toBe(200);
      expect(receivedEvents[0].type).toBe('tool.call');
      expect(receivedEvents[0].payload?.toolName).toBe('Read');
    });

    it('rejects unknown hook events', async () => {
      const res = await post('/claude', { hook_event_name: 'UnknownEvent' });
      expect(res.status).toBe(400);
    });
  });

  describe('/opencode route', () => {
    it('maps session.created to agent.spawn', async () => {
      const res = await post('/opencode', {
        event: 'session.created',
        agentId: 'oc-1',
        agentName: 'OpenCode',
      });
      expect(res.status).toBe(200);
      expect(receivedEvents[0].type).toBe('agent.spawn');
      expect(receivedEvents[0].agentType).toBe('opencode');
    });
  });

  describe('/events route', () => {
    it('accepts valid raw events', async () => {
      const res = await post('/events', {
        id: 'evt-1',
        agentId: 'agent-1',
        agentName: 'Test',
        agentType: 'claude-code',
        type: 'agent.spawn',
        timestamp: Date.now(),
        payload: {},
      });
      expect(res.status).toBe(200);
      expect(receivedEvents[0].agentId).toBe('agent-1');
    });

    it('falls back to unknown for invalid agentType', async () => {
      const res = await post('/events', {
        id: 'evt-2',
        agentId: 'agent-2',
        agentType: 'invalid-type',
        type: 'agent.spawn',
        timestamp: Date.now(),
      });
      expect(res.status).toBe(200);
      expect(receivedEvents[0].agentType).toBe('unknown');
    });

    it('rejects invalid event type', async () => {
      const res = await post('/events', {
        id: 'evt-3',
        agentId: 'agent-3',
        type: 'not.a.real.type',
        timestamp: Date.now(),
      });
      expect(res.status).toBe(400);
    });

    it('rejects deeply nested payloads', async () => {
      let nested: Record<string, unknown> = { v: true };
      for (let i = 0; i < 15; i++) nested = { n: nested };
      const res = await post('/events', {
        id: 'evt-4',
        agentId: 'agent-4',
        type: 'agent.spawn',
        timestamp: Date.now(),
        payload: nested,
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toContain('nested');
    });

    it('clamps oversized string fields', async () => {
      const longId = 'x'.repeat(300);
      const res = await post('/events', {
        id: longId,
        agentId: longId,
        agentName: longId,
        type: 'agent.spawn',
        timestamp: Date.now(),
      });
      expect(res.status).toBe(200);
      expect(receivedEvents[0].id.length).toBeLessThanOrEqual(128);
      expect(receivedEvents[0].agentId.length).toBeLessThanOrEqual(128);
      expect(receivedEvents[0].agentName.length).toBeLessThanOrEqual(64);
    });
  });

  describe('error handling', () => {
    it('returns 400 for invalid JSON body', async () => {
      const res = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = http.request(`${baseUrl}/claude`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }));
        });
        req.on('error', reject);
        req.end('not valid json {{{');
      });
      expect(res.status).toBe(400);
    });

    it('returns 503 when callbacks not set', async () => {
      _setCallbacks(null);
      const res = await post('/claude', { hook_event_name: 'SessionStart' });
      expect(res.status).toBe(503);
    });
  });
});

// ── Requests that a web page can cause ──────────────────────────────────────

const GET_ROUTES = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/logo.png', '/oauth/authorize', '/', '/unknown'];
const POST_ROUTES = ['/oauth/register', '/oauth/token', '/mcp', '/claude', '/claude/inbox', '/claude/status', '/copilot', '/opencode', '/cursor',
  '/events', '/lock', '/lock/status', '/otlp/v1/metrics', '/otlp/v1/logs', '/unknown'];
/** Headers that no first-party client sends to a server on this port. */
const foreignHeaders = (own: number): Array<Record<string, string>> => [
  { Host: 'evil.example' },
  { Host: `evil.example:${own}` },
  { Host: `localhost.evil.example:${own}` },
  { Host: '127.0.0.1' },
  { Host: '127.0.0.1:1' },
  { Origin: 'http://evil.example' },
  { Origin: `http://evil.example:${own}` },
  { Origin: 'http://127.0.0.1:1' },
  { Origin: 'null' },
];

describe('foreign Host or Origin', () => {
  const SECRET = 'test-startup-token-abcdef0123456789';
  afterEach(() => setServing(true));

  it.each([true, false])('gets 403 on every route, also with the token (serving: %s)', async (serving) => {
    setServing(serving);
    _setAuthToken(SECRET);
    for (const foreign of foreignHeaders(port)) {
      const headers = { Authorization: `Bearer ${SECRET}`, ...foreign };
      for (const route of GET_ROUTES) expect([route, foreign, (await get(route, headers)).status]).toEqual([route, foreign, 403]);
      for (const route of POST_ROUTES) {
        const res = await post(route, { hook_event_name: 'Stop', session_id: 's1' }, headers);
        expect([route, foreign, res.status]).toEqual([route, foreign, 403]);
      }
    }
    expect(receivedEvents).toHaveLength(0);
  });

  it('does not stop the names of this computer and the own Origin', async () => {
    _setAuthToken(SECRET);
    for (const name of ['127.0.0.1', 'localhost', 'LOCALHOST', '[::1]']) {
      const Host = `${name}:${port}`;
      expect((await post('/oauth/register', {}, { Host })).status).toBe(201);
      expect((await post('/oauth/register', {}, { Host, Origin: `http://${name}:${port}` })).status).toBe(201);
    }
  });
});

describe('a failure while handling a request', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn.mockRestore());

  it('after the body gives 500', async () => {
    _setCallbacks({ onEvent: () => { throw new Error('broken'); } });
    expect((await post('/claude', { hook_event_name: 'Stop', session_id: 's1' })).status).toBe(500);
  });

  it('before the body gives 500 and does not leave the handler', () => {
    const req = { url: '/claude', socket: { localPort: 1 }, get headers() { throw new Error('broken'); } };
    const res = { headersSent: false, writeHead: vi.fn(), end: vi.fn() };
    expect(() => handleRequest(req as never, res as never)).not.toThrow();
    expect(res.writeHead).toHaveBeenCalledWith(500, expect.anything());
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('a lock request without an object is a bad request', async () => {
    expect((await post('/lock', null)).status).toBe(400);
  });
});

describe('startEventServer', () => {
  const cbs = { onEvent: () => {} };

  it('rejects when the port is busy and opens no other port', async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busy = (blocker.address() as { port: number }).port;
    await stopEventServer();
    try {
      await expect(startEventServer(cbs, busy)).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(getAuthToken()).toBeNull();
      expect(() => assertPortNotBusy()).toThrow(/another window or program/);
    } finally {
      await stopEventServer();
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('reports the port it got when asked for port 0', async () => {
    try {
      expect(await startEventServer(cbs, 0)).toBeGreaterThan(0);
      expect(getAuthToken()).not.toBeNull();
      expect(() => assertPortNotBusy()).not.toThrow();
    } finally {
      await stopEventServer();
    }
  });
});

// ── Shared session ──────────────────────────────────────────────────────────

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('hook reports', () => {
  const stop = { hook_event_name: 'Stop', session_id: 's1' };
  const withId = (id: string) => ({ 'X-EH-Report-Id': id });
  beforeEach(() => _clearSeenReports());

  it('count once however often they arrive, and the event has the ID of the report', async () => {
    for (let i = 0; i < 3; i++) expect((await post('/claude', stop, withId('abcdef-1'))).status).toBe(200);
    await post('/claude', stop, withId('abcdef-2'));
    expect(receivedEvents.map((e) => e.id)).toEqual(['report-abcdef-1', 'report-abcdef-2']);
  });

  it('count every time without a valid ID', async () => {
    await post('/claude', stop);
    await post('/claude', stop, withId('../../x'));
    await post('/claude', stop, withId('../../x'));
    expect(receivedEvents).toHaveLength(3);
  });

  it('still answer a repeated prompt', async () => {
    const notice = vi.spyOn(messageQueue, 'summarizeUnread').mockReturnValue({ peer: 1, senders: ['reviewer'] } as never);
    const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 's1' };
    await post('/claude/inbox', prompt, withId('abcdef-1'));
    expect(String((await post('/claude/inbox', prompt, withId('abcdef-1'))).body)).toContain('unread message');
    expect(receivedEvents).toHaveLength(1);
    notice.mockRestore();
  });

  it('that another window processed are ignored, and the last 10,000 are remembered', async () => {
    markReportsSeen(['ev-1', ...Array.from({ length: 10_001 }, (_, i) => `report-number-${i}`)]);
    expect(getSeenReports()).toHaveLength(10_000);
    await post('/claude', stop, withId('number-10000'));
    expect(receivedEvents).toHaveLength(0);
    await post('/claude', stop, withId('number-0'));
    expect(receivedEvents).toHaveLength(1);
  });

  it('may start with a byte-order mark', async () => {
    const res = await fetch(`${baseUrl}/claude`, { method: 'POST', body: '\uFEFF' + JSON.stringify(stop) });
    expect(res.status).toBe(200);
  });

  it('that are too large get 413 instead of a broken connection', async () => {
    const res = await post('/claude', { ...stop, text: 'x'.repeat(MAX_BODY_BYTES) });
    expect(res.status).toBe(413);
    expect(receivedEvents).toHaveLength(0);
  });
});

describe('setServing(false)', () => {
  beforeEach(() => setServing(false));
  afterEach(() => setServing(true));

  it('answers every agent route with 503 and Retry-After, before the limits and the token', async () => {
    _setAuthToken('secret');
    for (let i = 0; i < RATE_LIMIT_RPS; i++) isRateLimited('127.0.0.1');
    for (const route of ['/claude', '/claude/inbox', '/claude/status', '/cursor', '/copilot', '/opencode', '/events', '/lock', '/mcp', '/otlp/v1/logs', '/oauth/token', '/oauth/register']) {
      const res = await post(route, { hook_event_name: 'Stop', session_id: 's1' });
      expect([route, res.status, res.headers['retry-after']]).toEqual([route, 503, '1']);
    }
    expect((await get('/oauth/authorize')).status).toBe(503);
    expect(receivedEvents).toHaveLength(0);
    expect((await get('/.well-known/oauth-protected-resource')).status).toBe(200);
  });

  it('answers before the body arrives', async () => {
    const socket = net.connect(port, '127.0.0.1');
    try {
      let answer = '';
      socket.on('data', (d) => { answer += d; });
      socket.write(`POST /claude HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\n\r\n{`);
      await vi.waitFor(() => expect(answer).toMatch(/^HTTP\/1\.1 503/), { timeout: 5000 });
    } finally {
      socket.destroy();
    }
  });

  it('processes no request whose body arrives after the change', async () => {
    setServing(true);
    const socket = net.connect(port, '127.0.0.1');
    try {
      let answer = '';
      socket.on('data', (d) => { answer += d; });
      const body = JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' });
      const accepted = new Promise<void>((resolve) => server.once('request', () => resolve()));
      socket.write(`POST /claude HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: ${body.length}\r\n\r\n`);
      await accepted;
      setServing(false);
      socket.write(body);
      await vi.waitFor(() => expect(answer).toMatch(/^HTTP\/1\.1 503/), { timeout: 5000 });
      expect(receivedEvents).toHaveLength(0);
    } finally {
      socket.destroy();
    }
  });
});

describe('commit barrier', () => {
  const previousMcp = _getMcpServer();
  const claims: unknown[] = [];
  beforeEach(() => {
    claims.length = 0;
    _setMcpServer({
      handleRequest: async (body: unknown) => { claims.push(body); return { jsonrpc: '2.0', id: 1, result: 'claimed' }; },
      knowledgeScopeOf: async () => ({ project: null, planId: NO_PLAN_ID }),
    } as never);
  });
  afterEach(() => {
    setCommitBarrier(null);
    _setMcpServer(previousMcp);
    lockManager.releaseAll('agent-1');
  });

  const waiting: Array<[string, unknown]> = [
    ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'eh_claim_task' } }],
    ['/lock', { action: 'check', filePath: '/w/a.ts', agentId: 'agent-1' }],
    ['/claude/inbox', { hook_event_name: 'UserPromptSubmit', session_id: 's1' }],
    ['/claude', { hook_event_name: 'Stop', session_id: 's1' }],
    ['/copilot', { hook_event_name: 'SessionStart', session_id: 's1' }],
    ['/cursor', { hook_event_name: 'sessionStart', session_id: 's1' }],
    ['/opencode', { event: 'session.created', sessionId: 's1' }],
  ];

  it.each(waiting)('holds the answer of %s until the change is confirmed', async (route, body) => {
    let confirm!: () => void;
    const barrier = vi.fn(() => new Promise<void>((resolve) => { confirm = resolve; }));
    setCommitBarrier(barrier);
    let answered = false;
    const answer = post(route, body).then((res) => { answered = true; return res; });
    await vi.waitFor(() => expect(barrier).toHaveBeenCalledTimes(1), { timeout: 5000 });
    // The change itself is done when the barrier starts.
    if (route === '/mcp') expect(claims).toHaveLength(1);
    if (route !== '/mcp' && route !== '/lock') expect(receivedEvents).toHaveLength(1);
    // Another complete request shows that the answer is held back, not just slow.
    expect((await get('/.well-known/oauth-protected-resource')).status).toBe(200);
    expect(answered).toBe(false);
    confirm();
    expect((await answer).status).toBe(200);
  });

  it('does not delay raw events, heartbeats and streamed text', async () => {
    const barrier = vi.fn(() => new Promise<void>(() => {}));
    setCommitBarrier(barrier);
    expect((await post('/opencode', { event: 'session.created', sessionId: 's1', payload: { heartbeat: true } })).status).toBe(200);
    await post('/opencode', { event: 'message.part.delta', sessionId: 's1' });
    expect((await post('/events', { id: 'e', agentId: 'a', type: 'agent.spawn', timestamp: 1 })).status).toBe(200);
    expect(barrier).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('broken'))],
    ['throws', () => { throw new Error('broken'); }],
  ])('answers also when the barrier %s', async (_name, barrier) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setCommitBarrier(barrier);
    for (const [route, body] of waiting) expect((await post(route, body)).status).toBe(200);
    warn.mockRestore();
  });
});

describe('window link and stop', () => {
  const key = Buffer.alloc(32, 7);
  const windowInfo = (windowId: string): WindowInfo => ({
    windowId, editorName: 'Test', extensionVersion: '3.5.0', folders: [],
  });
  let link: HostLink;
  let ownPort: number;

  beforeEach(async () => {
    link = new HostLink({ hub: new StateHub(), key, window: windowInfo('host') });
    setHostLink(link);
    setServing(false);
    ownPort = await startEventServer({ onEvent: (e) => receivedEvents.push(e) }, 0);
  });
  afterEach(async () => {
    link.close();
    await stopEventServer();
  });

  /** The status with which the server refuses a WebSocket, or 101. */
  function open(route: string, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${ownPort}${route}`, { headers });
      socket.on('open', () => { socket.terminate(); resolve(101); });
      socket.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); socket.terminate(); });
      socket.on('error', reject);
    });
  }

  it('lets a window with the key join while agents still get 503', async () => {
    const replica = new ReplicaLink(new StateHub());
    const joined = replica.connect(`ws://127.0.0.1:${ownPort}/session`, key, windowInfo('replica'));
    await vi.waitFor(() => expect(link.windows().map((w) => w.windowId)).toEqual(['host', 'replica']), { timeout: 5000 });
    expect((await fetch(`http://127.0.0.1:${ownPort}/claude`, { method: 'POST', body: '{}' })).status).toBe(503);
    link.open();
    expect(await joined).toBe('joined');
    replica.close();
  });

  it('refuses an agent token and an Origin header', async () => {
    expect(await open('/session', { Authorization: `Bearer ${getAuthToken()}` })).toBe(401);
    expect(await open('/session', { Origin: 'http://127.0.0.1' })).toBe(403);
    expect(await open('/session')).toBe(101);
    setHostLink(null);
    expect(await open('/session')).toBe(503);
  });

  it('refuses a foreign Host or Origin on every WebSocket route', async () => {
    setServing(true);
    const token = { Authorization: `Bearer ${getAuthToken()}` };
    for (const foreign of foreignHeaders(ownPort)) {
      expect([foreign, await open('/session', foreign)]).toEqual([foreign, 403]);
      expect([foreign, await open('/ws', { ...token, ...foreign })]).toEqual([foreign, 403]);
      expect([foreign, await open('/unknown', foreign)]).toEqual([foreign, 403]);
    }
    expect(await open('/ws', { ...token, Host: `localhost:${ownPort}` })).toBe(101);
  });

  it('keeps /ws for other clients', async () => {
    const headers = { Authorization: `Bearer ${getAuthToken()}` };
    expect(await open('/ws', headers)).toBe(503);
    setServing(true);
    expect(await open('/ws')).toBe(401);
    const socket = new WebSocket(`ws://127.0.0.1:${ownPort}/ws`, { headers });
    const answers: unknown[] = [];
    socket.on('message', (data) => answers.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.on('open', resolve));
    socket.send(JSON.stringify({ id: 'e1', agentId: 'a', type: 'agent.spawn' }));
    await vi.waitFor(() => expect(answers).toEqual([{ ok: true, id: 'e1' }]), { timeout: 5000 });
    setServing(false);
    socket.send(JSON.stringify({ id: 'e2', agentId: 'a', type: 'agent.spawn' }));
    await vi.waitFor(() => expect(answers).toHaveLength(2), { timeout: 5000 });
    expect(answers[1]).toMatchObject({ ok: false, id: 'e2' });
    expect(receivedEvents.map((e) => e.id)).toEqual(['e1']);
    socket.terminate();
  });

  it('stopEventServer ends open requests and window links and frees the port', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${ownPort}/session`);
    const linkEnded = new Promise((resolve) => socket.on('close', resolve));
    await new Promise((resolve) => socket.on('open', resolve));
    setServing(true);
    setCommitBarrier(() => new Promise(() => {}));
    const request = fetch(`http://127.0.0.1:${ownPort}/lock`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getAuthToken()}` },
      body: JSON.stringify({ action: 'query', filePath: '/w/a.ts', agentId: 'agent-1' }),
    }).then(() => 'answered', () => 'ended');
    await wait(0);

    await stopEventServer();
    const next = net.createServer();
    await new Promise<void>((resolve, reject) => {
      next.once('error', reject);
      next.listen(ownPort, '127.0.0.1', resolve);
    });
    await new Promise((resolve) => next.close(resolve));
    expect(await request).toBe('ended');
    await linkEnded;
  });

  it('can start again at once, without the link and barrier of before', async () => {
    void stopEventServer();
    const samePort = await startEventServer({ onEvent: () => {} }, ownPort);
    expect(samePort).toBe(ownPort);
    expect(await open('/session')).toBe(503);
  });

  it('a stop during the start leaves the port free', async () => {
    await stopEventServer();
    const start = startEventServer({ onEvent: () => {} }, ownPort).then(() => 'started', () => 'stopped');
    await stopEventServer();
    expect(await start).toBe('stopped');
    await expect(fetch(`http://127.0.0.1:${ownPort}/`)).rejects.toThrow();
  });
});
