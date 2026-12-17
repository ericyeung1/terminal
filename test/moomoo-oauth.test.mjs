import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MoomooOAuth } from '../moomoo-oauth.mjs';
import { createMoomooOAuthRoutes, resolveMoomooRedirectUri } from '../services/moomoo-oauth-routes.mjs';

function makeRes() {
  const chunks = [];
  return {
    chunks,
    status: 0,
    headers: {},
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      if (body) chunks.push(String(body));
    },
    body() {
      return chunks.join('');
    },
  };
}

// 1. resolveMoomooRedirectUri: explicit MOOMOO_REDIRECT_URI override wins
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: 'charts.example.com', 'x-forwarded-proto': 'https' } },
    { env: { MOOMOO_REDIRECT_URI: 'https://override.example.com/custom/cb', APP_URL: 'https://app.example.com' } },
  );
  assert.equal(uri, 'https://override.example.com/custom/cb');
}

// 2. resolveMoomooRedirectUri: AI Studio / Cloud Run behind localhost:3000 proxy uses APP_URL
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: 'localhost:3000' } },
    { env: { APP_URL: 'https://ais-dev-example.us-west1.run.app' } },
  );
  assert.equal(uri, 'https://ais-dev-example.us-west1.run.app/api/moomoo/oauth/callback');
}

// 3. resolveMoomooRedirectUri: prefers browser Origin matching SHARED_APP_URL / ALLOWED_ORIGINS
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: 'localhost:3000', origin: 'https://ais-pre-example.us-west1.run.app' } },
    {
      env: {
        APP_URL: 'https://ais-dev-example.us-west1.run.app',
        SHARED_APP_URL: 'https://ais-pre-example.us-west1.run.app',
      },
    },
  );
  assert.equal(uri, 'https://ais-pre-example.us-west1.run.app/api/moomoo/oauth/callback');
}

// 4. resolveMoomooRedirectUri: rejects untrusted spoofed Origin when APP_URL is configured
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: 'localhost:3000', origin: 'https://evil.example.com', referer: 'https://evil.example.com/phish' } },
    { env: { APP_URL: 'https://ais-dev-example.us-west1.run.app' } },
  );
  assert.equal(uri, 'https://ais-dev-example.us-west1.run.app/api/moomoo/oauth/callback');
}

// 5. resolveMoomooRedirectUri: self-hosted reverse proxy (X-Forwarded-Host + X-Forwarded-Proto)
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: '127.0.0.1:5173', 'x-forwarded-host': 'trade.myserver.com', 'x-forwarded-proto': 'https' } },
    { env: {} },
  );
  assert.equal(uri, 'https://trade.myserver.com/api/moomoo/oauth/callback');
}

// 6. resolveMoomooRedirectUri: direct LAN / custom domain Host without APP_URL
{
  const uri = resolveMoomooRedirectUri(
    { headers: { host: '192.168.1.50:5173' } },
    { env: {} },
  );
  assert.equal(uri, 'http://192.168.1.50:5173/api/moomoo/oauth/callback');
}

// 7. resolveMoomooRedirectUri: bare proxy forwarding Host: localhost honors same-origin browser Referer
{
  const uri = resolveMoomooRedirectUri(
    {
      headers: {
        host: 'localhost:3000',
        referer: 'https://charts.myhome.org/workspace',
        'sec-fetch-site': 'same-origin',
      },
    },
    { env: {} },
  );
  assert.equal(uri, 'https://charts.myhome.org/api/moomoo/oauth/callback');
}

// 8. resolveMoomooRedirectUri: ignores cross-site Referer spoof when Host is localhost
{
  const uri = resolveMoomooRedirectUri(
    {
      headers: {
        host: 'localhost:3000',
        referer: 'https://evil.example.com/attack',
        'sec-fetch-site': 'cross-site',
      },
    },
    { env: {} },
  );
  assert.equal(uri, 'http://localhost:3000/api/moomoo/oauth/callback');
}

// 9. resolveMoomooRedirectUri: ignores invalid / javascript / credentialed origins
{
  const uri = resolveMoomooRedirectUri(
    {
      headers: {
        host: 'charts.example.com',
        origin: 'javascript:alert(1)',
        referer: 'https://user:pass@evil.example.com/',
      },
    },
    { env: {} },
  );
  assert.equal(uri, 'http://charts.example.com/api/moomoo/oauth/callback');
}

