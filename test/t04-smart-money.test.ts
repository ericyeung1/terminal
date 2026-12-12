// T04 Smart Money presentation suite (read-only adapter + UI model):
// - fixed endpoint allowlist, bounded query validation, no arbitrary upstream proxy
// - configured/degraded/unavailable behavior never breaks the Terminal
// - session-scoped tenant binding (two sessions never share an upstream tenant)
// - filter/pagination parity, invalid instrumentId rejection, arbitrary-path 404
// - deterministic fake mode, dedupe by sourceEventId/revision
// - click-to-chart epoch SECONDS + validated StratLab deep links
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SMART_MONEY_ENDPOINTS,
  buildSmartMoneyUpstreamUrl,
  createSmartMoneyRoutes,
  degradedSmartMoneyEnvelope,
  getSmartMoneyView,
  parseSmartMoneyQuery,
  resolveSmartMoneyConfig,
} from '../services/smart-money-adapter.mjs';
import {
  buildSignalResearchLinks,
  buildSignalWorkspacePath,
  describeFreshness,
  isWalletPinned,
  mergeSmartMoneyEvents,
  resolveSavedView,
  resolveSignalChartTarget,
  signalToChartMarker,
} from '../public/js/smart-money-model.js';
import { startServer } from '../server.mjs';

const API_TOKEN = 't04-smart-money-scoped-token-2f8c1a';
const SERVICE_KEY = 'stratlab-terminal-service-key-t04-secret';
const AS_OF = '2026-03-08T14:30:00Z';

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

