// T01 regression suite (written tests-first):
// Full method, auth, origin, CORS, spoofed-proxy, Docker-access, session/CSRF,
// PATCH, legacy & /api/v1/* alias parity, debug-route gating, deployment profile,
// and log redaction matrix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startServer, registerModule, moduleRegistry } from '../server.mjs';
import {
  evaluateRequestAuth,
  getClientIp,
  mintSession,
  validateStartupConfig,
  parseTrustedProxies,
} from '../http/security.ts';
import { redactSensitive } from '../observability/logger.mjs';

const API_TOKEN = 't01-scoped-machine-token-9f3a8c';
const prevEnv = {
  TERMINAL_API_TOKEN: process.env.TERMINAL_API_TOKEN,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  ENABLE_DEBUG_ROUTES: process.env.ENABLE_DEBUG_ROUTES,
  TERMINAL_PROFILE: process.env.TERMINAL_PROFILE,
  TRUSTED_PROXIES: process.env.TRUSTED_PROXIES,
};

process.env.TERMINAL_API_TOKEN = API_TOKEN;
process.env.ALLOWED_ORIGINS = 'https://trusted.example.com';
delete process.env.ENABLE_DEBUG_ROUTES;
process.env.TERMINAL_PROFILE = 'local';
delete process.env.TRUSTED_PROXIES;

const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;

// Register a test module with GET and PATCH routes to verify unified registry,
// PATCH support, 405+Allow, and private CORS/auth defaults.
registerModule({
  name: 't01-mod',
  markers: false,
  routes: [
    {
      method: 'GET',
      path: '/api/modules/t01-mod/items',
      handler(_url: URL, _req: IncomingMessage, res: ServerResponse) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, method: 'GET' }));
        return true;
      },
    },
    {
      method: 'PATCH',
      path: '/api/modules/t01-mod/items',
      handler(_url: URL, _req: IncomingMessage, res: ServerResponse) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, method: 'PATCH' }));
        return true;
      },
    },
  ],
});

test.after(() => {
  moduleRegistry.clear();
  server.close();
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function parseCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  assert.match(setCookieHeader, /HttpOnly/i, 'Session cookie must be HttpOnly');
  assert.match(setCookieHeader, /SameSite=Lax/i, 'Session cookie must set SameSite=Lax');
  return setCookieHeader.split(';')[0];
}

test('T01 method matrix + 405 with accurate Allow header across legacy /api/* and /api/v1/*', async () => {
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}` };

  const matrix: Array<{
    path: string;
    allowed: string[];
    disallowed: string[];
    expectAllowIncludes: string[];
  }> = [
    {
      path: '/api/health',
      allowed: ['GET'],
      disallowed: ['POST', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['GET', 'OPTIONS'],
    },
    {
      path: '/api/v1/health',
      allowed: ['GET'],
      disallowed: ['POST', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['GET', 'OPTIONS'],
    },
    {
      path: '/api/ai/providers',
      allowed: ['GET'],
      disallowed: ['POST', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['GET', 'OPTIONS'],
    },
    {
      path: '/api/v1/ai/providers',
      allowed: ['GET'],
      disallowed: ['POST', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['GET', 'OPTIONS'],
    },
    {
      path: '/api/moomoo-oauth/logout',
      allowed: ['POST'],
      disallowed: ['GET', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['POST', 'OPTIONS'],
    },
    {
      path: '/api/v1/moomoo-oauth/logout',
      allowed: ['POST'],
      disallowed: ['GET', 'PUT', 'PATCH', 'DELETE'],
      expectAllowIncludes: ['POST', 'OPTIONS'],
    },
    {
      path: '/api/ai/key',
      allowed: ['PUT', 'DELETE'],
      disallowed: ['GET', 'POST', 'PATCH'],
      expectAllowIncludes: ['PUT', 'DELETE', 'OPTIONS'],
    },
    {
      path: '/api/v1/ai/key',
      allowed: ['PUT', 'DELETE'],
      disallowed: ['GET', 'POST', 'PATCH'],
      expectAllowIncludes: ['PUT', 'DELETE', 'OPTIONS'],
    },
    {
      path: '/api/modules/t01-mod/items',
      allowed: ['GET', 'PATCH'],
      disallowed: ['POST', 'PUT', 'DELETE'],
      expectAllowIncludes: ['GET', 'PATCH', 'OPTIONS'],
    },
    {
      path: '/api/v1/modules/t01-mod/items',
      allowed: ['GET', 'PATCH'],
      disallowed: ['POST', 'PUT', 'DELETE'],
      expectAllowIncludes: ['GET', 'PATCH', 'OPTIONS'],
    },
  ];

  for (const row of matrix) {
    for (const method of row.disallowed) {
      const r = await fetch(`${base}${row.path}`, { method, headers: authHeaders });
      assert.equal(r.status, 405, `${method} ${row.path} must return 405, got ${r.status}`);
      const allow = r.headers.get('allow') || '';
      for (const expectedMethod of row.expectAllowIncludes) {
        assert.ok(
          allow.split(',').map((s) => s.trim()).includes(expectedMethod),
          `${method} ${row.path} Allow header "${allow}" must include ${expectedMethod}`,
        );
      }
    }

    const opt = await fetch(`${base}${row.path}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://trusted.example.com' },
    });
    assert.equal(opt.status, 204, `OPTIONS ${row.path} must return 204`);
    const acam = opt.headers.get('access-control-allow-methods') || '';
    for (const m of row.allowed) {
      assert.ok(
        acam.split(',').map((s) => s.trim()).includes(m),
        `OPTIONS ${row.path} ACAM "${acam}" must include ${m}`,
      );
    }
  }
});

