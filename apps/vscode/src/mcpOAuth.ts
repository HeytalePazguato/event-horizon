/**
 * MCP OAuth 2.1 module — implements the auth flows required by the MCP spec
 * (2025-06-18 revision): RFC 6749 token endpoint, RFC 8414 authorization
 * server metadata, RFC 7591 Dynamic Client Registration, RFC 9728 Protected
 * Resource metadata, RFC 7636 PKCE.
 *
 * Design: Event Horizon's server plays all three roles (resource server,
 * authorization server, DCR endpoint). It supports two grant flows:
 *
 *   - `authorization_code` (+ PKCE + refresh_token) — the default flow used
 *     by Claude Code, Cursor, VS Code, and every other standard MCP client.
 *     Clients are public: registration gives them no secret. The user allows
 *     each sign-in in the editor, and the code goes only to an address of this
 *     computer or of a supported app. See mcpClients.ts.
 *
 *   - `client_credentials` — for automation and CLI callers (curl, scripts)
 *     that already know the startup token and don't want to run a browser
 *     redirect dance.
 *
 * A program that cannot sign in uses a key that the user made for it.
 *
 * JWTs are HS256, signed with the startup token as HMAC key. Access tokens
 * live 1 hour, refresh tokens 30 days. They survive a restart, because the
 * startup token is part of the shared session.
 *
 * PKCE challenges and auth codes are held in-memory with short TTLs.
 */

import * as crypto from 'crypto';
import { signInPage } from './signInPage.js';

export const JWT_TTL_SECONDS = 3600;
export const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;
const AUTH_CODE_TTL_SECONDS = 60;
const AUTH_CODE_STORE_LIMIT = 256;
/** Grants for clients without a secret. */
const PUBLIC_GRANTS = ['authorization_code', 'refresh_token'];
const DEFAULT_NAME = 'Event Horizon MCP Client';
/** More would make the client ID too long. */
const MAX_REGISTERED_NAME = 60;
const MAX_CLIENT_ID = 512;
/** Starts the keys that the user makes for programs. */
export const KEY_PREFIX = 'eh_key_';
const JWT_HEADER = { alg: 'HS256', typ: 'JWT' };
const JWT_HEADER_B64 = base64UrlEncode(Buffer.from(JSON.stringify(JWT_HEADER)));

// ── Who may use the tools ──────────────────────────────────────────────────

export interface SignInRequest {
  clientId: string;
  /** What the program calls itself; '' if it did not say. */
  name: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}

/**
 * `denied`: the user has just refused or closed the question. `refused`: the
 * user refused this client earlier. `off`: the user wants no questions.
 */
export type SignInOutcome = 'allowed' | 'denied' | 'waiting' | 'late' | 'refused' | 'off' | 'busy';

export interface SignInResult {
  outcome: SignInOutcome;
  signInId: string;
  name: string;
  code: string;
}

/** Decides who gets tokens, and whose tokens and keys still count. */
export interface McpAccess {
  signIn(request: SignInRequest): Promise<SignInResult>;
  /** Uses up the permission for a sign-in. Returns the ID that its tokens carry, or null without a permission. */
  redeem(signInId: string): string | null;
  /** False if the user has removed the program. */
  use(programId: string): boolean;
  useKey(key: string): boolean;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(s: string): Buffer {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export interface JwtPayload {
  sub: string;
  iat: number;
  exp: number;
  iss: string;
  [key: string]: unknown;
}

export function signJwt(
  claims: { sub: string; iss: string; [key: string]: unknown },
  secret: string,
  ttlSeconds: number = JWT_TTL_SECONDS,
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPayload = {
    ...claims,
    sub: claims.sub,
    iss: claims.iss,
    iat: now,
    exp: now + ttlSeconds,
  };
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload)));
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest();
  const signatureB64 = base64UrlEncode(signature);
  return `${signingInput}.${signatureB64}`;
}

export interface JwtVerifyResult {
  valid: boolean;
  payload?: JwtPayload;
  reason?: string;
}

export function verifyJwt(token: string, secret: string): JwtVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed' };
  }
  const [headerB64, payloadB64, signatureB64] = parts;

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed_header' };
  }
  if (header.alg !== 'HS256') {
    return { valid: false, reason: 'unsupported_alg' };
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expected = crypto.createHmac('sha256', secret).update(signingInput).digest();
  let provided: Buffer;
  try {
    provided = base64UrlDecode(signatureB64);
  } catch {
    return { valid: false, reason: 'malformed_signature' };
  }
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    return { valid: false, reason: 'signature' };
  }

  let payload: JwtPayload;
  try {
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed_payload' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) {
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, payload };
}