function startFakeStratLab() {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method || '', url: req.url || '', headers: req.headers });
    const url = new URL(req.url || '/', 'http://fake');
    const view = url.pathname.endsWith('/signals')
      ? 'signals'
      : url.pathname.endsWith('/wallets')
        ? 'wallets'
        : url.pathname.endsWith('/flow')
          ? 'flow'
          : 'ranking';
    const limit = Number(url.searchParams.get('limit') || 25);
    const offset = Number(url.searchParams.get('offset') || 0);
    const eventMs = Date.parse(AS_OF);
    const signal = {
      sourceEventId: 'upstream-sig-1',
      instrumentId: 'eq:nasdaq:AAPL',
      observedAt: AS_OF,
      availableAt: '2026-03-08T14:30:45Z',
      eventTime: AS_OF,
      algorithmVersion: 'upstream-v1',
      rawSourceRef: 'upstream:signal:1',
      revision: 1,
      confidence: { score: 0.72, semantics: 'inferred_positioning' },
      direction: 'long',
      label: 'Upstream LONG',
      strategyId: 'strategy_1',
      backtestId: 'backtest_1',
      datasetId: 'dataset_1',
    };
    const wallet = {
      sourceEventId: 'upstream-wallet-1',
      walletId: 'wallet_1',
      label: 'Upstream wallet',
      observedAt: AS_OF,
      availableAt: AS_OF,
      instrumentId: 'eq:nasdaq:AAPL',
      positioning: { label: 'accumulating (inferred)', confidence: { score: 0.6, semantics: 'inferred_positioning' } },
    };
    const flow = {
      sourceEventId: 'upstream-flow-1',
      instrumentId: 'perp:binancef:1000PEPEUSDT',
      observedAt: AS_OF,
      availableAt: AS_OF,
      metric: 'funding_rate',
      value: 0.0001,
      unit: 'ratio',
      window: '1h',
      confidence: { score: 0.6, semantics: 'inferred_positioning' },
    };
    const ranking = {
      rank: 1 + offset,
      instrumentId: 'eq:nasdaq:AAPL',
      displaySymbol: 'AAPL',
      score: 0.88,
      scoreSemantics: 'inferred_positioning',
      observedAt: AS_OF,
      availableAt: AS_OF,
      sourceEventId: `upstream-ranking-${offset}`,
    };
    const items = view === 'signals' ? [signal] : view === 'wallets' ? [wallet] : view === 'flow' ? [flow] : [ranking];
    const filters: Record<string, unknown> = {};
    for (const key of ['instrumentId', 'window', 'direction', 'metric']) {
      const value = url.searchParams.get(key);
      if (value) filters[key] = value;
    }
    if (url.searchParams.has('minScore')) filters.minScore = Number(url.searchParams.get('minScore'));
    const envelope = {
      schemaVersion: 1,
      view,
      source: {
        id: 'stratlab',
        label: 'StratLab Smart Money',
        status: 'ok',
        asOf: AS_OF,
        fetchedAt: new Date(eventMs).toISOString().replace(/\.000Z$/, 'Z'),
        stale: false,
        latencyMs: 4,
      },
      filters,
      pagination: { limit, offset, total: 42, hasMore: offset + limit < 42 },
      warnings: [],
      [view]: items,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(envelope));
  });
  return new Promise<{ baseUrl: string; requests: Recorded[]; close: () => Promise<void> }>((resolve) => {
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

test('T04 config accepts only an http(s) base URL without credentials/query and the fixed allowlist', () => {
  assert.deepEqual(Object.values(SMART_MONEY_ENDPOINTS), [
    '/api/smart-money/wallets',
    '/api/smart-money/signals',
    '/api/smart-money/flow',
    '/api/smart-money/rankings',
  ]);

  const ok = resolveSmartMoneyConfig({
    STRATLAB_BASE_URL: 'https://stratlab.internal.example/base/',
    STRATLAB_SERVICE_KEY: SERVICE_KEY,
    STRATLAB_SMART_MONEY_TIMEOUT_MS: '2500',
  });
  assert.equal(ok.configured, true);
  assert.equal(ok.baseUrl, 'https://stratlab.internal.example/base');
  assert.equal(ok.timeoutMs, 2500);

  assert.equal(resolveSmartMoneyConfig({ STRATLAB_BASE_URL: 'https://user:pass@stratlab.example', STRATLAB_SERVICE_KEY: SERVICE_KEY }).configured, false);
  assert.equal(resolveSmartMoneyConfig({ STRATLAB_BASE_URL: 'https://stratlab.example?x=1', STRATLAB_SERVICE_KEY: SERVICE_KEY }).configured, false);
  assert.equal(resolveSmartMoneyConfig({ STRATLAB_BASE_URL: 'ftp://stratlab.example', STRATLAB_SERVICE_KEY: SERVICE_KEY }).configured, false);
  assert.equal(resolveSmartMoneyConfig({ STRATLAB_BASE_URL: 'https://stratlab.example' }).configured, false);

  assert.throws(() => buildSmartMoneyUpstreamUrl(ok, 'admin', { limit: 1, offset: 0, filters: {} }));
});

test('T04 query parsing clamps limits, rejects unsafe instrumentIds, and forwards only allowlisted filters', () => {
  const parsed = parseSmartMoneyQuery(new URLSearchParams('limit=999&offset=-4&window=1h&direction=long&minScore=0.5&path=/etc/passwd'));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('expected parsed query');
  const q = parsed.query!;
  assert.equal(q.limit, 100);
  assert.equal(q.offset, 0);
  assert.deepEqual(q.filters, { window: '1h', direction: 'long', minScore: 0.5 });

  const bad = parseSmartMoneyQuery(new URLSearchParams('instrumentId=../../etc/passwd'));
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);
  assert.equal(bad.code, 'invalid_instrument_id');

  assert.equal(parseSmartMoneyQuery(new URLSearchParams('minScore=2')).ok, false);
  assert.equal(parseSmartMoneyQuery(new URLSearchParams('metric=secret')).ok, false);
});

const fake = await startFakeStratLab();

process.env.TERMINAL_API_TOKEN = API_TOKEN;
process.env.TERMINAL_PROFILE = 'local';
process.env.STRATLAB_BASE_URL = fake.baseUrl;
process.env.STRATLAB_SERVICE_KEY = SERVICE_KEY;
delete process.env.STRATLAB_SMART_MONEY_FAKE;
delete process.env.ALLOWED_ORIGINS;

const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;

test.after(async () => {
  server.close();
  await fake.close();
  for (const key of ['TERMINAL_API_TOKEN', 'STRATLAB_BASE_URL', 'STRATLAB_SERVICE_KEY']) delete process.env[key];
});

async function mintSession(): Promise<string> {
  const res = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { Origin: base, Authorization: `Bearer ${API_TOKEN}` },
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  assert.ok(cookie, 'session must set a cookie');
  return cookie!.split(';')[0];
}

test('T04 two browser sessions are bound to distinct upstream tenants and never forward the raw session', async () => {
  const cookieA = await mintSession();
  const cookieB = await mintSession();
  assert.notEqual(cookieA, cookieB);

  const before = fake.requests.length;
  const a = await fetch(`${base}/api/smart-money/signals?limit=2`, { headers: { Cookie: cookieA } });
  const b = await fetch(`${base}/api/v1/smart-money/signals?limit=2`, { headers: { Cookie: cookieB } });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);

  const calls = fake.requests.slice(before);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /^\/api\/smart-money\/signals\?/);
  assert.equal(calls[0].headers.authorization, `Bearer ${SERVICE_KEY}`);
  const tenantA = String(calls[0].headers['x-smart-money-tenant']);
  const tenantB = String(calls[1].headers['x-smart-money-tenant']);
  assert.match(tenantA, /^tnt_[a-f0-9]{20}$/);
  assert.notEqual(tenantA, tenantB, 'different sessions must not share a Smart Money tenant');
  assert.ok(!tenantA.includes(cookieA.split('=')[1]), 'raw session id must not be forwarded upstream');

  const body = (await a.json()) as any;
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.view, 'signals');
  assert.equal(body.signals[0].sourceEventId, 'upstream-sig-1');
  assert.equal(body.signals[0].availableAt, '2026-03-08T14:30:45Z');
});

