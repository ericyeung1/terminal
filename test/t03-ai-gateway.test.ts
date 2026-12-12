// Stage T03 tests-first suite: Literoute backend AI gateway client, streaming SSE,
// timeouts, client-disconnect upstream abort, alias/key/429/down/malformed/Unicode/tool-call cases,
// key-management retirement (410), and secret/egress hygiene.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  resolveLiterouteConfig,
  streamLiterouteChat,
  completeLiterouteChat,
  isAiGatewayEnabled,
} from '../lib/literoute-client.ts';
import { createAiRoutes } from '../services/ai-routes.mjs';
import { startServer } from '../server.mjs';

interface RecordedUpstream {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  aborted: boolean;
}

function startFakeLiteroute(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>, rec: RecordedUpstream) => void | Promise<void>,
) {
  const requests: RecordedUpstream[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        parsed = {};
      }
      const rec: RecordedUpstream = {
        method: req.method || '',
        url: req.url || '',
        headers: req.headers,
        body: parsed,
        aborted: false,
      };
      req.on('close', () => {
        if (!res.writableEnded) rec.aborted = true;
      });
      requests.push(rec);
      void handler(req, res, parsed, rec);
    });
  });

  return new Promise<{ baseUrl: string; requests: RecordedUpstream[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function parseSseText(raw: string): Array<{ event: string; data: Record<string, unknown> | string }> {
  const events: Array<{ event: string; data: Record<string, unknown> | string }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n');
    try {
      events.push({ event, data: JSON.parse(joined) });
    } catch {
      events.push({ event, data: joined });
    }
  }
  return events;
}

test('T03 config validates fixed trusted Literoute base URL and rejects unsafe/embedded credentials', () => {
  assert.equal(isAiGatewayEnabled({}), true);
  assert.equal(isAiGatewayEnabled({ AI_GATEWAY_ENABLED: '0' }), false);
  assert.equal(isAiGatewayEnabled({ AI_GATEWAY_ENABLED: 'false' }), false);

  const ok = resolveLiterouteConfig({
    LITEROUTE_BASE_URL: 'https://literoute.internal.example/gateway/',
    LITEROUTE_API_KEY: 'lr_terminal_scoped_key_123456',
    LITEROUTE_ALLOWED_ALIASES: 'terminal-assistant,terminal-fast',
  });
  assert.equal(ok.configured, true);
  assert.equal(ok.endpoint, 'https://literoute.internal.example/gateway/v1/chat/completions');
  assert.deepEqual(ok.allowedAliases.map((a) => a.id), ['terminal-assistant', 'terminal-fast']);

  // Already has /v1 suffix -> do not double /v1/v1
  const v1 = resolveLiterouteConfig({
    LITEROUTE_BASE_URL: 'http://127.0.0.1:4000/v1',
    LITEROUTE_API_KEY: 'lr_terminal_scoped_key_123456',
  });
  assert.equal(v1.endpoint, 'http://127.0.0.1:4000/v1/chat/completions');

  // Embedded credentials or invalid protocol rejected
  const badCreds = resolveLiterouteConfig({
    LITEROUTE_BASE_URL: 'https://user:pass@literoute.example',
    LITEROUTE_API_KEY: 'lr_terminal_scoped_key_123456',
  });
  assert.equal(badCreds.configured, false);

  const badProto = resolveLiterouteConfig({
    LITEROUTE_BASE_URL: 'file:///etc/passwd',
    LITEROUTE_API_KEY: 'lr_terminal_scoped_key_123456',
  });
  assert.equal(badProto.configured, false);
});

test('T03 valid key streams split multi-byte Unicode and tool-call argument chunks cleanly without corruption', async () => {
  const SECRET = 'lr_live_secret_terminal_987654321';
  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Request-Id': 'lr-up-req-42',
    });

    // Split 4-byte rocket emoji (F0 9F 9A 80) and 3-byte CJK 上 (E4 B8 8A) across byte chunks!
    const chunk1Json = JSON.stringify({
      id: 'chatcmpl-1',
      model: 'gpt-4.1-mini-2026',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Trend 🚀 上涨 — €100' }, finish_reason: null }],
    });
    const fullFrame1 = Buffer.from(`data: ${chunk1Json}\n\n`, 'utf8');
    const rocketIdx = fullFrame1.indexOf(Buffer.from([0xf0, 0x9f, 0x9a, 0x80]));
    assert.ok(rocketIdx > 0);
    // Split right inside the 4-byte emoji!
    res.write(fullFrame1.subarray(0, rocketIdx + 2));
    setTimeout(() => {
      res.write(fullFrame1.subarray(rocketIdx + 2));
      // Send fragmented tool-call argument chunks
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-1',
        model: 'gpt-4.1-mini-2026',
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_lvl_1', type: 'function', function: { name: 'summarize_levels', arguments: '{"sym' } }],
          },
          finish_reason: null,
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-1',
        model: 'gpt-4.1-mini-2026',
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: 'bol":"AAPL","tf":"1h"}' } }],
          },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }, 15);
  });

  try {
    const deltas: string[] = [];
    const result = await streamLiterouteChat(
      {
        model: 'terminal-assistant',
        messages: [
          { role: 'system', content: 'You are Wickline.' },
          { role: 'user', content: 'Analyze AAPL' },
        ],
        requestId: 'app-req-100',
        userAttribution: 'session:abc',
      },
      {
        env: { LITEROUTE_BASE_URL: gw.baseUrl, LITEROUTE_API_KEY: SECRET },
        onDelta: (d) => deltas.push(d),
      },
    );

    assert.equal(gw.requests.length, 1);
    assert.equal(gw.requests[0].url, '/v1/chat/completions');
    assert.equal(gw.requests[0].headers.authorization, `Bearer ${SECRET}`);
    assert.equal(gw.requests[0].headers['x-request-id'], 'app-req-100');
    assert.equal(gw.requests[0].headers['x-terminal-user'], 'session:abc');
    assert.equal(gw.requests[0].body.stream, true);

    assert.equal(result.reply, 'Trend 🚀 上涨 — €100');
    assert.ok(!result.reply.includes('\uFFFD'), 'split UTF-8 must not produce replacement chars');
    assert.equal(result.upstreamRequestId, 'lr-up-req-42');
    assert.equal(result.selectedModel, 'gpt-4.1-mini-2026');
    assert.deepEqual(result.usage, { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 });
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, 'call_lvl_1');
    assert.equal(result.toolCalls[0].name, 'summarize_levels');
    assert.equal(result.toolCalls[0].arguments, '{"symbol":"AAPL","tf":"1h"}');
    assert.equal(deltas.join(''), 'Trend 🚀 上涨 — €100');
  } finally {
    await gw.close();
  }
});

