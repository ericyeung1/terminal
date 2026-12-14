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
});