test('T01 auth matrix: private reads, mutations, and module routes deny missing/invalid auth even on loopback or allowed origin', async () => {
  const privateTargets = [
    { method: 'GET', path: '/api/ai/providers' },
    { method: 'GET', path: '/api/v1/ai/providers' },
    { method: 'GET', path: '/api/moomoo-oauth/status' },
    { method: 'GET', path: '/api/v1/moomoo-oauth/status' },
    { method: 'POST', path: '/api/moomoo-oauth/logout' },
    { method: 'POST', path: '/api/v1/moomoo-oauth/logout' },
    { method: 'GET', path: '/api/modules/t01-mod/items' },
    { method: 'GET', path: '/api/v1/modules/t01-mod/items' },
    { method: 'PATCH', path: '/api/modules/t01-mod/items' },
    { method: 'PATCH', path: '/api/v1/modules/t01-mod/items' },
  ];

  for (const t of privateTargets) {
    // 1. No auth on loopback — CORS is NOT an access control, loopback is NOT admin
    const noAuth = await fetch(`${base}${t.path}`, {
      method: t.method,
      headers: { Origin: 'https://trusted.example.com' },
    });
    assert.equal(noAuth.status, 401, `${t.method} ${t.path} without auth must return 401, got ${noAuth.status}`);

    // 2. Invalid Bearer token
    const badAuth = await fetch(`${base}${t.path}`, {
      method: t.method,
      headers: {
        Origin: 'https://trusted.example.com',
        Authorization: 'Bearer wrong-token',
      },
    });
    assert.equal(badAuth.status, 401, `${t.method} ${t.path} with wrong token must return 401`);

    // 3. Valid Bearer token succeeds
    const goodAuth = await fetch(`${base}${t.path}`, {
      method: t.method,
      headers: {
        Origin: 'https://trusted.example.com',
        Authorization: `Bearer ${API_TOKEN}`,
      },
    });
    assert.equal(goodAuth.status, 200, `${t.method} ${t.path} with valid Bearer token must return 200, got ${goodAuth.status}`);
    // Private/module routes MUST NEVER emit wildcard CORS `*`
    assert.notEqual(goodAuth.headers.get('access-control-allow-origin'), '*');
    assert.equal(goodAuth.headers.get('access-control-allow-origin'), 'https://trusted.example.com');
  }
});