// ── Workers that Event Horizon starts ──────────────────────────────────────

/** Not `Authorization`: Cursor's editor shares its MCP entry with the workers and signs in with that header. */
export const WORKER_HEADER = 'X-Event-Horizon-Worker';

const workerProof = (agentId: string, startupToken: string): string =>
  crypto.createHmac('sha256', startupToken).update(`mcp-worker\0${agentId}`).digest('base64url');

/** The key of one worker. It counts as long as the worker is in the list of the session. */
export function workerKey(agentId: string, startupToken: string): string {
  return `${agentId}.${workerProof(agentId, startupToken)}`;
}

/** The worker that a key belongs to, which may have ended. Null if the key is wrong. */
export function workerOfKey(key: unknown, startupToken: string): string | null {
  const [, agentId, proof] = typeof key === 'string' ? /^([\w-]+)\.([\w-]+)$/.exec(key) ?? [] : [];
  if (!agentId) return null;
  const expected = Buffer.from(workerProof(agentId, startupToken));
  const given = Buffer.from(proof);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? agentId : null;
}

/**
 * RFC 9728 Protected Resource Metadata document.
 * Served from `/.well-known/oauth-protected-resource`. Tells MCP clients where
 * to obtain access tokens and what bearer-presentation methods are accepted.
 */
export function buildProtectedResourceMetadata(issuer: string): object {
  return {
    resource: issuer,
    resource_name: 'Event Horizon',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp'],
    resource_documentation: 'https://github.com/HeytalePazguato/event-horizon',
    logo_uri: `${issuer}/logo.png`,
  };
}

/**
 * RFC 8414 Authorization Server Metadata document.
 * Served from `/.well-known/oauth-authorization-server`. Advertises all the
 * flow-relevant endpoints and supported grants.
 */
export function buildAuthorizationServerMetadata(issuer: string): object {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp'],
    service_documentation: 'https://github.com/HeytalePazguato/event-horizon/blob/master/docs/MCP_AUTH.md',
  };
}

export interface HandlerResult {
  status: number;
  response: object;
  /** Sent instead of `response`. */
  html?: string;
  headers?: Record<string, string>;
}

// ── In-memory auth-code store ──────────────────────────────────────────────
// Holds one-time codes issued by /oauth/authorize until the client exchanges
// them at /oauth/token. Short TTL, bounded size.

interface AuthCodeEntry {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  signInId: string;
  createdAt: number;
}

const authCodeStore = new Map<string, AuthCodeEntry>();

function sweepAuthCodes(): void {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [code, entry] of authCodeStore) {
    if (nowSec - entry.createdAt > AUTH_CODE_TTL_SECONDS) {
      authCodeStore.delete(code);
    }
  }
  // Cap size defensively
  while (authCodeStore.size > AUTH_CODE_STORE_LIMIT) {
    const firstKey = authCodeStore.keys().next().value;
    if (!firstKey) break;
    authCodeStore.delete(firstKey);
  }
}

function issueAuthCode(entry: Omit<AuthCodeEntry, 'createdAt'>): string {
  sweepAuthCodes();
  const code = base64UrlEncode(crypto.randomBytes(32));
  authCodeStore.set(code, { ...entry, createdAt: Math.floor(Date.now() / 1000) });
  return code;
}

function consumeAuthCode(code: string): AuthCodeEntry | null {
  sweepAuthCodes();
  const entry = authCodeStore.get(code);
  if (!entry) return null;
  authCodeStore.delete(code);
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - entry.createdAt > AUTH_CODE_TTL_SECONDS) return null;
  return entry;
}

/** @internal for tests only */
export function _clearAuthCodes(): void {
  authCodeStore.clear();
}

// ── PKCE (RFC 7636) ────────────────────────────────────────────────────────

/**
 * Only S256. With `plain` the address of a sign-in contains the verifier, and
 * other users can read addresses in the process list, so they could use the
 * code that the user allowed for somebody else.
 */
function verifyPkce(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const hashed = base64UrlEncode(crypto.createHash('sha256').update(verifier).digest());
  const a = Buffer.from(hashed);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Redirect addresses ─────────────────────────────────────────────────────

export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];
/** Websites that pass the code on to the editor. VS Code uses them in remote windows and as a fallback. */
const EDITOR_WEBSITES: readonly string[] = ['https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect'];
const REDIRECT_RULE = 'redirect_uri must be an http address on this computer or the address of a supported app';

