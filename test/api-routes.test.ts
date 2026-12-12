// Route & method table tests, /api/v1/* alias parity, contract snapshot checks,
// module registry dispatch, private-route CORS allowlist, and optional Bearer token auth.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startServer, registerModule, moduleRegistry } from '../server.mjs';
import { HealthResponseSchema } from '../types/schemas.ts';
import { checkApiToken, normalizeApiPath, resolvePrivateCorsOrigin, parseOriginAllowlist } from '../http/security.ts';

const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;

test.after(() => {
  moduleRegistry.clear();
  server.close();
});

test('both /api/health and /api/v1/health return identical v1 contract snapshots', async () => {
  const [rLegacy, rV1] = await Promise.all([
    fetch(`${base}/api/health`),
    fetch(`${base}/api/v1/health`),
  ]);
  assert.equal(rLegacy.status, 200);
  assert.equal(rV1.status, 200);
  assert.equal(rLegacy.headers.get('access-control-allow-origin'), '*');
  assert.equal(rV1.headers.get('access-control-allow-origin'), '*');

  const legacyJson = HealthResponseSchema.parse(await rLegacy.json());
  const v1Json = HealthResponseSchema.parse(await rV1.json());
  assert.deepEqual(v1Json, legacyJson);
  assert.equal(v1Json.apiVersion, 'v1');
  assert.ok(v1Json.features.includes('yahoo'));
  assert.ok(Array.isArray(v1Json.modules));
});

test('route and method table: documented routes accept valid methods and reject disallowed ones', async () => {
  // Establish a same-origin HttpOnly browser session for private route assertions.
  const sessRes = await fetch(`${base}/api/session`, { method: 'POST', headers: { Origin: base } });
  assert.equal(sessRes.status, 200);
  const cookie = (sessRes.headers.get('set-cookie') || '').split(';')[0];
  const { csrfToken } = (await sessRes.json()) as { csrfToken: string };
  const authedRead = { Cookie: cookie };
  const authedWrite = { Cookie: cookie, Origin: base, 'X-CSRF-Token': csrfToken };

  const cases: Array<{ method: string; path: string; expectedStatus: number | number[]; headers?: Record<string, string> }> = [
    { method: 'GET', path: '/api/health', expectedStatus: 200 },
    { method: 'GET', path: '/api/v1/health', expectedStatus: 200 },
    { method: 'GET', path: '/api/yahoo/chart?tf=1D', expectedStatus: 400 },
    { method: 'GET', path: '/api/v1/yahoo/chart?tf=1D', expectedStatus: 400 },
    { method: 'GET', path: '/api/options?symbol=BINANCE:DOGEUSDT', expectedStatus: 200 },
    { method: 'GET', path: '/api/v1/options?symbol=BINANCE:DOGEUSDT', expectedStatus: 200 },
    { method: 'GET', path: '/api/screener?market=unknown', expectedStatus: 400 },
    { method: 'GET', path: '/api/heatmap?market=unknown', expectedStatus: 400 },
    { method: 'GET', path: '/api/ai/providers', expectedStatus: 200, headers: authedRead },
    { method: 'GET', path: '/api/v1/ai/providers', expectedStatus: 200, headers: authedRead },
    { method: 'GET', path: '/api/moomoo-oauth/status', expectedStatus: 200, headers: authedRead },
    // Previously broken (returned 405) — now explicitly allowed in routeRegistry with session + CSRF
    { method: 'POST', path: '/api/moomoo-oauth/logout', expectedStatus: 200, headers: authedWrite },
    { method: 'POST', path: '/api/v1/moomoo-oauth/logout', expectedStatus: 200, headers: authedWrite },
    // Unsupported methods still return 405 with accurate Allow header
    { method: 'DELETE', path: '/api/health', expectedStatus: 405 },
    { method: 'POST', path: '/api/options', expectedStatus: 405 },
    { method: 'GET', path: '/api/does-not-exist', expectedStatus: 404 },
    { method: 'GET', path: '/api/v1/does-not-exist', expectedStatus: 404 },
  ];

  for (const c of cases) {
    const r = await fetch(`${base}${c.path}`, { method: c.method, headers: c.headers });
    const allowed = Array.isArray(c.expectedStatus) ? c.expectedStatus : [c.expectedStatus];
    assert.ok(allowed.includes(r.status), `${c.method} ${c.path} -> expected ${allowed.join('/')}, got ${r.status}`);
  }
});