test('T03 revoked key returns sanitized auth error, never retries POST, and never leaks secret', async () => {
  const SECRET = 'lr_revoked_super_secret_token_xyz';
  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json', 'X-Request-Id': 'lr-auth-err-1' });
    res.end(JSON.stringify({ error: { message: `Revoked token ${SECRET}` } }));
  });

  try {
    await assert.rejects(
      () => completeLiterouteChat(
        {
          model: 'terminal-assistant',
          messages: [{ role: 'user', content: 'Hi' }],
          requestId: 'app-req-401',
        },
        { env: { LITEROUTE_BASE_URL: gw.baseUrl, LITEROUTE_API_KEY: SECRET } },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 503);
        assert.equal(e.code, 'gateway_auth_failed');
        assert.ok(!e.message.includes(SECRET), 'Error message must NEVER contain API key');
        return true;
      },
    );
    assert.equal(gw.requests.length, 1, 'POST must NEVER be retried');
  } finally {
    await gw.close();
  }
});

test('T03 429 preserves Retry-After and never retries POST', async () => {
  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Retry-After': '17',
      'X-Request-Id': 'lr-rl-9',
    });
    res.end(JSON.stringify({ error: { message: 'Quota exceeded' } }));
  });

  try {
    await assert.rejects(
      () => completeLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-429' },
        { env: { LITEROUTE_BASE_URL: gw.baseUrl, LITEROUTE_API_KEY: 'lr_valid_key_123456' } },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string; retryAfterSeconds?: number };
        assert.equal(e.status, 429);
        assert.equal(e.code, 'rate_limited');
        assert.equal(e.retryAfterSeconds, 17);
        return true;
      },
    );
    assert.equal(gw.requests.length, 1, '429 POST must NEVER be retried');
  } finally {
    await gw.close();
  }
});