/**
 * Codes go to a loopback address with any port, to Cursor's own handler
 * (`cursor://anysphere.cursor-mcp/oauth/callback`, with the name of the server
 * in the path in some versions), or to one of the two websites of VS Code.
 */
export function isAllowedRedirect(uri: string): boolean {
  if (EDITOR_WEBSITES.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === 'http:') return LOOPBACK_HOSTS.includes(u.hostname);
  return u.protocol === 'cursor:' && u.host === 'anysphere.cursor-mcp' && u.pathname.startsWith('/oauth/');
}

// ── DCR (RFC 7591) ─────────────────────────────────────────────────────────

/**
 * Dynamic Client Registration, open to everybody who reaches the port, so the
 * answer never contains a secret: every client is a public one, whatever it
 * asked for. Echoes back client metadata from the request so the strict Zod
 * validator in the MCP SDK accepts the response.
 *
 * Nothing is stored, so nobody can fill the storage and clients of earlier
 * versions stay valid. The client ID carries the name for the question to the
 * user. Everybody can make such an ID, as everybody can register any name.
 */
export function handleRegister(body: unknown): HandlerResult {
  const b = (body as Record<string, unknown>) ?? {};
  const rawRedirects = Array.isArray(b.redirect_uris) ? (b.redirect_uris as unknown[]) : [];
  // Cursor also sends an https address of its website. RFC 7591 allows to
  // register only a part, so this does not make the request fail.
  const redirectUris = rawRedirects.filter((u): u is string => typeof u === 'string' && isAllowedRedirect(u));
  if (rawRedirects.length > 0 && redirectUris.length === 0) {
    return { status: 400, response: { error: 'invalid_redirect_uri', error_description: REDIRECT_RULE } };
  }
  const grantTypes = Array.isArray(b.grant_types)
    ? (b.grant_types as unknown[]).filter((g): g is string => typeof g === 'string' && PUBLIC_GRANTS.includes(g))
    : PUBLIC_GRANTS;
  const responseTypes = Array.isArray(b.response_types)
    ? (b.response_types as unknown[]).filter((r): r is string => typeof r === 'string')
    : ['code'];
  const clientName =
    typeof b.client_name === 'string' ? b.client_name : DEFAULT_NAME;
  const scope = typeof b.scope === 'string' ? b.scope : 'mcp';

  const ownName = typeof b.client_name === 'string' ? [...b.client_name].slice(0, MAX_REGISTERED_NAME).join('') : '';
  const clientId = `eh-mcp-${crypto.randomBytes(8).toString('hex')}.${base64UrlEncode(Buffer.from(ownName))}`;
  const now = Math.floor(Date.now() / 1000);

  return {
    status: 201,
    response: {
      client_id: clientId,
      client_id_issued_at: now,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: 'none',
      client_name: clientName,
      scope,
    },
  };
}

function registeredName(clientId: string): string {
  const name = /^eh-mcp-[0-9a-f]{16}\.([\w-]*)$/.exec(clientId)?.[1];
  return name ? base64UrlDecode(name).toString('utf8') : '';
}

/** Registered by a version before the client ID had the name. */
const isOldClient = (clientId: unknown): boolean => typeof clientId === 'string' && /^eh-mcp-[0-9a-f]{16}$/.test(clientId);

// ── Authorization Endpoint ─────────────────────────────────────────────────

type AuthorizationRequest = Omit<AuthCodeEntry, 'createdAt' | 'signInId'> & { state: string };

function redirectTo(redirectUri: string, params: Record<string, string>): HandlerResult {
  const u = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value) u.searchParams.set(name, value);
  }
  return { status: 302, response: {}, headers: { Location: u.toString() } };
}