test('private routes never emit wildcard CORS and honor ALLOWED_ORIGINS', async () => {
  const prev = process.env.ALLOWED_ORIGINS;
  process.env.ALLOWED_ORIGINS = 'https://trusted.example.com';
  try {
    const sessRes = await fetch(`${base}/api/session`, { method: 'POST', headers: { Origin: base } });
    const cookie = (sessRes.headers.get('set-cookie') || '').split(';')[0];

    const untrusted = await fetch(`${base}/api/moomoo-oauth/status`, {
      headers: { Origin: 'https://evil.example.com', Cookie: cookie },
    });
    assert.equal(untrusted.status, 200);
    assert.equal(untrusted.headers.get('access-control-allow-origin'), null);

    const trusted = await fetch(`${base}/api/moomoo-oauth/status`, {
      headers: { Origin: 'https://trusted.example.com', Cookie: cookie },
    });
    assert.equal(trusted.status, 200);
    assert.equal(trusted.headers.get('access-control-allow-origin'), 'https://trusted.example.com');

    const preflight = await fetch(`${base}/api/v1/moomoo-oauth/logout`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://trusted.example.com' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://trusted.example.com');
  } finally {
    if (prev === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = prev;
  }
});

test('registerModule mounts routes on both /api/* and /api/v1/* and exposes them in /api/v1/health', async () => {
  const registered = registerModule({
    name: 'smart-money',
    markers: true,
    routes: [
      {
        method: 'GET',
        path: '/api/modules/smart-money/signals',
        handler(_url: URL, _req: IncomingMessage, res: ServerResponse) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ module: 'smart-money', signals: [] }));
          return true;
        },
      },
    ],
  });
  assert.equal(registered.name, 'smart-money');

  const health = HealthResponseSchema.parse(await (await fetch(`${base}/api/v1/health`)).json());
  assert.ok(health.modules.some((m) => m.name === 'smart-money' && m.markers === true));

  const sessRes = await fetch(`${base}/api/session`, { method: 'POST', headers: { Origin: base } });
  const cookie = (sessRes.headers.get('set-cookie') || '').split(';')[0];

  const [r1, r2] = await Promise.all([
    fetch(`${base}/api/modules/smart-money/signals`, { headers: { Cookie: cookie } }),
    fetch(`${base}/api/v1/modules/smart-money/signals`, { headers: { Cookie: cookie } }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(await r1.json(), { module: 'smart-money', signals: [] });
  assert.deepEqual(await r2.json(), { module: 'smart-money', signals: [] });
});

test('security helpers: token auth protects non-localhost requests and CORS helper rejects wildcards', () => {
  assert.deepEqual(parseOriginAllowlist('*, https://app.example.com/path, invalid, http://localhost:4000'), [
    'https://app.example.com',
    'http://localhost:4000',
  ]);
  assert.deepEqual(normalizeApiPath('/api/v1/yahoo/chart'), { pathname: '/api/yahoo/chart', versioned: true });
  assert.deepEqual(normalizeApiPath('/api/yahoo/chart'), { pathname: '/api/yahoo/chart', versioned: false });

  const localReq = { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
  assert.equal(checkApiToken(localReq, 'secret-token').ok, true);

  const remoteNoAuth = { headers: {}, socket: { remoteAddress: '203.0.113.10' } } as unknown as IncomingMessage;
  assert.equal(checkApiToken(remoteNoAuth, 'secret-token').ok, false);

  const remoteBadAuth = {
    headers: { authorization: 'Bearer wrong' },
    socket: { remoteAddress: '203.0.113.10' },
  } as unknown as IncomingMessage;
  assert.equal(checkApiToken(remoteBadAuth, 'secret-token').ok, false);

  const remoteGoodAuth = {
    headers: { authorization: 'Bearer secret-token' },
    socket: { remoteAddress: '203.0.113.10' },
  } as unknown as IncomingMessage;
  assert.equal(checkApiToken(remoteGoodAuth, 'secret-token').ok, true);

  const corsReq = { headers: { origin: 'https://evil.test', host: 'localhost:5173' } } as unknown as IncomingMessage;
  assert.equal(resolvePrivateCorsOrigin(corsReq, ['https://good.test']), null);
});
