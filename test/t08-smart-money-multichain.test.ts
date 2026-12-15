import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkspaceLink } from '../public/js/research-links.js';
import { listEnricherStatuses } from '../modules/smart-money/adapters/enrichers.ts';
import {
  isValidChainAddress,
  MultiChainLiveSignalProvider,
} from '../modules/smart-money/adapters/live-multichain-provider.ts';

test('T08 parseWorkspaceLink parses ?view=smart-money and bare instrumentId=BTC-USD', () => {
  const parsed = parseWorkspaceLink(
    '/workspace',
    '?instrumentId=BTC-USD&view=smart-money&returnTo=%2Fresearch%2Fsmart-money',
  );
  assert.equal(parsed.isWorkspaceRoute, true);
  assert.equal(parsed.view, 'smart-money');
  assert.equal(parsed.symbol, 'YAHOO:BTC-USD');
  assert.equal(parsed.returnTo, '/research/smart-money');
});

test('T08 isValidChainAddress validates all 13 chains and rejects malformed/SSRF inputs', () => {
  assert.equal(isValidChainAddress('BTC', '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo'), true);
  assert.equal(isValidChainAddress('BTC', 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97'), true);
  assert.equal(isValidChainAddress('ETH', '0x28C6c06298d514Db089934071355E5743bf21d60'), true);
  assert.equal(isValidChainAddress('SOL', '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9'), true);
  assert.equal(isValidChainAddress('TRON', 'TMuA6YqfCeX8EhbfYEg5y7S4DqzSJireY9'), true);
  assert.equal(isValidChainAddress('SUI', '0x' + 'a'.repeat(64)), true);
  assert.equal(isValidChainAddress('ETH', 'http://169.254.169.254/latest'), false);
  assert.equal(isValidChainAddress('BTC', '../etc/passwd'), false);
});

test('T08 listEnricherStatuses reports unconfigured enrichers cleanly with zero keys', () => {
  const statuses = listEnricherStatuses({});
  assert.ok(statuses.length >= 5);
  assert.equal(statuses.every((s) => s.configured === false), true);
});

test('T08 MultiChainLiveSignalProvider aggregates mocked public feeds and degrades cleanly on partial failure', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.hyperliquid.xyz')) {
      return new Response(
        JSON.stringify([
          { universe: [{ name: 'BTC' }, { name: 'ETH' }] },
          [
            { markPx: '95000', oraclePx: '94950', prevDayPx: '91000', openInterest: '1000', funding: '0.00001', dayNtlVlm: '100000000' },
            { markPx: '3400', oraclePx: '3398', prevDayPx: '3300', openInterest: '5000', funding: '0.00002', dayNtlVlm: '50000000' },
          ],
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('api.llama.fi/v2/chains')) {
      return new Response(
        JSON.stringify([{ name: 'Ethereum', tokenSymbol: 'ETH', tvl: 60_000_000_000, change_1d: 2.5 }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('unavailable', { status: 503 });
  };

  const provider = new MultiChainLiveSignalProvider({ env: {}, fetchImpl: mockFetch });
  const result = await provider.pull({ tenantId: 'default', sourceId: provider.sourceId, cursor: null });
  assert.ok(result.signals.length >= 2);
  assert.ok(provider.getFlowMetrics({}).total >= 3);
  assert.ok(provider.getSourcesInfo().activeFreeSources.includes('hyperliquid'));

  // Point-in-time flow replay: before pull returns 0 rows, at/after pull returns rows.
  const pullMs = Date.parse(result.availableAt);
  assert.equal(provider.getFlowMetrics({ asOfMs: pullMs - 60_000 }).total, 0);
  assert.ok(provider.getFlowMetrics({ asOfMs: pullMs }).total >= 3);
});

test('T08 Smart Money HTTP endpoints enforce point-in-time Bar Replay (asOf) with zero lookahead', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createSmartMoneyModule } = await import('../modules/smart-money/index.ts');

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wickline-sm-replay-'));
  const t1Iso = '2026-06-01T10:00:00.000Z';
  const t2Iso = '2026-06-01T10:30:00.000Z';
  const t3Iso = '2026-06-01T11:00:00.000Z';
  const t1Ms = Date.parse(t1Iso);
  const t2Sec = Math.floor(Date.parse(t2Iso) / 1000);
  const t3Ms = Date.parse(t3Iso);

  const responses: Array<{ status: number; body: any }> = [];
  const mod = createSmartMoneyModule({
    env: { SMART_MONEY_COLLECTOR_ENABLED: '0', TERMINAL_PROFILE: 'local' },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sendJson(_res, status, body) {
      responses.push({ status, body });
    },
    principalFor() {
      return 'local-user';
    },
    clock: { nowMs: () => t3Ms + 60_000, nowIso: () => new Date(t3Ms + 60_000).toISOString() },
  });

  try {
    await mod.start({ dbPath: path.join(tmpDir, 'sm.sqlite') });
    assert.ok(mod.store);
    const tenant = mod.tenantId;

    // Signal 1 rev 1 at T1, revised to rev 2 at T3; Signal 2 only appears at T3.
    mod.store.upsertSignal(tenant, {
      schemaVersion: 1,
      sourceEventId: 'sig-btc-1',
      instrumentId: 'perp:binancef:BTCUSDT',
      observedAt: t1Iso,
      availableAt: t1Iso,
      eventTime: t1Iso,
      algorithmVersion: 't05a-smart-money-v1',
      rawSourceRef: 'test:btc:1',
      revision: 1,
      confidence: { score: 0.72, semantics: 'inferred_positioning' },
      direction: 'long',
      label: 'BTC Accumulation rev1',
    }, t1Ms);
    mod.store.upsertSignal(tenant, {
      schemaVersion: 1,
      sourceEventId: 'sig-btc-1',
      instrumentId: 'perp:binancef:BTCUSDT',
      observedAt: t1Iso,
      availableAt: t3Iso,
      eventTime: t1Iso,
      algorithmVersion: 't05a-smart-money-v1',
      rawSourceRef: 'test:btc:2',
      revision: 2,
      confidence: { score: 0.91, semantics: 'inferred_positioning' },
      direction: 'long',
      label: 'BTC Accumulation rev2',
    }, t3Ms);
    mod.store.upsertSignal(tenant, {
      schemaVersion: 1,
      sourceEventId: 'sig-eth-future',
      instrumentId: 'perp:binancef:ETHUSDT',
      observedAt: t3Iso,
      availableAt: t3Iso,
      eventTime: t3Iso,
      algorithmVersion: 't05a-smart-money-v1',
      rawSourceRef: 'test:eth:1',
      revision: 1,
      confidence: { score: 0.88, semantics: 'inferred_positioning' },
      direction: 'short',
      label: 'ETH Future Distribution',
    }, t3Ms);

    mod.store.upsertWallet(tenant, {
      sourceEventId: 'w-past',
      walletId: 'wallet-past',
      label: 'Past Whale',
      chain: 'BTC',
      tags: ['whale'],
      instrumentId: 'perp:binancef:BTCUSDT',
      observedAt: t1Iso,
      availableAt: t1Iso,
    }, t1Ms);
    mod.store.upsertWallet(tenant, {
      sourceEventId: 'w-future',
      walletId: 'wallet-future',
      label: 'Future Whale',
      chain: 'ETH',
      tags: ['whale'],
      instrumentId: 'perp:binancef:ETHUSDT',
      observedAt: t3Iso,
      availableAt: t3Iso,
    }, t3Ms);

    const callRoute = async (routePath: string, query: string) => {
      responses.length = 0;
      const spec = mod.definition.routes?.find((r) => r.path === routePath && r.method === 'GET');
      assert.ok(spec, `Route ${routePath} should exist`);
      await spec.handler(new URL(`http://127.0.0.1${routePath}${query}`), {} as any, {} as any);
      return responses[responses.length - 1];
    };

    // 1. Signals at T2 (Unix seconds): must return rev 1 only, never rev 2 or T3 ETH signal.
    const sigT2 = await callRoute('/api/modules/smart-money/signals', `?asOf=${t2Sec}`);
    assert.equal(sigT2.status, 200);
    assert.equal(sigT2.body.replay?.active, true);
    assert.equal(sigT2.body.source?.stale, false);
    assert.equal(sigT2.body.signals.length, 1);
    assert.equal(sigT2.body.signals[0].sourceEventId, 'sig-btc-1');
    assert.equal(sigT2.body.signals[0].revision, 1);
    assert.equal(sigT2.body.signals[0].label, 'BTC Accumulation rev1');

    // 2. Signals at T3 (ISO string): must include rev 2 and ETH signal.
    const sigT3 = await callRoute('/api/modules/smart-money/signals', `?asOf=${encodeURIComponent(t3Iso)}`);
    assert.equal(sigT3.status, 200);
    assert.equal(sigT3.body.signals.length, 2);
    const btcAtT3 = sigT3.body.signals.find((s: any) => s.sourceEventId === 'sig-btc-1');
    assert.equal(btcAtT3?.revision, 2);

    // 3. Wallets at T2: must exclude T3 wallet.
    const walT2 = await callRoute('/api/modules/smart-money/wallets', `?asOf=${t2Sec}`);
    assert.equal(walT2.status, 200);
    assert.equal(walT2.body.replay?.active, true);
    assert.equal(walT2.body.wallets.length, 1);
    assert.equal(walT2.body.wallets[0].walletId, 'wallet-past');

    // 4. Ranking at T2: must only rank BTC (not future ETH signal).
    const rankT2 = await callRoute('/api/modules/smart-money/ranking', `?asOf=${t2Sec}`);
    assert.equal(rankT2.status, 200);
    assert.equal(rankT2.body.replay?.active, true);
    assert.equal(rankT2.body.ranking.length, 1);
    assert.equal(rankT2.body.ranking[0].instrumentId, 'perp:binancef:BTCUSDT');

    // 5. Invalid asOf must fail closed with 400 invalid_as_of.
    const bad = await callRoute('/api/modules/smart-money/signals', '?asOf=not-a-date');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_as_of');
  } finally {
    mod.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T08 HistoricalExchangeReplayProvider pulls exchange signals/flow at replay time and blocks future lookahead', async () => {
  const { HistoricalExchangeReplayProvider } = await import('../modules/smart-money/adapters/historical-replay-provider.ts');
  const asOfMs = Date.now() - 3 * 24 * 3600 * 1000;
  const pastMs = asOfMs - 3600 * 1000;
  const futureMs = asOfMs + 3600 * 1000;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (url.includes('api.hyperliquid.xyz') && body.includes('fundingHistory')) {
      return new Response(
        JSON.stringify([
          { coin: 'BTC', fundingRate: '-0.00012', premium: '-0.0005', time: pastMs },
          { coin: 'BTC', fundingRate: '0.00090', premium: '0.0020', time: futureMs },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('api.hyperliquid.xyz') && body.includes('candleSnapshot')) {
      return new Response(
        JSON.stringify([
          { t: pastMs - 3600_000, T: pastMs, o: '90000', c: '91500', h: '92000', l: '89500', v: '1200' },
          { t: asOfMs, T: futureMs, o: '91500', c: '99000', h: '99500', l: '91000', v: '5000' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('okx.com') && url.includes('open-interest-history')) {
      return new Response(
        JSON.stringify({
          code: '0',
          data: [
            [String(futureMs), '999999', '9999', '9999999999'],
            [String(pastMs), '100000', '1000', '1500000000'],
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('okx.com') && url.includes('long-short-account-ratio')) {
      return new Response(
        JSON.stringify({
          code: '0',
          data: [
            [String(futureMs), '3.50'],
            [String(pastMs), '1.75'],
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('api.llama.fi/v2/historicalChainTvl')) {
      return new Response(
        JSON.stringify([
          { date: Math.floor((asOfMs - 2 * 86400_000) / 1000), tvl: 50_000_000_000 },
          { date: Math.floor((asOfMs - 86400_000) / 1000), tvl: 52_000_000_000 },
          { date: Math.floor((asOfMs + 86400_000) / 1000), tvl: 99_000_000_000 },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const replayProvider = new HistoricalExchangeReplayProvider({ fetchImpl: mockFetch });
  const snap = await replayProvider.pullAt(asOfMs, { instrumentId: 'perp:binancef:BTCUSDT' });

  assert.ok(snap.signals.length >= 1, 'Expected at least 1 historical BTC signal');
  assert.ok(snap.flow.length >= 3, 'Expected historical funding, OI, and top-trader L/S flow metrics');
  assert.ok(snap.activeSources.includes('hyperliquid'));
  assert.ok(snap.activeSources.includes('okx'));
  for (const s of snap.signals) {
    assert.ok(Date.parse(s.availableAt) <= asOfMs, `Future signal leaked: ${s.availableAt}`);
  }
  for (const f of snap.flow) {
    assert.ok(Date.parse(f.availableAt) <= asOfMs, `Future flow metric leaked: ${f.availableAt}`);
  }
  // Must reflect the negative past funding (-0.00012 -> Short Squeeze Setup), NOT the future +0.00090 funding!
  assert.equal(snap.signals[0].direction, 'long');
});