test('T01 foreign origins rejected on private mutations and never receive wildcard CORS on module/private routes', async () => {
  const routes = [
    { method: 'GET', path: '/api/modules/t01-mod/items', expectStatus: 200 },
    { method: 'GET', path: '/api/v1/modules/t01-mod/items', expectStatus: 200 },
    { method: 'PATCH', path: '/api/modules/t01-mod/items', expectStatus: 403 },
    { method: 'PATCH', path: '/api/v1/modules/t01-mod/items', expectStatus: 403 },
    { method: 'POST', path: '/api/moomoo-oauth/logout', expectStatus: 403 },
    { method: 'POST', path: '/api/v1/moomoo-oauth/logout', expectStatus: 403 },
    { method: 'POST', path: '/api/ai/chat', expectStatus: 403 },
    { method: 'POST', path: '/api/v1/ai/chat', expectStatus: 403 },
  ];

  for (const rCase of routes) {
    const res = await fetch(`${base}${rCase.path}`, {
      method: rCase.method,
      headers: {
        Origin: 'https://evil.attacker.test',
        Authorization: `Bearer ${API_TOKEN}`,
      },
    });
    assert.equal(res.status, rCase.expectStatus, `${rCase.method} ${rCase.path} foreign origin expected ${rCase.expectStatus}, got ${res.status}`);
    assert.equal(res.headers.get('access-control-allow-origin'), null, `${rCase.path} must not emit ACAO for foreign origin`);
  }

  // Preflight for module route with foreign origin must never return `*`
  const preflight = await fetch(`${base}/api/v1/modules/t01-mod/items`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.attacker.test' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

test('T01 same-origin HttpOnly app session + CSRF defense, and zero permanent token in browser code', async () => {
  // Minting session with foreign origin fails
  const evilSession = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: {
      Origin: 'https://evil.attacker.test',
      Authorization: `Bearer ${API_TOKEN}`,
    },
  });
  assert.equal(evilSession.status, 403);

  // Minting session without token when TERMINAL_API_TOKEN is set fails
  const unauthSession = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { Origin: base },
  });
  assert.equal(unauthSession.status, 401);

  // Minting session with valid Bearer token on same-origin sets HttpOnly cookie & returns CSRF token
  const loginRes = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: {
      Origin: base,
      Authorization: `Bearer ${API_TOKEN}`,
    },
  });
  assert.equal(loginRes.status, 200);
  const cookie = parseCookiePair(loginRes.headers.get('set-cookie'));
  const loginBody = (await loginRes.json()) as { authenticated: boolean; csrfToken?: string };
  assert.equal(loginBody.authenticated, true);
  assert.ok(loginBody.csrfToken && loginBody.csrfToken.length >= 24);
  assert.notEqual(loginBody.csrfToken, API_TOKEN, 'CSRF token must not equal permanent API token');

  // Cookie authenticates private reads (legacy & v1)
  for (const p of ['/api/ai/providers', '/api/v1/ai/providers', '/api/modules/t01-mod/items', '/api/v1/modules/t01-mod/items']) {
    const r = await fetch(`${base}${p}`, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200, `Session cookie read ${p} should succeed`);
  }

  // Cookie mutation WITHOUT CSRF token is rejected with 403
  const noCsrf = await fetch(`${base}/api/v1/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: { Origin: base, Cookie: cookie },
  });
  assert.equal(noCsrf.status, 403);

  // Cookie mutation WITH valid CSRF token & same-origin succeeds
  const withCsrf = await fetch(`${base}/api/v1/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: { Origin: base, Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken! },
  });
  assert.equal(withCsrf.status, 200);

  // Cookie mutation WITH valid CSRF token but FOREIGN origin is rejected with 403
  const foreignWithCsrf = await fetch(`${base}/api/v1/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: { Origin: 'https://evil.attacker.test', Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken! },
  });
  assert.equal(foreignWithCsrf.status, 403);

  // Verify HTML and all public/js files NEVER embed permanent server token
  const html = await (await fetch(`${base}/`)).text();
  assert.ok(!html.includes(API_TOKEN), 'HTML must never contain TERMINAL_API_TOKEN');
  assert.ok(!html.includes('TERMINAL_API_TOKEN'), 'HTML must never reference TERMINAL_API_TOKEN');
  const jsDir = path.resolve(process.cwd(), 'public/js');
  for (const entry of readdirSync(jsDir)) {
    if (!entry.endsWith('.js')) continue;
    const src = readFileSync(path.join(jsDir, entry), 'utf8');
    assert.ok(!src.includes('TERMINAL_API_TOKEN'), `public/js/${entry} must not contain permanent server token`);
  }
});

test('T01 spoofed forwarded headers and Docker bridge IPs never bypass auth', () => {
  const spoofedReq = {
    method: 'GET',
    headers: {
      host: 'terminal.example.com',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': '127.0.0.1:5173',
      forwarded: 'for=127.0.0.1;host=localhost:5173',
    },
    socket: { remoteAddress: '203.0.113.55' },
  } as unknown as IncomingMessage;

  // Untrusted peer: forwarded headers must be ignored
  assert.equal(getClientIp(spoofedReq, []), '203.0.113.55');
  const spoofedAuth = evaluateRequestAuth(spoofedReq, {
    securityClass: 'private-read',
    configuredToken: API_TOKEN,
    sessionSecret: Buffer.from('test-secret-key-32-bytes-minimum!!'),
    allowedOrigins: [],
    trustedProxies: [],
    profile: 'local',
  });
  assert.equal(spoofedAuth.ok, false);
  assert.equal(spoofedAuth.status, 401);

  // Docker bridge IP (172.17.0.1) without auth MUST be denied even in local profile without API token
  const dockerNoAuthReq = {
    method: 'GET',
    headers: { host: 'localhost:5173' },
    socket: { remoteAddress: '172.17.0.1' },
  } as unknown as IncomingMessage;
  const dockerCheck = evaluateRequestAuth(dockerNoAuthReq, {
    securityClass: 'private-read',
    configuredToken: '',
    sessionSecret: Buffer.from('test-secret-key-32-bytes-minimum!!'),
    allowedOrigins: [],
    trustedProxies: [],
    profile: 'local',
  });
  assert.equal(dockerCheck.ok, false);
  assert.equal(dockerCheck.status, 401);

  // Trusted proxy: X-Forwarded-For IS parsed for client IP, yet missing auth is STILL denied
  const trustedProxyReq = {
    method: 'GET',
    headers: {
      host: 'terminal.example.com',
      'x-forwarded-for': '198.51.100.42, 10.0.0.5',
    },
    socket: { remoteAddress: '10.0.0.5' },
  } as unknown as IncomingMessage;
  const proxies = parseTrustedProxies('10.0.0.5, 127.0.0.1');
  assert.equal(getClientIp(trustedProxyReq, proxies), '198.51.100.42');
  const proxiedCheck = evaluateRequestAuth(trustedProxyReq, {
    securityClass: 'private-read',
    configuredToken: API_TOKEN,
    sessionSecret: Buffer.from('test-secret-key-32-bytes-minimum!!'),
    allowedOrigins: [],
    trustedProxies: proxies,
    profile: 'remote',
  });
  assert.equal(proxiedCheck.ok, false);
  assert.equal(proxiedCheck.status, 401);
});

test('T01 debug endpoints are gated off by default and require auth when enabled', async () => {
  // Default: ENABLE_DEBUG_ROUTES unset -> 404 on both legacy and v1 even with valid auth
  for (const p of ['/api/debug/routes', '/api/v1/debug/routes']) {
    const r = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${API_TOKEN}` } });
    assert.equal(r.status, 404, `${p} must be 404 when debug routes are disabled`);
  }

  // Enabled: requires auth and never emits wildcard CORS `*`
  process.env.ENABLE_DEBUG_ROUTES = '1';
  try {
    for (const p of ['/api/debug/routes', '/api/v1/debug/routes']) {
      const noAuth = await fetch(`${base}${p}`);
      assert.equal(noAuth.status, 401, `${p} must require auth when enabled`);

      const authed = await fetch(`${base}${p}`, {
        headers: { Authorization: `Bearer ${API_TOKEN}`, Origin: 'https://trusted.example.com' },
      });
      assert.equal(authed.status, 200, `${p} should return 200 when enabled and authenticated`);
      assert.notEqual(authed.headers.get('access-control-allow-origin'), '*');
    }
  } finally {
    delete process.env.ENABLE_DEBUG_ROUTES;
  }
});

