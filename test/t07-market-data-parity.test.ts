import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeChart } from '../services/yahoo-chart.mjs';
import { createMoomooChart } from '../services/moomoo-chart.mjs';
import { offsetAt } from '../lib/tz.mjs';
import { formatInExchangeTimezone } from '../public/js/time-adapter.js';
import { CanonicalBarSchema } from '../types/contracts.ts';
import {
  AdjustmentMismatchError,
  classifyBarStatus,
  inferCalendar,
  inferSessionScope,
  stitchBarSeries,
  resolveProviderWithFallback,
  toCanonicalBar,
  assertChartBarSeconds,
} from '../lib/market-data-parity.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../types/fixtures/market-data-parity-v1.json', import.meta.url), 'utf8'),
);

test('T07 parity: exchange calendars and DST offsets align with canonical calendar contract', () => {
  for (const c of fixture.calendars) {
    assert.equal(
      inferCalendar({ exchange: c.exchange, exchangeTimezone: c.exchangeTimezone, instrumentType: c.instrumentType }),
      c.calendar,
      `calendar mismatch for ${c.name}`,
    );
    const local = formatInExchangeTimezone(c.utcSec, c.exchangeTimezone);
    assert.equal(local, c.expectedLocal, `local time mismatch for ${c.name}`);
    const off = offsetAt(c.exchangeTimezone, c.utcSec, 0);
    assert.equal(off, c.expectedOffsetSec, `offset mismatch for ${c.name}`);
  }
});

test('T07 parity: session scope distinguishes rth, extended, and 24x7 accurately', () => {
  assert.equal(inferSessionScope({ instrumentType: 'EQUITY', daily: false, prepost: false }), 'rth');
  assert.equal(inferSessionScope({ instrumentType: 'EQUITY', daily: false, prepost: true }), 'extended');
  assert.equal(inferSessionScope({ instrumentType: 'EQUITY', daily: true, prepost: true }), 'rth');
  assert.equal(inferSessionScope({ instrumentType: 'CRYPTOCURRENCY', daily: false, prepost: false }), '24x7');
  assert.equal(inferSessionScope({ instrumentType: 'CRYPTOCURRENCY', daily: true, prepost: false }), '24x7');
});

test('T07 parity: partial vs final bar status matches bar close boundary', () => {
  for (const p of fixture.partialBars) {
    assert.equal(
      classifyBarStatus(p.barOpenUtcSec, p.spacingSec, p.nowUtcSec),
      p.expectedStatus,
      `status mismatch for ${p.name}`,
    );
  }
});

test('T07 parity: time-unit guard accepts Unix epoch seconds and rejects Unix milliseconds', () => {
  const ok = assertChartBarSeconds(fixture.timeUnits.validEpochSeconds);
  assert.equal(ok, fixture.timeUnits.validEpochSeconds);
  assert.throws(
    () => assertChartBarSeconds(fixture.timeUnits.invalidEpochMilliseconds),
    /milliseconds/i,
  );
});

test('T07 parity: corporate actions guard refuses silent stitching of adjusted and unadjusted histories', () => {
  const { splitAdjustedHistory, splitDividendAdjustedTail, unadjustedTail, matchingSplitTail } = fixture.corporateActions;

  // Matching adjustment modes splice cleanly without warnings.
  const same = stitchBarSeries(splitAdjustedHistory, matchingSplitTail);
  assert.equal(same.bars.length, 3);
  assert.equal(same.adjustments, 'split');
  assert.equal(same.mixedAdjustments, false);
  assert.deepEqual(same.sources, ['yahoo']);

  // Mismatched adjustment modes MUST throw unless caller explicitly opts in with allowMixed: true.
  assert.throws(
    () => stitchBarSeries(splitAdjustedHistory, unadjustedTail),
    AdjustmentMismatchError,
  );
  assert.throws(
    () => stitchBarSeries(splitAdjustedHistory, splitDividendAdjustedTail),
    AdjustmentMismatchError,
  );

  // When explicit disclosure is requested, mixedAdjustments and warning MUST be recorded.
  const disclosed = stitchBarSeries(splitAdjustedHistory, splitDividendAdjustedTail, { allowMixed: true });
  assert.equal(disclosed.mixedAdjustments, true);
  assert.equal(disclosed.adjustments, 'mixed');
  assert.deepEqual(disclosed.sources, ['yahoo', 'moomoo']);
  assert.ok(disclosed.warnings.some((w) => /adjustment/i.test(w) && /split/.test(w) && /split\+dividend/.test(w)));
});