// 10. End-to-end MoomooOAuth per-origin registration, state-bound redirect_uri, JSON login, and hardened callback
{
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wickline-moomoo-oauth-'));
  const origFetch = globalThis.fetch;
  const savedEnv = {
    APP_URL: process.env.APP_URL,
    PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN,
    SHARED_APP_URL: process.env.SHARED_APP_URL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    MOOMOO_REDIRECT_URI: process.env.MOOMOO_REDIRECT_URI,
  };
  delete process.env.APP_URL;
  delete process.env.PUBLIC_ORIGIN;
  delete process.env.SHARED_APP_URL;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.MOOMOO_REDIRECT_URI;
  const fetchCalls = [];
  let regCounter = 0;

  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), init });
    if (String(url).endsWith('/oauth2/register')) {
      regCounter += 1;
      const body = JSON.parse(String(init.body || '{}'));
      return new Response(JSON.stringify({ client_id: `cid_${regCounter}_${body.redirect_uris?.[0]}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (String(url).endsWith('/oauth2/token')) {
      return new Response(JSON.stringify({
        access_token: 'tok_abc',
        refresh_token: 'ref_xyz',
        scope: 'quote:read',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    const oauth = new MoomooOAuth({ dataDir: tmpDir });
    const cbA = 'https://charts-a.example.com/api/moomoo/oauth/callback';
    const cbB = 'https://charts-b.example.com/api/moomoo/oauth/callback';

    const authUrlA = await oauth.createAuthorizeUrl({ redirectUri: cbA });
    const parsedA = new URL(authUrlA);
    assert.equal(parsedA.searchParams.get('redirect_uri'), cbA);
    const stateA = parsedA.searchParams.get('state');
    assert.ok(stateA);

    // Calling again for same origin reuses cached client_id without re-registering
    await oauth.createAuthorizeUrl({ redirectUri: cbA });
    assert.equal(regCounter, 1);

    // Different origin registers a distinct client_id for that origin
    const authUrlB = await oauth.createAuthorizeUrl({ redirectUri: cbB });
    const parsedB = new URL(authUrlB);
    assert.equal(parsedB.searchParams.get('redirect_uri'), cbB);
    assert.equal(regCounter, 2);

    // Callback for stateA uses cbA even though cbB was started more recently
    await oauth.handleCallback('code_123', stateA);
    const tokenCall = fetchCalls.find((c) => c.url.endsWith('/oauth2/token'));
    assert.ok(tokenCall);
    const tokenParams = new URLSearchParams(String(tokenCall.init.body || ''));
    assert.equal(tokenParams.get('redirect_uri'), cbA);
    assert.equal(tokenParams.get('code'), 'code_123');

    // Route handler tests: JSON mode, 302 mode, status, trailing-slash callback, error callback
    let disconnected = 0;
    let connected = 0;
    const handleMoomooOAuth = createMoomooOAuthRoutes({
      moomooOAuth: oauth,
      moomooOAuthStreamer: {
        disconnect() { disconnected += 1; },
        connect() { connected += 1; },
        testConnection: async () => ({ ok: true }),
      },
      moomooSearch: async () => [],
      moomooChart: async () => ({}),
      moomooOlder: async () => ({}),
      handleMoomooStream: async () => {},
      sendJson: (res, status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      },
    });

    // Status reflects browser URL
    {
      const res = makeRes();
      await handleMoomooOAuth(
        new URL('http://localhost:3000/api/moomoo-oauth/status'),
        { headers: { host: 'charts-a.example.com', 'x-forwarded-proto': 'https' } },
        res,
      );
      assert.equal(res.status, 200);
      const data = JSON.parse(res.body());
      assert.equal(data.connected, true);
      assert.equal(data.redirectUri, cbA);
    }

    // Login JSON mode returns provider URL + resolved redirectUri
    let stateFromRoute = '';
    {
      const res = makeRes();
      await handleMoomooOAuth(
        new URL('http://localhost:3000/api/moomoo-oauth/login?mode=json'),
        { headers: { host: 'charts-a.example.com', 'x-forwarded-proto': 'https', accept: 'application/json' } },
        res,
      );
      assert.equal(res.status, 200);
      const data = JSON.parse(res.body());
      assert.equal(data.redirectUri, cbA);
      const parsed = new URL(data.url);
      assert.equal(parsed.searchParams.get('redirect_uri'), cbA);
      stateFromRoute = parsed.searchParams.get('state') || '';
      assert.ok(stateFromRoute);
    }

    // Login default mode still returns 302 redirect
    {
      const res = makeRes();
      await handleMoomooOAuth(
        new URL('http://localhost:3000/api/moomoo-oauth/login'),
        { headers: { host: 'charts-a.example.com', 'x-forwarded-proto': 'https' } },
        res,
      );
      assert.equal(res.status, 302);
      assert.ok(String(res.headers.Location).includes(encodeURIComponent(cbA)));
    }

    // Callback with trailing slash posts to window.location.origin (never "*")
    {
      const res = makeRes();
      await handleMoomooOAuth(
        new URL(`http://localhost:3000/api/moomoo/oauth/callback/?code=good_code&state=${encodeURIComponent(stateFromRoute)}`),
        { headers: { host: 'charts-a.example.com', 'x-forwarded-proto': 'https' } },
        res,
      );
      assert.equal(res.status, 200);
      const html = res.body();
      assert.ok(html.includes('window.location.origin'));
      assert.ok(!html.includes('postMessage({type:"moomoo-oauth-done"},"*")'));
      assert.equal(disconnected, 1);
      assert.equal(connected, 1);
    }

    // Callback error escapes HTML/script and returns 400 (never 502)
    {
      const res = makeRes();
      await handleMoomooOAuth(
        new URL('http://localhost:3000/api/moomoo/oauth/callback?error=%3Cscript%3Ebad%3C/script%3E'),
        { headers: { host: 'charts-a.example.com', 'x-forwarded-proto': 'https' } },
        res,
      );
      assert.equal(res.status, 400);
      const html = res.body();
      assert.ok(html.includes('moomoo-oauth-error'));
      assert.ok(html.includes('window.location.origin'));
      assert.ok(!html.includes('<script>bad</script>'));
    }
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

console.log('moomoo-oauth tests passed');