test('T01 deployment profile startup validation refuses insecure remote startup', () => {
  // Local profile succeeds with defaults
  assert.doesNotThrow(() => validateStartupConfig({ TERMINAL_PROFILE: 'local' }, '127.0.0.1'));

  // Remote profile without auth fails
  assert.throws(
    () => validateStartupConfig({ TERMINAL_PROFILE: 'remote', TERMINAL_SECURE_INGRESS: '1' }, '0.0.0.0'),
    /authentication|TERMINAL_API_TOKEN|TERMINAL_SESSION_SECRET/i,
  );

  // Remote profile without secure ingress fails
  assert.throws(
    () => validateStartupConfig({ TERMINAL_PROFILE: 'remote', TERMINAL_API_TOKEN: 'secret-12345678' }, '0.0.0.0'),
    /secure|ingress|https|TRUSTED_PROXIES/i,
  );

  // Remote profile with auth + secure ingress passes
  assert.doesNotThrow(() =>
    validateStartupConfig(
      {
        TERMINAL_PROFILE: 'remote',
        TERMINAL_API_TOKEN: 'secret-12345678',
        TERMINAL_SECURE_INGRESS: '1',
      },
      '0.0.0.0',
    ),
  );
});

test('T01 logger redacts secrets, cookies, Authorization headers, and embedded Bearer tokens', () => {
  const cleaned = redactSensitive({
    authorization: 'Bearer top-secret-token-123',
    cookie: 'wickline_session=abc.def',
    'set-cookie': 'wickline_session=xyz; HttpOnly',
    'x-wickline-session-token': 'sess-header-secret-777',
    sessionToken: 'sess-body-secret-888',
    apiKey: 'sk-live-123456',
    nested: {
      message: 'Upstream failed with Authorization: Bearer leaked-token-999 and ?token=abc123',
    },
  });
  const serialized = JSON.stringify(cleaned);
  assert.ok(!serialized.includes('top-secret-token-123'));
  assert.ok(!serialized.includes('abc.def'));
  assert.ok(!serialized.includes('wickline_session=xyz'));
  assert.ok(!serialized.includes('sess-header-secret-777'));
  assert.ok(!serialized.includes('sess-body-secret-888'));
  assert.ok(!serialized.includes('sk-live-123456'));
  assert.ok(!serialized.includes('leaked-token-999'));
  assert.ok(!serialized.includes('token=abc123'));
});