test('T07 parity: provider fallback records actual source and fallback provenance', async () => {
  const res = await resolveProviderWithFallback([
    {
      provider: 'moomoo',
      adjustments: 'split+dividend',
      fetch: async () => {
        throw new Error('moomoo_session_expired');
      },
    },
    {
      provider: 'yahoo',
      adjustments: 'split',
      fetch: async () => ({
        bars: fixture.corporateActions.matchingSplitTail.bars,
      }),
    },
  ]);

  assert.equal(res.provenance.provider, 'yahoo');
  assert.equal(res.provenance.requestedProvider, 'moomoo');
  assert.equal(res.provenance.fallbackUsed, true);
  assert.deepEqual(res.provenance.fallbackChain, [
    { provider: 'moomoo', reason: 'moomoo_session_expired' },
  ]);
  assert.equal(res.provenance.adjustments, 'split');
  assert.ok(Date.parse(res.provenance.retrievedAt) > 0);
});

test('T07 parity: normalizeChart attaches canonical parity metadata and converts to valid CanonicalBar', () => {
  const t1 = 1736951400; // 2025-01-15 09:30 ET (14:30 UTC)
  const t2 = 1736951700; // 2025-01-15 09:35 ET (14:35 UTC)
  const yahooJson = {
    chart: {
      result: [{
        meta: {
          symbol: 'AAPL',
          shortName: 'Apple Inc.',
          currency: 'USD',
          exchangeName: 'NMS',
          fullExchangeName: 'NasdaqGS',
          instrumentType: 'EQUITY',
          priceHint: 2,
          regularMarketPrice: 231.5,
          gmtoffset: -18000,
          exchangeTimezoneName: 'America/New_York',
        },
        timestamp: [t1, t2],
        indicators: {
          quote: [{
            open: [230.0, 231.0],
            high: [231.5, 232.0],
            low: [229.8, 230.9],
            close: [231.0, 231.5],
            volume: [120000, 95000],
          }],
        },
      }],
    },
  };

  const out = normalizeChart(yahooJson, { interval: '5m', spacing: 300, daily: false, prepost: false }, { nowSec: t2 + 120 });
  assert.equal(out.meta.provider, 'yahoo');
  assert.equal(out.meta.calendar, 'XNYS');
  assert.equal(out.meta.exchangeTimezone, 'America/New_York');
  assert.equal(out.meta.sessionScope, 'rth');
  assert.equal(out.meta.adjustments, 'split');
  assert.equal(out.meta.lastBarStatus, 'partial');
  assert.ok(typeof out.meta.retrievedAt === 'string' && out.meta.retrievedAt.endsWith('Z'));

  const canonical = toCanonicalBar({
    instrumentId: 'eq:nasdaq:AAPL',
    interval: '5m',
    bar: out.bars[0],
    meta: out.meta,
    spacingSec: 300,
    nowSec: t2 + 120,
  });
  const parsed = CanonicalBarSchema.parse(canonical);
  assert.equal(parsed.status, 'final');
  assert.equal(parsed.provider, 'yahoo');
  assert.equal(parsed.adjustments, 'split');
  assert.equal(parsed.calendar, 'XNYS');
});

test('T07 parity: moomooChart records forward-adjusted provenance and converts ms keys to epoch seconds', async () => {
  const t1Ms = 1736951400 * 1000;
  const { moomooChart } = createMoomooChart({
    MOOMOO_KTYPE: { '5m': 6, '1D': 2 },
    offsetAt,
    moomooRestGet: async () => ({
      volume_precision: 0,
      kline_list: [{
        time_key: t1Ms,
        name: 'Apple Inc.',
        open_price: 230,
        high_price: 232,
        low_price: 229,
        close_price: 231,
        volume: 100000,
      }],
    }),
    moomooRestGetRaw: async () => ({ data: { kline_list: [] }, pagination: { has_more: false } }),
  });

  const out = await moomooChart('US.AAPL', '5m', false, true);
  assert.equal(out.meta.provider, 'moomoo');
  assert.equal(out.meta.adjustments, 'split+dividend');
  assert.equal(out.meta.calendar, 'XNYS');
  assert.equal(out.meta.exchangeTimezone, 'America/New_York');
  assert.equal(out.meta.sessionScope, 'rth');
  assert.equal(out.bars[0].utcTime, 1736951400);
  assert.ok(out.bars[0].time < 1e11);
});