test('T04 pagination/filter parity, unknown paths 404, and invalid instrumentId 400 without upstream calls', async () => {
  const cookie = await mintSession();
  const before = fake.requests.length;

  const filtered = await fetch(`${base}/api/smart-money/signals?limit=5&offset=10&instrumentId=eq%3Anasdaq%3AAAPL&direction=long&minScore=0.5`, {
    headers: { Cookie: cookie },
  });
  assert.equal(filtered.status, 200);
  const body = (await filtered.json()) as any;
  assert.equal(body.pagination.limit, 5);
  assert.equal(body.pagination.offset, 10);
  assert.equal(body.filters.instrumentId, 'eq:nasdaq:AAPL');
  assert.equal(body.filters.direction, 'long');
  assert.equal(body.filters.minScore, 0.5);

  const lastCall = fake.requests[fake.requests.length - 1];
  assert.match(lastCall.url, /limit=5/);
  assert.match(lastCall.url, /offset=10/);
  assert.match(lastCall.url, /instrumentId=eq%3Anasdaq%3AAAPL/);

  const unknown = await fetch(`${base}/api/smart-money/admin`, { headers: { Cookie: cookie } });
  assert.equal(unknown.status, 404);

  const countBeforeBad = fake.requests.length;
  const bad = await fetch(`${base}/api/smart-money/signals?instrumentId=not-a-canonical-id`, { headers: { Cookie: cookie } });
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as any;
  assert.equal(badBody.code, 'invalid_instrument_id');
  assert.equal(fake.requests.length, countBeforeBad, 'invalid input must not reach StratLab');
});

test('T04 unconfigured and failing upstreams return HTTP 200 degraded envelopes, not thrown errors', async () => {
  const query = { limit: 25, offset: 0, filters: {} };
  const degraded = degradedSmartMoneyEnvelope('signals', query, { status: 'unavailable', reason: 'not configured', nowMs: Date.parse(AS_OF) });
  assert.equal(degraded.source.status, 'unavailable');
  assert.deepEqual(degraded.signals, []);

  const unconfigured = await getSmartMoneyView('signals', {
    principal: 'session:abc',
    query,
    config: resolveSmartMoneyConfig({ STRATLAB_BASE_URL: '', STRATLAB_SERVICE_KEY: '' }),
    nowMs: () => Date.parse(AS_OF),
  });
  assert.equal(unconfigured.source.status, 'unavailable');
  assert.match(String(unconfigured.source.reason), /not configured/i);

  const failing = await getSmartMoneyView('signals', {
    principal: 'session:abc',
    query,
    config: resolveSmartMoneyConfig({ STRATLAB_BASE_URL: fake.baseUrl, STRATLAB_SERVICE_KEY: SERVICE_KEY }),
    fetchImpl: async () => { throw new Error('boom'); },
    nowMs: () => Date.parse(AS_OF),
  });
  assert.equal(failing.source.status, 'unavailable');
  assert.equal((failing.signals || []).length, 0);

  let sent: any = null;
  const handler = createSmartMoneyRoutes({
    env: {},
    sendJson: (_res: unknown, status: number, body: unknown) => { sent = { status, body }; },
    principalFor: () => 'session:abc',
  });
  const req = { method: 'GET', headers: {}, _requestId: 'req-1' } as any;
  const handled = await handler(new URL('http://local/api/smart-money/signals'), req, {} as any);
  assert.equal(handled, true);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.source.status, 'unavailable');
});

test('T04 deterministic fake mode is stable and explicitly labelled', async () => {
  const config = resolveSmartMoneyConfig({ STRATLAB_SMART_MONEY_FAKE: '1' });
  assert.equal(config.fake, true);
  const one = await getSmartMoneyView('signals', { principal: 'session:x', query: { limit: 3, offset: 0, filters: {} }, config, nowMs: () => Date.parse(AS_OF) });
  const two = await getSmartMoneyView('signals', { principal: 'session:x', query: { limit: 3, offset: 0, filters: {} }, config, nowMs: () => Date.parse(AS_OF) });
  assert.deepEqual(one, two);
  assert.equal(one.source.id, 'stratlab-fake');
  assert.equal(one.signals!.length, 3);
  assert.ok(one.warnings.some((w) => /fixture/i.test(w)));
});