/** The checked request, or the answer that refuses it. */
function parseAuthorizationRequest(query: URLSearchParams): { request: AuthorizationRequest } | { refusal: HandlerResult } {
  const clientId = query.get('client_id') ?? '';
  const redirectUri = query.get('redirect_uri') ?? '';
  const state = query.get('state') ?? '';
  const codeChallenge = query.get('code_challenge') ?? '';
  const codeChallengeMethod = query.get('code_challenge_method');

  // First of all, because every other error is reported to this address.
  if (!isAllowedRedirect(redirectUri)) {
    return { refusal: { status: 400, response: { error: 'invalid_request', error_description: REDIRECT_RULE } } };
  }
  const refuse = (error: string, description: string) =>
    ({ refusal: redirectTo(redirectUri, { error, error_description: description, state }) });

  if (!clientId || clientId.length > MAX_CLIENT_ID) {
    return { refusal: { status: 400, response: { error: 'invalid_request', error_description: 'Missing or too long client_id' } } };
  }
  if (query.get('response_type') !== 'code') {
    return refuse('unsupported_response_type', 'Only response_type=code is supported');
  }
  if (!codeChallenge) {
    return refuse('invalid_request', 'PKCE code_challenge is required');
  }
  if (codeChallengeMethod !== 'S256') {
    return refuse('invalid_request', 'code_challenge_method must be S256');
  }
  return { request: { clientId, redirectUri, codeChallenge, scope: query.get('scope') ?? 'mcp', state } };
}

function grantAuthorization({ state, ...entry }: AuthorizationRequest, signInId: string): HandlerResult {
  return redirectTo(entry.redirectUri, { code: issueAuthCode({ ...entry, signInId }), state });
}

/**
 * RFC 6749 §3.1 Authorization Endpoint. A one-time code is made only after the
 * user has allowed this sign-in. Until then the browser shows a page that
 * sends the same request again.
 *
 * PKCE (RFC 7636) with S256 is required.
 */
export async function handleAuthorize(query: URLSearchParams, access: McpAccess): Promise<HandlerResult> {
  const checked = parseAuthorizationRequest(query);
  if ('refusal' in checked) return checked.refusal;
  const { request } = checked;
  const result = await access.signIn({ ...request, name: registeredName(request.clientId) });
  const { outcome } = result;
  if (outcome === 'allowed') return grantAuthorization(request, result.signInId);
  if (outcome === 'denied') {
    return redirectTo(request.redirectUri, { error: 'access_denied', error_description: 'The user did not allow this program', state: request.state });
  }
  return { response: {}, ...signInPage({ ...result, outcome }) };
}

// ── Token Endpoint ─────────────────────────────────────────────────────────

/**
 * RFC 6749 §3.2 Token Endpoint.
 * Supports three grant types:
 *   - authorization_code (+ PKCE) — the default for Claude Code / Cursor / VS Code
 *   - refresh_token                — refresh a previously-issued access token
 *   - client_credentials           — CLI/automation flow bypassing the browser dance
 */
export function handleToken(
  body: unknown,
  startupToken: string,
  issuer: string,
  access: McpAccess,
): HandlerResult {
  const b = (body as Record<string, unknown>) ?? {};
  const grantType = typeof b.grant_type === 'string' ? b.grant_type : '';

  if (grantType === 'authorization_code') {
    return handleAuthorizationCodeGrant(b, startupToken, issuer, access);
  }
  if (grantType === 'refresh_token') {
    return handleRefreshTokenGrant(b, startupToken, issuer, access);
  }
  if (grantType === 'client_credentials') {
    return handleClientCredentialsGrant(b, startupToken, issuer);
  }
  return {
    status: 400,
    response: {
      error: 'unsupported_grant_type',
      error_description: 'Supported grants: authorization_code, refresh_token, client_credentials',
    },
  };
}

function handleAuthorizationCodeGrant(
  b: Record<string, unknown>,
  startupToken: string,
  issuer: string,
  access: McpAccess,
): HandlerResult {
  const code = typeof b.code === 'string' ? b.code : '';
  const redirectUri = typeof b.redirect_uri === 'string' ? b.redirect_uri : '';
  const clientId = typeof b.client_id === 'string' ? b.client_id : '';
  const codeVerifier = typeof b.code_verifier === 'string' ? b.code_verifier : '';

  if (!code || !redirectUri || !clientId) {
    return {
      status: 400,
      response: { error: 'invalid_request', error_description: 'Missing code, redirect_uri, or client_id' },
    };
  }

  const entry = consumeAuthCode(code);
  if (!entry) {
    return { status: 400, response: { error: 'invalid_grant', error_description: 'Invalid or expired code' } };
  }
  if (entry.clientId !== clientId) {
    return { status: 400, response: { error: 'invalid_grant', error_description: 'client_id mismatch' } };
  }
  if (entry.redirectUri !== redirectUri) {
    return { status: 400, response: { error: 'invalid_grant', error_description: 'redirect_uri mismatch' } };
  }
  if (!verifyPkce(codeVerifier, entry.codeChallenge)) {
    return { status: 400, response: { error: 'invalid_grant', error_description: 'PKCE verification failed' } };
  }

  const programId = access.redeem(entry.signInId);
  if (!programId) {
    return { status: 400, response: { error: 'invalid_grant', error_description: 'The permission for this sign-in was already used' } };
  }
  return issueTokenPair(clientId, programId, entry.scope, startupToken, issuer);
}