test('T01 iframe-safe signed session header authenticates without cookies while enforcing CSRF, origin, and HTTPS cookie flags', async () => {
  const secret = Buffer.from('0123456789abcdef0123456789abcdef');
  const httpsSession = mintSession(secret, { secure: true });
  assert.match(httpsSession.cookieHeader, /SameSite=None/i);
  assert.match(httpsSession.cookieHeader, /;\s*Secure\b/i);
  assert.match(httpsSession.cookieHeader, /;\s*Partitioned\b/i);

  const httpSession = mintSession(secret, { secure: false });
  assert.match(httpSession.cookieHeader, /SameSite=Lax/i);
  assert.doesNotMatch(httpSession.cookieHeader, /;\s*Secure\b/i);

  const created = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      Origin: base,
      'X-Forwarded-Proto': 'https',
    },
  });
  assert.equal(created.status, 200);
  const setCookie = created.headers.get('set-cookie') || '';
  assert.match(setCookie, /SameSite=None/i);
  assert.match(setCookie, /;\s*Secure\b/i);
  assert.match(setCookie, /;\s*Partitioned\b/i);

  const sessionBody = (await created.json()) as { sessionToken?: string; csrfToken?: string };
  assert.ok(sessionBody.sessionToken, 'POST /api/session must return ephemeral signed sessionToken');
  assert.ok(sessionBody.csrfToken, 'POST /api/session must return csrfToken');

  // Private read works with X-Wickline-Session-Token and zero cookies
  const readOk = await fetch(`${base}/api/modules/t01-mod/items`, {
    headers: { 'X-Wickline-Session-Token': sessionBody.sessionToken! },
  });
  assert.equal(readOk.status, 200);

  // Tampered session token is rejected with 401
  const readBad = await fetch(`${base}/api/modules/t01-mod/items`, {
    headers: { 'X-Wickline-Session-Token': `${sessionBody.sessionToken}tampered` },
  });
  assert.equal(readBad.status, 401);

  // Mutation without X-CSRF-Token is rejected with 403 even with valid session token
  const mutateNoCsrf = await fetch(`${base}/api/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: {
      Origin: base,
      'X-Wickline-Session-Token': sessionBody.sessionToken!,
    },
  });
  assert.equal(mutateNoCsrf.status, 403);

  // Mutation with valid session token + X-CSRF-Token succeeds
  const mutateOk = await fetch(`${base}/api/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: {
      Origin: base,
      'X-Wickline-Session-Token': sessionBody.sessionToken!,
      'X-CSRF-Token': sessionBody.csrfToken!,
    },
  });
  assert.equal(mutateOk.status, 200);

  // Foreign origin mutation is still rejected with 403
  const mutateForeign = await fetch(`${base}/api/modules/t01-mod/items`, {
    method: 'PATCH',
    headers: {
      Origin: 'https://evil.example',
      'X-Wickline-Session-Token': sessionBody.sessionToken!,
      'X-CSRF-Token': sessionBody.csrfToken!,
    },
  });
  assert.equal(mutateForeign.status, 403);
});