test('T04 model dedupes by sourceEventId/revision, converts to epoch seconds, and validates deep links', () => {
  const older = {
    sourceEventId: 'sig-1', instrumentId: 'eq:nasdaq:AAPL', observedAt: AS_OF, availableAt: '2026-03-08T14:30:05Z',
    eventTime: AS_OF, revision: 1, confidence: { score: 0.5, semantics: 'inferred_positioning' }, direction: 'long', label: 'LONG 50%',
    strategyId: 'strategy_1', backtestId: 'backtest_1', datasetId: 'dataset_1',
  };
  const newer = { ...older, revision: 2, label: 'LONG 72%', confidence: { score: 0.72, semantics: 'inferred_positioning' } };
  const merged = mergeSmartMoneyEvents([older], [newer]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].label, 'LONG 72%');

  const marker = signalToChartMarker(newer)!;
  assert.equal(marker.instrumentId, 'eq:nasdaq:AAPL');
  assert.equal(marker.availableAt, '2026-03-08T14:30:05Z');
  assert.equal(Number.isInteger(marker.time), true);
  assert.ok(marker.time > 0 && marker.time < 1e11, 'chart marker time must be epoch seconds');
  assert.equal(marker.time, Math.floor(Date.parse(AS_OF) / 1000));

  const target = resolveSignalChartTarget(newer)!;
  assert.equal(target.symbol, 'YAHOO:AAPL');
  assert.equal(target.time, marker.time);

  const workspace = buildSignalWorkspacePath(newer, { baseUrl: 'https://stratlab.example', returnTo: '/workspace?instrumentId=eq:nasdaq:AAPL' })!;
  assert.match(workspace.workspacePath, /^\/workspace\?/);
  assert.match(workspace.workspacePath, /instrumentId=eq%3Anasdaq%3AAAPL/);
  assert.match(workspace.workspacePath, /signalId=sig-1/);
  assert.equal(workspace.research.strategy, 'https://stratlab.example/research/strategies/strategy_1?returnTo=%2Fworkspace%3FinstrumentId%3Deq%3Anasdaq%3AAAPL');
  assert.match(workspace.research.backtest!, /returnTo=%2Fworkspace/);

  assert.equal(signalToChartMarker({ ...newer, instrumentId: 'not-canonical' }), null);
  assert.deepEqual(buildSignalResearchLinks({ ...newer, strategyId: '../../etc/passwd' }), { strategy: null, backtest: '/research/backtests/backtest_1', dataset: '/research/datasets/dataset_1' });
  assert.equal(describeFreshness({ status: 'stale', stale: true, fetchedAt: AS_OF }, Date.parse(AS_OF) + 90_000).label, 'Stale');

  const resolvedView = resolveSavedView([
    { id: 'sv-1', name: 'Pinned', view: 'wallets', filters: { pinnedOnly: true, window: '1h' } },
  ], 'sv-1')!;
  assert.equal(resolvedView.view, 'wallets');
  assert.equal(resolvedView.filters.pinnedOnly, true);
  assert.equal(resolvedView.filters.window, '1h');
  assert.equal(resolveSavedView([], 'missing'), null);
  assert.equal(isWalletPinned({ walletId: 'w-1' }, ['w-1']), true);
  assert.equal(isWalletPinned({ walletId: 'w-2', pinned: true }, []), true);
  assert.equal(isWalletPinned({ walletId: 'w-3' }, ['w-1']), false);
});

test('T04 /api/smart-money/rankings route, pinnedOnly/savedViewId filters, and source preferences work end-to-end', async () => {
  const cookie = await mintSession();
  const res = await fetch(`${base}/api/smart-money/rankings?limit=5&offset=0&savedViewId=sv-1`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.view, 'ranking');
  assert.equal(body.ranking[0].instrumentId, 'eq:nasdaq:AAPL');

  const badSaved = await fetch(`${base}/api/smart-money/wallets?savedViewId=../../bad`, { headers: { Cookie: cookie } });
  assert.equal(badSaved.status, 400);
  assert.equal((await badSaved.json() as any).code, 'invalid_saved_view_id');

  const fakeCfg = resolveSmartMoneyConfig({ STRATLAB_SMART_MONEY_FAKE: '1' });
  const pinnedOnly = await getSmartMoneyView('wallets', {
    principal: 'session:x',
    query: { limit: 10, offset: 0, filters: { pinnedOnly: true } },
    config: fakeCfg,
    nowMs: () => Date.parse(AS_OF),
  });
  assert.equal(pinnedOnly.wallets!.length, 2);
  assert.ok(pinnedOnly.wallets!.every((w) => w.pinned === true));
  assert.deepEqual(pinnedOnly.preferences?.pinnedWallets, ['w-fake-1', 'w-fake-3']);
  assert.ok((pinnedOnly.preferences?.savedViews.length ?? 0) >= 3);
});