test('T03 malformed SSE frame fails cleanly with malformed_frame code', async () => {
  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {not-valid-json\n\n');
    res.end();
  });

  try {
    await assert.rejects(
      () => streamLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-bad' },
        { env: { LITEROUTE_BASE_URL: gw.baseUrl, LITEROUTE_API_KEY: 'lr_valid_key_123456' } },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 502);
        assert.equal(e.code, 'malformed_frame');
        return true;
      },
    );
  } finally {
    await gw.close();
  }
});

test('T03 idle timeout aborts stalled upstream stream and returns 504 gateway_idle_timeout', async () => {
  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Start...' } }] })}\n\n`);
    // Intentionally stall and never finish
  });

  try {
    await assert.rejects(
      () => streamLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-idle' },
        {
          env: {
            LITEROUTE_BASE_URL: gw.baseUrl,
            LITEROUTE_API_KEY: 'lr_valid_key_123456',
            LITEROUTE_IDLE_TIMEOUT_MS: '80',
            LITEROUTE_TOTAL_TIMEOUT_MS: '5000',
          },
        },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 504);
        assert.equal(e.code, 'gateway_idle_timeout');
        return true;
      },
    );
  } finally {
    await gw.close();
  }
});

test('T03 connect timeout, total timeout, and gateway-side alias rejection behave deterministically', async () => {
  const hangConnect = await startFakeLiteroute(() => {
    // Deliberately never write response headers
  });
  try {
    await assert.rejects(
      () => streamLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-conn' },
        {
          env: {
            LITEROUTE_BASE_URL: hangConnect.baseUrl,
            LITEROUTE_API_KEY: 'lr_valid_key_123456',
            LITEROUTE_CONNECT_TIMEOUT_MS: '60',
            LITEROUTE_IDLE_TIMEOUT_MS: '5000',
            LITEROUTE_TOTAL_TIMEOUT_MS: '5000',
          },
        },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 504);
        assert.equal(e.code, 'gateway_connect_timeout');
        return true;
      },
    );
  } finally {
    await hangConnect.close();
  }

  const trickle = await startFakeLiteroute((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const iv = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(iv);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '.' } }] })}\n\n`);
    }, 25);
    req.on('close', () => clearInterval(iv));
  });
  try {
    await assert.rejects(
      () => streamLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-total' },
        {
          env: {
            LITEROUTE_BASE_URL: trickle.baseUrl,
            LITEROUTE_API_KEY: 'lr_valid_key_123456',
            LITEROUTE_CONNECT_TIMEOUT_MS: '5000',
            LITEROUTE_IDLE_TIMEOUT_MS: '5000',
            LITEROUTE_TOTAL_TIMEOUT_MS: '120',
          },
        },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 504);
        assert.equal(e.code, 'gateway_total_timeout');
        return true;
      },
    );
  } finally {
    await trickle.close();
  }

  const rejectAlias = await startFakeLiteroute((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json', 'X-Request-Id': 'lr-no-alias' });
    res.end(JSON.stringify({ error: { message: 'Model alias terminal-assistant not registered' } }));
  });
  try {
    await assert.rejects(
      () => completeLiterouteChat(
        { model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }], requestId: 'app-req-alias' },
        { env: { LITEROUTE_BASE_URL: rejectAlias.baseUrl, LITEROUTE_API_KEY: 'lr_valid_key_123456' } },
      ),
      (err: unknown) => {
        const e = err as Error & { status?: number; code?: string };
        assert.equal(e.status, 400);
        assert.equal(e.code, 'alias_rejected');
        return true;
      },
    );
    assert.equal(rejectAlias.requests.length, 1);
  } finally {
    await rejectAlias.close();
  }
});

test('T03 logger records correlation IDs and latency without prompt text or API secrets', async () => {
  const SECRET = 'lr_log_secret_never_print_777';
  const PROMPT = 'Super confidential chart prompt 999888';
  const logged: Array<Record<string, unknown>> = [];
  const fakeLogger = {
    info: (event: string, data?: Record<string, unknown>) => { logged.push({ level: 'info', event, ...(data || {}) }); },
    warn: (event: string, data?: Record<string, unknown>) => { logged.push({ level: 'warn', event, ...(data || {}) }); },
  };

  const gw = await startFakeLiteroute((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Request-Id': 'lr-corr-888' });
    res.write(`data: ${JSON.stringify({ id: 'c1', model: 'm-1', choices: [{ delta: { content: 'Answer text' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const handleAi = createAiRoutes({
    env: { LITEROUTE_BASE_URL: gw.baseUrl, LITEROUTE_API_KEY: SECRET },
    logger: fakeLogger,
  });
  const appServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    await handleAi(url, req, res);
  });
  await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = appServer.address() as AddressInfo;

  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'X-Request-Id': 'app-trace-555',
      },
      body: JSON.stringify({ model: 'terminal-assistant', messages: [{ role: 'user', content: PROMPT }] }),
    });
    assert.equal(r.status, 200);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].requestId, 'app-trace-555');
    assert.equal(logged[0].upstreamRequestId, 'lr-corr-888');
    const serialized = JSON.stringify(logged);
    assert.ok(!serialized.includes(SECRET), 'Logger must NEVER record API key');
    assert.ok(!serialized.includes(PROMPT), 'Logger must NEVER record prompt text');
    assert.ok(!serialized.includes('Answer text'), 'Logger must NEVER record response text');
  } finally {
    await new Promise<void>((done) => appServer.close(() => done()));
    await gw.close();
  }
});

