import { createHash } from 'crypto';
import { beforeEach, describe, it, expect } from 'vitest';
import {
  signJwt,
  verifyJwt,
  buildProtectedResourceMetadata,
  buildAuthorizationServerMetadata,
  handleRegister,
  handleAuthorize,
  handleToken,
  isAllowedRedirect,
  type McpAccess,
  type SignInRequest,
  validateAccessToken,
  JWT_TTL_SECONDS,
} from '../mcpOAuth.js';

const SECRET = 'test-startup-token-abcdef012345';
const ISSUER = 'http://127.0.0.1:28765';

/** The challenge of the verifier `v`. */
const CHALLENGE = createHash('sha256').update('v').digest('base64url');

/** A user who allows every sign-in. The real decisions are tested in mcpClients.test.ts. */
let asked: SignInRequest[];
let permissions: Set<string>;
let programs: Set<string>;
const access: McpAccess = {
  signIn: async (request) => {
    asked.push(request);
    const signInId = `sign-in-${asked.length}`;
    permissions.add(signInId);
    return { outcome: 'allowed', signInId, name: request.name, code: 'ABCD' };
  },
  redeem: (id) => {
    if (!permissions.delete(id)) return null;
    programs.add(`program-${id}`);
    return `program-${id}`;
  },
  use: (id) => programs.has(id),
  useKey: (key) => key === 'eh_key_good',
};
beforeEach(() => {
  asked = [];
  permissions = new Set();
  programs = new Set();
});

describe('mcpOAuth — JWT', () => {
  it('round-trips sign → verify with the correct secret', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER }, SECRET);
    const result = verifyJwt(token, SECRET);
    expect(result.valid).toBe(true);
    expect(result.payload?.sub).toBe('client-1');
    expect(result.payload?.iss).toBe(ISSUER);
    expect(typeof result.payload?.exp).toBe('number');
  });

  it('rejects a token signed with a different secret', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER }, SECRET);
    const result = verifyJwt(token, 'different-secret');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('signature');
  });

  it('rejects an expired token', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER }, SECRET, -10);
    const result = verifyJwt(token, SECRET);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('expired');
  });

  it('rejects a tampered payload', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER }, SECRET);
    const [h, _p, s] = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ sub: 'attacker', iss: ISSUER, exp: 9999999999 }))
      .toString('base64')
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const tampered = `${h}.${tamperedPayload}.${s}`;
    const result = verifyJwt(tampered, SECRET);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('signature');
  });

  it('rejects a malformed token', () => {
    expect(verifyJwt('not-a-jwt', SECRET).valid).toBe(false);
    expect(verifyJwt('only.two', SECRET).valid).toBe(false);
    expect(verifyJwt('', SECRET).valid).toBe(false);
  });
});