function handleRefreshTokenGrant(
  b: Record<string, unknown>,
  startupToken: string,
  issuer: string,
  access: McpAccess,
): HandlerResult {
  const refreshToken = typeof b.refresh_token === 'string' ? b.refresh_token : '';
  if (!refreshToken) {
    return { status: 400, response: { error: 'invalid_request', error_description: 'Missing refresh_token' } };
  }
  const verified = verifyJwt(refreshToken, startupToken);
  const programId = verified.payload?.program;
  if (!verified.valid || !verified.payload || verified.payload.token_use !== 'refresh'
    || typeof programId !== 'string' || !access.use(programId)) {
    // `invalid_client` makes a program register again, and the new ID has its name for the question.
    return isOldClient(b.client_id)
      ? { status: 401, response: { error: 'invalid_client', error_description: 'Register again' } }
      : { status: 400, response: { error: 'invalid_grant', error_description: 'Invalid, expired or removed refresh_token' } };
  }
  const clientId = typeof verified.payload.sub === 'string' ? verified.payload.sub : '';
  const scope = typeof verified.payload.scope === 'string' ? verified.payload.scope : 'mcp';
  return issueTokenPair(clientId, programId, scope, startupToken, issuer);
}

function handleClientCredentialsGrant(
  b: Record<string, unknown>,
  startupToken: string,
  issuer: string,
): HandlerResult {
  const clientId = typeof b.client_id === 'string' ? b.client_id : '';
  const clientSecret = typeof b.client_secret === 'string' ? b.client_secret : '';

  if (!clientId) {
    return { status: 400, response: { error: 'invalid_request', error_description: 'Missing client_id' } };
  }

  const secretBuf = Buffer.from(clientSecret);
  const expectedBuf = Buffer.from(startupToken);
  const matches =
    secretBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(secretBuf, expectedBuf);
  if (!matches) {
    return { status: 401, response: { error: 'invalid_client', error_description: 'Invalid client_secret' } };
  }

  const accessToken = signJwt(
    { sub: clientId, iss: issuer, scope: 'mcp' },
    startupToken,
    JWT_TTL_SECONDS,
  );
  return {
    status: 200,
    response: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: JWT_TTL_SECONDS,
      scope: 'mcp',
    },
  };
}

function issueTokenPair(
  clientId: string,
  program: string,
  scope: string,
  startupToken: string,
  issuer: string,
): HandlerResult {
  const accessToken = signJwt(
    { sub: clientId, iss: issuer, scope, program, token_use: 'access' },
    startupToken,
    JWT_TTL_SECONDS,
  );
  const refreshToken = signJwt(
    { sub: clientId, iss: issuer, scope, program, token_use: 'refresh' },
    startupToken,
    REFRESH_TTL_SECONDS,
  );
  return {
    status: 200,
    response: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: JWT_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    },
  };
}

/**
 * Validate the `Authorization: Bearer <token or key>` header of an MCP request.
 * Called by the `/mcp` route handler.
 */
export function validateAccessToken(
  authorizationHeader: string | undefined,
  startupToken: string,
  access: McpAccess,
): { valid: boolean; reason?: string; payload?: JwtPayload } {
  if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
    return { valid: false, reason: 'missing_bearer' };
  }
  const token = authorizationHeader.slice(7).trim();
  if (!token) {
    return { valid: false, reason: 'empty_token' };
  }
  if (token.startsWith(KEY_PREFIX)) {
    return access.useKey(token) ? { valid: true } : { valid: false, reason: 'unknown_key' };
  }
  const result = verifyJwt(token, startupToken);
  if (!result.valid || !result.payload) return result;
  const { token_use: use, program } = result.payload;
  // Lives 30 days and is only for the token endpoint.
  if (use === 'refresh') return { valid: false, reason: 'refresh_token' };
  // Only a caller that knows the startup token gets one without a use, from client_credentials.
  if (use === undefined || (typeof program === 'string' && access.use(program))) return result;
  return { valid: false, reason: 'removed' };
}