test('T03 client disconnect immediately aborts upstream Literoute request', async () => {
  let upstreamClosedResolve!: () => void;
  const upstreamClosed = new Promise<void>((r) => { upstreamClosedResolve = r; });

  const gw = await startFakeLiteroute((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Part 1 ' } }] })}\n\n`);
    req.on('close', () => {
      upstreamClosedResolve();
    });
  });

  const env = {
    LITEROUTE_BASE_URL: gw.baseUrl,
    LITEROUTE_API_KEY: 'lr_valid_key_123456',
    LITEROUTE_IDLE_TIMEOUT_MS: '5000',
    LITEROUTE_TOTAL_TIMEOUT_MS: '10000',
  };

  const handleAi = createAiRoutes({ env });
  const appServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    await handleAi(url, req, res);
  });
  await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = appServer.address() as AddressInfo;

  try {
    const ac = new AbortController();
    const resp = await fetch(`http://127.0.0.1:${port}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({
        provider: 'literoute',
        model: 'terminal-assistant',
        stream: true,
        messages: [{ role: 'user', content: 'Stream this' }],
      }),
      signal: ac.signal,
    });
    assert.equal(resp.status, 200);
    const reader = resp.body!.getReader();
    const first = await reader.read();
    assert.ok(!first.done);

    // Abort client connection
    ac.abort();
    await reader.cancel().catch(() => {});

    // Verify upstream saw disconnect quickly (< 1500ms)
    await Promise.race([
      upstreamClosed,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Upstream was not aborted on client disconnect')), 1500)),
    ]);
    assert.equal(gw.requests[0].aborted, true);
  } finally {
    await new Promise<void>((done) => appServer.close(() => done()));
    await gw.close();
  }
});

test('T03 HTTP route integration: alias rejection, browser override blocked, 429 Retry-After, key endpoints 410, gateway down preserves charts', async () => {
  const SECRET = 'lr_integration_secret_abc999';
  const loggedEvents: Array<Record<string, unknown>> = [];
  const fakeLogger = {
    info: (event: string, data: Record<string, unknown>) => loggedEvents.push({ level: 'info', event, ...data }),
    warn: (event: string, data: Record<string, unknown>) => loggedEvents.push({ level: 'warn', event, ...data }),
    error: (event: string, data: Record<string, unknown>) => loggedEvents.push({ level: 'error', event, ...data }),
  };

  let mode: 'ok' | '429' | 'alias_404' = 'ok';
  const gw = await startFakeLiteroute((_req, res) => {
    if (mode === '429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '9', 'X-Request-Id': 'lr-429-id' });
      res.end(JSON.stringify({ error: { message: 'Rate limited' } }));
      return;
    }
    if (mode === 'alias_404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown alias' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Request-Id': 'lr-ok-77' });
    res.write(`data: ${JSON.stringify({ id: 'c1', model: 'alias-target-v1', choices: [{ delta: { content: 'Hello ' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'c1', model: 'alias-target-v1', choices: [{ delta: { content: 'world!' }, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  // Start real Terminal server with Literoute configured via process.env
  const prevEnv = {
    AI_GATEWAY_ENABLED: process.env.AI_GATEWAY_ENABLED,
    LITEROUTE_BASE_URL: process.env.LITEROUTE_BASE_URL,
    LITEROUTE_API_KEY: process.env.LITEROUTE_API_KEY,
    LITEROUTE_ALLOWED_ALIASES: process.env.LITEROUTE_ALLOWED_ALIASES,
  };
  process.env.AI_GATEWAY_ENABLED = '1';
  process.env.LITEROUTE_BASE_URL = gw.baseUrl;
  process.env.LITEROUTE_API_KEY = SECRET;
  process.env.LITEROUTE_ALLOWED_ALIASES = 'terminal-assistant,terminal-fast';

  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;

  try {
    // Establish same-origin browser session + CSRF
    const sessRes = await fetch(`${base}/api/session`, { method: 'POST', headers: { Origin: base } });
    assert.equal(sessRes.status, 200);
    const cookie = (sessRes.headers.get('set-cookie') || '').split(';')[0];
    const { csrfToken } = (await sessRes.json()) as { csrfToken: string };
    const authRead = { Cookie: cookie };
    const authWrite = { Cookie: cookie, Origin: base, 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' };

    // 1. GET /api/ai/providers advertises ONLY approved Literoute aliases, keyEditingEnabled: false, zero secrets
    const provRes = await fetch(`${base}/api/ai/providers`, { headers: authRead });
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as Record<string, unknown>;
    assert.equal(provJson.defaultProvider, 'literoute');
    assert.equal(provJson.keyEditingEnabled, false);
    assert.ok(!JSON.stringify(provJson).includes(SECRET));
    const provList = provJson.providers as Array<{ id: string; available: boolean; models: Array<{ id: string }> }>;
    assert.equal(provList.length, 1);
    assert.equal(provList[0].id, 'literoute');
    assert.deepEqual(provList[0].models.map((m) => m.id), ['terminal-assistant', 'terminal-fast']);

    // 2. PUT & DELETE /api/ai/key (and /api/v1/ai/key) return 410 Gone migration response
    for (const p of ['/api/ai/key', '/api/v1/ai/key']) {
      const putRes = await fetch(`${base}${p}`, {
        method: 'PUT',
        headers: authWrite,
        body: JSON.stringify({ provider: 'omniroute', key: 'some-old-key-1234' }),
      });
      assert.equal(putRes.status, 410);
      const putBody = (await putRes.json()) as { code: string };
      assert.equal(putBody.code, 'ai_key_management_migrated');

      const delRes = await fetch(`${base}${p}`, { method: 'DELETE', headers: authWrite });
      assert.equal(delRes.status, 410);
    }

    // 3. Unapproved alias rejected locally (400, 0 upstream requests)
    const badAlias = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({
        provider: 'literoute',
        model: 'gpt-4o-direct-unauthorized',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    assert.equal(badAlias.status, 400);
    const badAliasBody = (await badAlias.json()) as { code: string };
    assert.equal(badAliasBody.code, 'alias_not_allowed');
    assert.equal(gw.requests.length, 0);

    // 4. Direct provider request rejected (no direct fallback!)
    const directProv = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    assert.equal(directProv.status, 400);
    assert.equal(gw.requests.length, 0);

    // 5. Browser attempting to override baseUrl/apiKey/userId cannot redirect upstream
    const streamRes = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: { ...authWrite, Accept: 'text/event-stream' },
      body: JSON.stringify({
        provider: 'literoute',
        model: 'terminal-assistant',
        stream: true,
        baseUrl: 'https://evil.example.com',
        apiKey: 'fake-browser-key',
        messages: [{ role: 'user', content: 'Analyze SPY' }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(streamRes.headers.get('x-accel-buffering'), 'no');
    const sseEvents = parseSseText(await streamRes.text());
    assert.ok(sseEvents.some((e) => e.event === 'delta'));
    const doneEv = sseEvents.find((e) => e.event === 'done');
    assert.ok(doneEv && typeof doneEv.data === 'object');
    assert.equal((doneEv.data as Record<string, unknown>).reply, 'Hello world!');
    assert.equal(gw.requests.length, 1);
    assert.equal(gw.requests[0].headers.authorization, `Bearer ${SECRET}`, 'Server key must always be used');

    // 6. Preserved non-streaming JSON shape on POST /api/ai/chat
    const jsonRes = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({
        model: 'terminal-fast',
        messages: [{ role: 'user', content: 'Quick check' }],
      }),
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as Record<string, unknown>;
    assert.equal(jsonBody.reply, 'Hello world!');
    assert.equal(jsonBody.provider, 'literoute');
    assert.equal(jsonBody.model, 'terminal-fast');
    assert.equal(jsonBody.upstreamRequestId, 'lr-ok-77');

    // 7. 429 with Retry-After propagated verbatim
    mode = '429';
    const rlRes = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({ model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(rlRes.status, 429);
    assert.equal(rlRes.headers.get('retry-after'), '9');
    const rlBody = (await rlRes.json()) as { retryAfterSeconds: number };
    assert.equal(rlBody.retryAfterSeconds, 9);

    // 8. Gateway stopped -> AI returns clear 503 ai_unavailable while charts/health keep working
    await gw.close();
    const downRes = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({ model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(downRes.status, 503);
    const downBody = (await downRes.json()) as { code: string; error: string };
    assert.equal(downBody.code, 'ai_unavailable');
    assert.match(downBody.error, /unavailable/i);

    // Charts / market endpoints continue working normally when AI gateway is down!
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const optRes = await fetch(`${base}/api/options?symbol=BINANCE:DOGEUSDT`);
    assert.equal(optRes.status, 200);

    // 9. Feature flag AI_GATEWAY_ENABLED=0 disables AI cleanly without falling back
    process.env.AI_GATEWAY_ENABLED = '0';
    const flagRes = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: authWrite,
      body: JSON.stringify({ model: 'terminal-assistant', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(flagRes.status, 503);
    const flagBody = (await flagRes.json()) as { code: string };
    assert.equal(flagBody.code, 'ai_unavailable');

    // Verify fakeLogger usage check (never logs prompt or secret)
    const loggedStr = JSON.stringify(loggedEvents);
    assert.ok(!loggedStr.includes(SECRET));
    assert.ok(!loggedStr.includes('Analyze SPY'));
    void fakeLogger;
  } finally {
    server.close();
    await gw.close().catch(() => {});
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('T03 static egress & bundle audit: zero direct provider URLs/SDKs in AI runtime and zero key UI in browser bundle', async () => {
  const root = process.cwd();
  const aiFiles = [
    'lib/ai-assistant.mjs',
    'lib/literoute-client.ts',
    'services/ai-routes.mjs',
    'public/js/ai-chat.js',
  ];
  for (const rel of aiFiles) {
    const content = await readFile(path.join(root, rel), 'utf8');
    assert.ok(!content.includes('@google/genai'), `${rel} must not import @google/genai`);
    assert.ok(!content.includes('api.groq.com'), `${rel} must not call api.groq.com`);
    assert.ok(!content.includes('openrouter.ai'), `${rel} must not call openrouter.ai`);
    assert.ok(!content.includes('generativelanguage.googleapis.com'), `${rel} must not call Gemini directly`);
    assert.ok(!content.includes('host.docker.internal:20128'), `${rel} must not hardcode legacy OmniRoute URL`);
  }

  const browserAi = await readFile(path.join(root, 'public/js/ai-chat.js'), 'utf8');
  assert.ok(!browserAi.includes('/api/ai/key'), 'Browser AI chat must not call /api/ai/key after cutover');
  assert.ok(!browserAi.includes('GEMINI_API_KEY'), 'Browser AI chat must not reference direct provider keys');
  assert.ok(!browserAi.includes('GROQ_API_KEY'), 'Browser AI chat must not reference direct provider keys');
  assert.ok(!browserAi.includes('OPENROUTER_API_KEY'), 'Browser AI chat must not reference direct provider keys');
  assert.ok(!browserAi.includes('LITEROUTE_API_KEY'), 'Browser bundle must never embed or ask for LITEROUTE_API_KEY');
});