describe('mcpOAuth — metadata documents', () => {
  it('protected-resource doc declares header-only bearer and self as auth server', () => {
    const doc = buildProtectedResourceMetadata(ISSUER) as Record<string, unknown>;
    expect(doc.resource).toBe(ISSUER);
    expect(doc.resource_name).toBe('Event Horizon');
    expect(doc.authorization_servers).toEqual([ISSUER]);
    expect(doc.bearer_methods_supported).toEqual(['header']);
    expect((doc.bearer_methods_supported as string[]).includes('query')).toBe(false);
    expect(doc.logo_uri).toBe(`${ISSUER}/logo.png`);
  });

  it('authorization-server doc advertises all grants + endpoints + PKCE methods', () => {
    const doc = buildAuthorizationServerMetadata(ISSUER) as Record<string, unknown>;
    expect(doc.issuer).toBe(ISSUER);
    expect(doc.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`);
    expect(doc.token_endpoint).toBe(`${ISSUER}/oauth/token`);
    expect(doc.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
    expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token', 'client_credentials']);
    expect(doc.response_types_supported).toEqual(['code']);
    expect(doc.code_challenge_methods_supported).toEqual(['S256']);
  });
});

describe('mcpOAuth — Dynamic Client Registration', () => {
  it('registers a public client without a secret', () => {
    const result = handleRegister({ token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token', 'client_credentials'] });
    expect(result.status).toBe(201);
    const r = result.response as Record<string, unknown>;
    expect(typeof r.client_id).toBe('string');
    expect((r.client_id as string).startsWith('eh-mcp-')).toBe(true);
    expect(r).not.toHaveProperty('client_secret');
    expect(r.token_endpoint_auth_method).toBe('none');
    expect(r.grant_types).toEqual(['authorization_code', 'refresh_token']);
    expect(r.response_types).toEqual(['code']);
    expect(r.redirect_uris).toEqual([]);
  });

  it('echoes back redirect_uris and metadata the client sent in DCR request', () => {
    const result = handleRegister({
      redirect_uris: ['http://localhost:7777/callback'],
      client_name: 'My MCP Client',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    });
    expect(result.status).toBe(201);
    const r = result.response as Record<string, unknown>;
    expect(r.redirect_uris).toEqual(['http://localhost:7777/callback']);
    expect(r.client_name).toBe('My MCP Client');
    expect(r.grant_types).toEqual(['authorization_code', 'refresh_token']);
    expect(r.token_endpoint_auth_method).toBe('none');
  });
});

describe('mcpOAuth — redirect addresses', () => {
  // As sent by VS Code 1.151, Cursor 3.17, OpenCode 1.19, Copilot CLI 1.0 and Claude Code.
  it.each([
    'http://127.0.0.1/', 'http://127.0.0.1:33418/', 'http://localhost:8787/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback', 'cursor://anysphere.cursor-mcp/oauth/user-event-horizon/callback',
    'http://127.0.0.1:19876/mcp/oauth/callback', 'http://127.0.0.1:50123/', 'http://localhost:3118/callback',
    'http://[::1]:5000/cb', 'https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect',
  ])('allows %s', (uri) => {
    expect(isAllowedRedirect(uri)).toBe(true);
  });

  it.each([
    '', 'abc', 'http://evil.example/cb', 'https://evil.example/cb', 'http://localhost.evil.example/cb',
    'http://localhost:1@evil.example/cb', 'http://user@localhost:1/cb', 'http://localhost:1/cb#x',
    'https://vscode.dev/redirect/', 'https://vscode.dev/redirect?x=1', 'https://vscode.dev/redirect#x', 'https://vscode.dev/redirect/../x',
    'https://vscode.dev/', 'https://evil.vscode.dev/redirect', 'https://vscode.dev.evil.example/redirect', 'https://vscode.dev@evil.example/redirect',
    'http://vscode.dev/redirect', 'https://VSCODE.dev/redirect', 'https://vscode.dev:8443/redirect',
    'cursor://evil.extension/oauth/callback', 'cursor://anysphere.cursor-mcp/other', 'javascript:alert(1)', 'file:///etc/passwd',
  ])('refuses %j and sends nobody there', async (uri) => {
    const result = await handleAuthorize(new URLSearchParams({
      response_type: 'code', client_id: 'c', redirect_uri: uri, code_challenge: CHALLENGE, code_challenge_method: 'S256',
    }), access);
    expect(result.status).toBe(400);
    expect(result.headers).toBeUndefined();
    expect(handleRegister({ redirect_uris: [uri] })).toMatchObject({ status: 400, response: { error: 'invalid_redirect_uri' } });
  });

  it('registers all addresses that VS Code sends, and leaves out foreign ones', () => {
    const fromVsCode = ['https://insiders.vscode.dev/redirect', 'https://vscode.dev/redirect', 'http://127.0.0.1/', 'http://127.0.0.1:33418/'];
    const result = handleRegister({ redirect_uris: [...fromVsCode, 'https://evil.example/cb'] });
    expect(result.status).toBe(201);
    expect((result.response as { redirect_uris: string[] }).redirect_uris).toEqual(fromVsCode);
  });
});

describe('mcpOAuth — clients registered by an earlier version', () => {
  // Their secret is the startup token of that version, which may have been replaced since.
  const old = { client_id: 'eh-mcp-0123456789abcdef', client_secret: 'token-of-an-earlier-version' };

  it('can authorize with their client_id and the secret they got, without a name', async () => {
    const redirect_uri = 'http://127.0.0.1:33418/';
    const answer = await handleAuthorize(new URLSearchParams({
      response_type: 'code', client_id: old.client_id, redirect_uri, code_challenge: CHALLENGE, code_challenge_method: 'S256',
    }), access);
    const code = new URL(answer.headers!.Location).searchParams.get('code');
    const result = handleToken({ ...old, grant_type: 'authorization_code', code, redirect_uri, code_verifier: 'v' }, SECRET, ISSUER, access);
    expect(result.status).toBe(200);
    expect(asked[0].name).toBe('');
  });

  it('can refresh their token', () => {
    programs.add('p');
    const refresh_token = signJwt({ sub: old.client_id, iss: ISSUER, scope: 'mcp', token_use: 'refresh', program: 'p' }, SECRET);
    const result = handleToken({ ...old, grant_type: 'refresh_token', refresh_token }, SECRET, ISSUER, access);
    expect(result.status).toBe(200);
    const { access_token } = result.response as { access_token: string };
    expect(validateAccessToken(`Bearer ${access_token}`, SECRET, access).valid).toBe(true);
  });

  it('are told to register again when the startup token was replaced, so that the question has their name', () => {
    const refresh_token = signJwt({ sub: old.client_id, iss: ISSUER, scope: 'mcp', token_use: 'refresh' }, old.client_secret);
    expect(handleToken({ ...old, grant_type: 'refresh_token', refresh_token }, SECRET, ISSUER, access))
      .toMatchObject({ status: 401, response: { error: 'invalid_client' } });
  });

  it('cannot use tokens that were made without asking', () => {
    const claims = { sub: old.client_id, iss: ISSUER, scope: 'mcp' };
    const token = signJwt({ ...claims, token_use: 'access' }, SECRET);
    expect(validateAccessToken(`Bearer ${token}`, SECRET, access)).toMatchObject({ valid: false, reason: 'removed' });
    const refresh_token = signJwt({ ...claims, token_use: 'refresh' }, SECRET);
    expect(handleToken({ ...old, grant_type: 'refresh_token', refresh_token }, SECRET, ISSUER, access).status).toBe(401);
  });
});

describe('mcpOAuth — token endpoint', () => {
  it('mints a JWT on client_credentials grant with correct secret', () => {
    const result = handleToken(
      { grant_type: 'client_credentials', client_id: 'client-1', client_secret: SECRET },
      SECRET,
      ISSUER,
      access,
    );
    expect(result.status).toBe(200);
    const r = result.response as Record<string, unknown>;
    expect(typeof r.access_token).toBe('string');
    expect(r.token_type).toBe('Bearer');
    expect(r.expires_in).toBe(JWT_TTL_SECONDS);

    const verified = verifyJwt(r.access_token as string, SECRET);
    expect(verified.valid).toBe(true);
    expect(verified.payload?.sub).toBe('client-1');
  });

  it('rejects an incorrect client_secret with invalid_client', () => {
    const result = handleToken(
      { grant_type: 'client_credentials', client_id: 'client-1', client_secret: 'wrong' },
      SECRET,
      ISSUER,
      access,
    );
    expect(result.status).toBe(401);
    expect((result.response as { error: string }).error).toBe('invalid_client');
  });

  it('rejects an unsupported grant type', () => {
    const result = handleToken(
      { grant_type: 'password', username: 'a', password: 'b' },
      SECRET,
      ISSUER,
      access,
    );
    expect(result.status).toBe(400);
    expect((result.response as { error: string }).error).toBe('unsupported_grant_type');
  });

  it('rejects a client_credentials request missing client_id', () => {
    const result = handleToken(
      { grant_type: 'client_credentials', client_secret: SECRET },
      SECRET,
      ISSUER,
      access,
    );
    expect(result.status).toBe(400);
    expect((result.response as { error: string }).error).toBe('invalid_request');
  });
});

describe('mcpOAuth — authorization_code + PKCE flow (S256)', () => {
  it('issues an auth code on /authorize and exchanges it for tokens', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    // S256: challenge = base64url(sha256(verifier))
    const crypto = await import('crypto');
    const verifier = 'test-verifier-0123456789abcdef0123456789abcdef0123456789';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64')
      .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'test-client',
      redirect_uri: 'http://localhost:1234/cb',
      state: 'xyz',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp',
    });
    const authResult = await handleAuthorize(query, access);
    expect(authResult.status).toBe(302);
    expect(authResult.headers?.Location).toBeTruthy();
    const location = new URL(authResult.headers!.Location);
    expect(location.searchParams.get('state')).toBe('xyz');
    const code = location.searchParams.get('code');
    expect(typeof code).toBe('string');

    // Exchange the code for tokens
    const tokenResult = handleToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost:1234/cb',
      client_id: 'test-client',
      code_verifier: verifier,
    }, SECRET, ISSUER, access);
    expect(tokenResult.status).toBe(200);
    const r = tokenResult.response as Record<string, unknown>;
    expect(typeof r.access_token).toBe('string');
    expect(typeof r.refresh_token).toBe('string');
    expect(r.token_type).toBe('Bearer');
  });

  it('rejects PKCE verification failure', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'c',
      redirect_uri: 'http://localhost:1/cb',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const authResult = await handleAuthorize(query, access);
    const code = new URL(authResult.headers!.Location).searchParams.get('code')!;

    const tokenResult = handleToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost:1/cb',
      client_id: 'c',
      code_verifier: 'wrong-value',
    }, SECRET, ISSUER, access);
    expect(tokenResult.status).toBe(400);
    expect((tokenResult.response as { error: string }).error).toBe('invalid_grant');
  });

  it('rejects reuse of a consumed auth code', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'c',
      redirect_uri: 'http://localhost:1/cb',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const code = new URL((await handleAuthorize(query, access)).headers!.Location).searchParams.get('code')!;

    const good = handleToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost:1/cb',
      client_id: 'c',
      code_verifier: 'v',
    }, SECRET, ISSUER, access);
    expect(good.status).toBe(200);

    const replay = handleToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost:1/cb',
      client_id: 'c',
      code_verifier: 'v',
    }, SECRET, ISSUER, access);
    expect(replay.status).toBe(400);
    expect((replay.response as { error: string }).error).toBe('invalid_grant');
  });

  it('redirects with error on unsupported response_type (not code)', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    const query = new URLSearchParams({
      response_type: 'token',
      client_id: 'c',
      redirect_uri: 'http://localhost:1/cb',
      state: 'abc',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const result = await handleAuthorize(query, access);
    expect(result.status).toBe(302);
    const u = new URL(result.headers!.Location);
    expect(u.searchParams.get('error')).toBe('unsupported_response_type');
    expect(u.searchParams.get('state')).toBe('abc');
  });

  it.each(['plain', ''])('refuses the PKCE method %j, which would show the verifier in the address', async (method) => {
    const query = new URLSearchParams({
      response_type: 'code', client_id: 'c', redirect_uri: 'http://localhost:1/cb', code_challenge: 'v',
      ...(method && { code_challenge_method: method }),
    });
    const { headers } = await handleAuthorize(query, access);
    expect(new URL(headers!.Location).searchParams.get('error')).toBe('invalid_request');
    expect(asked).toEqual([]);
  });

  it('rejects /authorize without PKCE code_challenge', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'c',
      redirect_uri: 'http://localhost:1/cb',
    });
    const result = await handleAuthorize(query, access);
    expect(result.status).toBe(302);
    expect(new URL(result.headers!.Location).searchParams.get('error')).toBe('invalid_request');
  });
});

describe('mcpOAuth — refresh_token flow', () => {
  it('refreshes an access token using a valid refresh_token', async () => {
    const { _clearAuthCodes } = await import('../mcpOAuth.js');
    _clearAuthCodes();
    // First run the auth flow to get a refresh token.
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'c',
      redirect_uri: 'http://localhost:1/cb',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });
    const code = new URL((await handleAuthorize(query, access)).headers!.Location).searchParams.get('code')!;
    const tok = handleToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost:1/cb',
      client_id: 'c',
      code_verifier: 'v',
    }, SECRET, ISSUER, access);
    const refreshToken = (tok.response as { refresh_token: string }).refresh_token;

    // Now exchange the refresh token for a new access token.
    const refreshed = handleToken({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }, SECRET, ISSUER, access);
    expect(refreshed.status).toBe(200);
    expect(typeof (refreshed.response as { access_token: string }).access_token).toBe('string');
  });

  it('rejects an access token presented as a refresh_token', async () => {
    const accessToken = signJwt({ sub: 'c', iss: ISSUER, token_use: 'access' }, SECRET);
    const result = handleToken({
      grant_type: 'refresh_token',
      refresh_token: accessToken,
    }, SECRET, ISSUER, access);
    expect(result.status).toBe(400);
    expect((result.response as { error: string }).error).toBe('invalid_grant');
  });
});

describe('mcpOAuth — validateAccessToken', () => {
  it('accepts a valid Bearer header', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER }, SECRET);
    const result = validateAccessToken(`Bearer ${token}`, SECRET, access);
    expect(result.valid).toBe(true);
    expect(result.payload?.sub).toBe('client-1');
  });

  it('rejects a missing header', () => {
    const result = validateAccessToken(undefined, SECRET, access);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('missing_bearer');
  });

  it('rejects a non-Bearer scheme', () => {
    const result = validateAccessToken('Basic dXNlcjpwYXNz', SECRET, access);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('missing_bearer');
  });

  it('rejects a refresh token', () => {
    const token = signJwt({ sub: 'client-1', iss: ISSUER, token_use: 'refresh' }, SECRET);
    expect(validateAccessToken(`Bearer ${token}`, SECRET, access)).toEqual({ valid: false, reason: 'refresh_token' });
  });

  it('rejects an empty Bearer value', () => {
    const result = validateAccessToken('Bearer ', SECRET, access);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('empty_token');
  });

  it('accepts a key that the user made, and no other', () => {
    expect(validateAccessToken('Bearer eh_key_good', SECRET, access).valid).toBe(true);
    expect(validateAccessToken('Bearer eh_key_bad', SECRET, access)).toMatchObject({ valid: false, reason: 'unknown_key' });
  });
});

describe('mcpOAuth — the decision of the user', () => {
  const query = (client_id = 'c') => new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: 'http://localhost:1/cb', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's',
  });

  it('is asked for with the registered name', async () => {
    const { client_id } = handleRegister({ client_name: 'Claude Code \u{1F680}' }).response as { client_id: string };
    await handleAuthorize(query(client_id), access);
    expect(asked[0]).toMatchObject({ clientId: client_id, name: 'Claude Code \u{1F680}', redirectUri: 'http://localhost:1/cb' });
  });

  it('never makes a code without a permission', async () => {
    for (const outcome of ['denied', 'waiting', 'late', 'refused', 'off', 'busy'] as const) {
      const result = await handleAuthorize(query(), {
        ...access, signIn: async () => ({ outcome, signInId: 'x', name: '<b>"Evil"</b>', code: 'K7QM' }),
      });
      expect(JSON.stringify(result)).not.toMatch(/[?&]code=/);
      if (outcome === 'denied') {
        expect(Object.fromEntries(new URL(result.headers!.Location).searchParams)).toMatchObject({ error: 'access_denied', state: 's' });
        continue;
      }
      expect(result.headers).not.toHaveProperty('Location');
      expect(result.html).toContain('&#60;b&#62;');
      expect(result.html).not.toContain('<b>');
      expect(result.html!.includes('K7QM')).toBe(outcome === 'waiting');
      expect(result.html!.includes('http-equiv="refresh"')).toBe(outcome === 'waiting');
    }
  });

  it('counts for one exchange, also when the address was opened twice', async () => {
    const allowedOnce: McpAccess = { ...access, signIn: async () => ({ outcome: 'allowed', signInId: 'one', name: '', code: '' }) };
    permissions.add('one');
    const exchange = async () => {
      const code = new URL((await handleAuthorize(query(), allowedOnce)).headers!.Location).searchParams.get('code');
      return handleToken({ grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:1/cb', client_id: 'c', code_verifier: 'v' }, SECRET, ISSUER, access);
    };
    expect((await exchange()).status).toBe(200);
    expect(await exchange()).toMatchObject({ status: 400, response: { error: 'invalid_grant' } });
  });
});
