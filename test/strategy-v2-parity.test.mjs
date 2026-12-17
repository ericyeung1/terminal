import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sma, ema, rsi, macd, bb, atr, vwap } from '../public/js/indicators.js';
import {
  SpecError,
  detectSchemaVersion,
  isSchemaV2Spec,
  isStrategyCode,
  migrateV1ToV2,
  validateStrategyV2Spec,
} from '../public/js/strategy-spec.js';
import { sanitizeResult } from '../public/js/script-sanitize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../strategy.schema.json');

// Load real script-worker.js with minimal worker stand-in for end-to-end tests.
let reply = null;
globalThis.self = { postMessage: (m) => { reply = m; } };
await import('../public/js/script-worker.js');

function runWorkerBars(code, bars, { inputs = {}, ctx = {} } = {}) {
  const data = {
    time: Float64Array.from(bars.map((b) => b.time)),
    open: Float64Array.from(bars.map((b) => b.open)),
    high: Float64Array.from(bars.map((b) => b.high)),
    low: Float64Array.from(bars.map((b) => b.low)),
    close: Float64Array.from(bars.map((b) => b.close)),
    volume: Float64Array.from(bars.map((b) => b.volume)),
  };
  if (bars.some((b) => Number.isFinite(b.utcTime))) {
    data.utcTime = Float64Array.from(bars.map((b) => (Number.isFinite(b.utcTime) ? b.utcTime : b.time)));
  }
  reply = null;
  self.onmessage({ data: { id: 1, code, data, inputs, ctx } });
  return reply;
}

const approx = (a, b, tol = 1e-9) => {
  assert.ok(Number.isFinite(a) && Number.isFinite(b), `expected finite numbers, got ${a} and ${b}`);
  assert.ok(Math.abs(a - b) <= tol, `expected ${a} ≈ ${b} (diff ${Math.abs(a - b)} > ${tol})`);
};

// ---------------------------------------------------------------------------
// 1. Shared JSON Schema Contract (strategy.schema.json)
// ---------------------------------------------------------------------------

test('strategy.schema.json is valid JSON Schema Draft-07, synced to public/, with all Schema V2 definitions & valid example', () => {
  const raw = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const publicRaw = fs.readFileSync(path.resolve(__dirname, '../public/strategy.schema.json'), 'utf8');
  assert.equal(raw, publicRaw, 'public/strategy.schema.json must stay byte-for-byte identical to root strategy.schema.json');

  const schema = JSON.parse(raw);

  assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(schema.properties.schema_version.const, '2.0');
  assert.deepEqual(
    schema.definitions.IndicatorDef.properties.kind.enum,
    ['ema', 'sma', 'rsi', 'macd', 'bbands', 'atr', 'vwap', 'adx', 'stoch', 'supertrend', 'donchian', 'obv', 'cci', 'mfi', 'roc'],
  );
  assert.deepEqual(
    schema.definitions.SourceKey.enum,
    ['open', 'high', 'low', 'close', 'volume'],
  );
  assert.deepEqual(
    schema.definitions.CompareLeaf.properties.op.enum,
    ['>', '<', '>=', '<=', '==', '!=', 'cross_above', 'cross_below', 'between', 'not_between'],
  );
  for (const defName of [
    'RisingFallingLeaf', 'TemporalConditionLeaf', 'BreakoutLeaf', 'VolumeSpikeLeaf',
    'VolatilityContractionLeaf', 'PctChangeLeaf', 'PctDiffLeaf', 'CandlePatternLeaf',
    'GapLeaf', 'BarRangeLeaf', 'TimeWindowLeaf',
  ]) {
    assert.ok(schema.definitions[defName], `missing definition ${defName}`);
  }
  assert.deepEqual(
    schema.definitions.FillTiming.enum,
    ['next_open', 'same_close'],
  );
  assert.deepEqual(
    schema.definitions.SessionMode.enum,
    ['rth', 'extended', '24x7'],
  );
  for (const field of ['sl_stop', 'tp_stop', 'ts_stop']) {
    assert.ok(schema.definitions.RiskConfig.properties[field], `missing risk.${field}`);
  }
  for (const field of ['fees_pct', 'slippage_pct', 'freq', 'session', 'fill_timing']) {
    assert.ok(schema.definitions.ExecutionConfig.properties[field], `missing execution.${field}`);
  }
  for (const field of ['sharpe', 'max_drawdown_pct', 'win_rate_pct', 'trade_count', 'date_range']) {
    assert.ok(schema.definitions.BacktestMeta.properties[field], `missing backtest_meta.${field}`);
  }
  assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 1, 'schema should include at least one valid example');
  const validatedExample = validateStrategyV2Spec(schema.examples[0]);
  assert.equal(validatedExample.schema_version, '2.0');
});

// ---------------------------------------------------------------------------
// 2. Indicator Parity Tests (pandas-ta Wilder RSI, EMA, BBands, ATR, VWAP)
// ---------------------------------------------------------------------------

test('Wilder RSI smoothing matches exact pandas-ta / TA-Lib RMA recursion', () => {
  // Deterministic close sequence (15 bars -> first RSI(14) at index 14, recursive RMA from 15+)
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08,
    45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64,
  ];
  const r = rsi(closes, 14);

  // Reference Wilder RMA calculation (matches pandas-ta `ta.rsi(close, length=14, mamode='rma')`)
  const gains = [NaN];
  const losses = [NaN];
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gains.push(Math.max(d, 0));
    losses.push(Math.max(-d, 0));
  }
  let avgG = gains.slice(1, 15).reduce((a, b) => a + b, 0) / 14;
  let avgL = losses.slice(1, 15).reduce((a, b) => a + b, 0) / 14;
  const expected = new Array(closes.length).fill(NaN);
  expected[14] = 100 - 100 / (1 + avgG / avgL);
  for (let i = 15; i < closes.length; i++) {
    avgG = (avgG * 13 + gains[i]) / 14;
    avgL = (avgL * 13 + losses[i]) / 14;
    expected[i] = 100 - 100 / (1 + avgG / avgL);
  }

  for (let i = 0; i < 14; i++) assert.ok(Number.isNaN(r[i]), `bar ${i} should be NaN`);
  for (let i = 14; i < closes.length; i++) approx(r[i], expected[i], 1e-10);
  // Well-known Wilder benchmark: index 14 ≈ 70.4641, index 15 ≈ 66.2496
  approx(r[14], 70.4641350211, 1e-6);
  approx(r[15], 66.2496188902, 1e-6);
});

test('EMA, SMA, MACD, BBands (ddof=0 vs ddof=1), and ATR produce deterministic pandas-ta values', () => {
  const closes = [10, 11, 12, 11, 13, 15, 14, 16, 18, 17, 19, 21];
  const s3 = sma(closes, 3);
  assert.ok(Number.isNaN(s3[0]) && Number.isNaN(s3[1]));
  approx(s3[2], 11);
  approx(s3[5], (11 + 13 + 15) / 3);

  const e3 = ema(closes, 3);
  assert.ok(Number.isNaN(e3[1]));
  approx(e3[2], 11); // SMA seed
  approx(e3[3], 0.5 * 11 + 0.5 * 11);
  approx(e3[4], 0.5 * 13 + 0.5 * 11); // 12

  // BBands ddof=0 (pandas-ta default) vs ddof=1 (pandas rolling.std default)
  const b0 = bb(closes, 4, 2, 0);
  const b1 = bb(closes, 4, 2, 1);
  // Window [10, 11, 12, 11]: mean = 11, sum((x-11)^2) = 1 + 0 + 1 + 0 = 2
  approx(b0.basis[3], 11);
  approx(b0.upper[3], 11 + 2 * Math.sqrt(2 / 4), 1e-10);
  approx(b0.lower[3], 11 - 2 * Math.sqrt(2 / 4), 1e-10);
  approx(b1.upper[3], 11 + 2 * Math.sqrt(2 / 3), 1e-10);
  approx(b1.lower[3], 11 - 2 * Math.sqrt(2 / 3), 1e-10);

  // MACD
  const m = macd(closes, 3, 5, 2);
  const f = ema(closes, 3);
  const sl = ema(closes, 5);
  for (let i = 4; i < closes.length; i++) approx(m.macd[i], f[i] - sl[i], 1e-10);
  for (let i = 5; i < closes.length; i++) approx(m.hist[i], m.macd[i] - m.signal[i], 1e-10);

  // ATR(3)
  const bars = closes.map((c, i) => ({
    time: 1700000000 + i * 86400,
    open: c - 0.5,
    high: c + 1,
    low: c - 1,
    close: c,
    volume: 1000,
  }));
  const a3 = atr(bars, 3);
  assert.ok(Number.isNaN(a3[0]) && Number.isNaN(a3[1]));
  assert.ok(Number.isFinite(a3[2]) && a3[2] >= 2);
});

test('VWAP resets cleanly on America/New_York trading-day, RTH 09:30 ET, and UTC-day boundaries', () => {
  // 2025-01-15 (EST = UTC-5) and 2025-01-16 (EST = UTC-5)
  const t = (iso) => Math.floor(Date.parse(iso) / 1000);
  const bars = [
    // Day 1 Pre-market 08:30 ET (13:30 UTC): tp = 100, vol = 100
    { time: t('2025-01-15T13:30:00Z'), open: 100, high: 100, low: 100, close: 100, volume: 100 },
    // Day 1 RTH 09:30 ET (14:30 UTC): tp = 110, vol = 100
    { time: t('2025-01-15T14:30:00Z'), open: 110, high: 110, low: 110, close: 110, volume: 100 },
    // Day 1 Post-market 19:30 ET (00:30 UTC NEXT UTC DAY!): tp = 130, vol = 200
    { time: t('2025-01-16T00:30:00Z'), open: 130, high: 130, low: 130, close: 130, volume: 200 },
    // Day 2 RTH 09:30 ET (14:30 UTC): tp = 200, vol = 50
    { time: t('2025-01-16T14:30:00Z'), open: 200, high: 200, low: 200, close: 200, volume: 50 },
  ];

  // 1) ET trading day anchor ('D' / 'et_day'): bar 2 (19:30 ET) stays on Day 1; bar 3 resets on Day 2!
  const vEt = vwap(bars, { anchor: 'D', tzOffset: 0, session: 'extended' });
  approx(vEt[0], 100);
  approx(vEt[1], (100 * 100 + 110 * 100) / 200); // 105
  approx(vEt[2], (100 * 100 + 110 * 100 + 130 * 200) / 400); // 117.5 (did NOT reset at 00:00 UTC!)
  approx(vEt[3], 200); // reset cleanly on Day 2 ET!

  // 2) RTH anchor ('rth'): resets at 09:30 ET on Day 1 (bar 1 = 110, ignoring pre-market bar 0 = 100)
  const vRth = vwap(bars, { anchor: 'rth', tzOffset: 0, session: 'rth' });
  approx(vRth[0], 100);
  approx(vRth[1], 110); // fresh reset at 09:30 ET!
  approx(vRth[2], (110 * 100 + 130 * 200) / 300);
  approx(vRth[3], 200);

  // 3) UTC day anchor ('utc_day' or 24x7 crypto): resets at 00:00 UTC (bar 2 = 130)
  const vUtc = vwap(bars, { anchor: 'D', tzOffset: 0, session: '24x7' });
  approx(vUtc[0], 100);
  approx(vUtc[1], 105);
  approx(vUtc[2], 130); // reset at 00:00 UTC
  approx(vUtc[3], (130 * 200 + 200 * 50) / 250);
});

// ---------------------------------------------------------------------------
// 3. Schema V2 Validation, Vectorized Rule Tree (offset, between, cross_above/below),
//    and next_open vs same_close Fill Semantics
// ---------------------------------------------------------------------------

test('Schema V2 rule tree supports and/or/not, between, cross_above/cross_below, and offset: 1 with next_open fills', () => {
  // Craft 10 deterministic bars so EMA/SMA/offset/cross_above fire at exact known bars
  const prices = [
    { o: 100, h: 101, l: 99, c: 100 },  // 0
    { o: 100, h: 101, l: 98, c: 99 },   // 1
    { o: 99,  h: 100, l: 97, c: 98 },   // 2: SMA_3 = 99
    { o: 98,  h: 99,  l: 97, c: 98 },   // 3: SMA_3 = 98.333, close <= SMA_3
    { o: 98,  h: 103, l: 98, c: 102 },  // 4: SMA_3 = 99.333, close (102) crosses above SMA_3 (99.333)!
    { o: 104, h: 106, l: 103, c: 105 }, // 5: next_open fills at 104!
    { o: 105, h: 107, l: 104, c: 106 }, // 6
    { o: 106, h: 106, l: 99,  c: 100 }, // 7: close crosses below SMA_3 (103.667) -> exit signal
    { o: 99,  h: 100, l: 98,  c: 99 },  // 8: next_open exit fills at 99!
    { o: 99,  h: 100, l: 98,  c: 99 },  // 9
  ];
  const bars = prices.map((p, i) => ({
    time: 1704067200 + i * 86400,
    open: p.o, high: p.h, low: p.l, close: p.c, volume: 1000,
  }));

  const v2Spec = {
    schema_version: '2.0',
    name: 'Parity Test V2',
    indicators: [
      { kind: 'sma', source: 'close', length: 3 },
      { kind: 'ema', source: 'close', length: 3 },
      { kind: 'bbands', source: 'close', length: 3, std: 2.0 },
      { kind: 'macd', source: 'close', fast: 2, slow: 4, signal: 2 },
      { kind: 'atr', length: 3 },
    ],
    execution: {
      freq: '1d',
      session: '24x7',
      fill_timing: 'next_open',
      capital: 10000,
      size: { percent: 100 },
      fees_pct: 0.1,
      slippage_pct: 0,
    },
    risk: {
      sl_stop: 0.20,
      tp_stop: 0.50,
    },
    rules: {
      long_entry: {
        and: [
          { op: 'cross_above', left: 'close', right: 'SMA_3' },
          // Verify offset: 1 references bar 3 close (98) which is between [97, 99]
          { op: 'between', left: { ref: 'close', offset: 1 }, min: 97, max: 99 },
          // Verify `not` combinator
          { not: { op: '>', left: 'close', right: 200 } },
        ],
      },
      long_exit: {
        op: 'cross_below',
        left: 'close',
        right: 'SMA_3',
      },
    },
    plots: [
      { series: 'SMA_3', color: '#00BCD4' },
      { series: 'BBU_3_2.0', color: '#FF9800' },
      { series: 'MACD_2_4_2', color: '#4CAF50' },
      { series: 'ATR_3', color: '#9C27B0' },
    ],
    backtest_meta: {
      engine: 'vectorbt',
      symbol: 'NVDA',
      freq: '1d',
      oos: true,
      sharpe: 1.82,
      max_drawdown_pct: 6.5,
      win_rate_pct: 61.0,
      total_return_pct: 42.3,
      profit_factor: 2.15,
      trade_count: 32,
      date_range: { start: '2024-01-01', end: '2025-12-31' },
      notes: 'Validated on Colab',
    },
  };

  assert.equal(isSchemaV2Spec(v2Spec), true);
  assert.equal(detectSchemaVersion(v2Spec), '2.0');
  assert.equal(isStrategyCode(JSON.stringify(v2Spec)), true);

  // Run next_open end-to-end through worker + sanitizer
  const rawNextOpen = runWorkerBars(JSON.stringify(v2Spec), bars, { ctx: { tfSec: 86400 } });
  assert.equal(rawNextOpen.ok, true, rawNextOpen.error);
  const cleanNextOpen = sanitizeResult(rawNextOpen.result, { bars: bars.length });

  assert.equal(cleanNextOpen.plots.length, 4);
  assert.equal(cleanNextOpen.strategy.schemaVersion, '2.0');
  assert.equal(cleanNextOpen.strategy.props.fillOn, 'open');
  assert.equal(cleanNextOpen.strategy.props.commission, 0.1);
  assert.equal(cleanNextOpen.strategy.props.freq, '1d');
  assert.equal(cleanNextOpen.strategy.props.session, '24x7');
  assert.equal(cleanNextOpen.strategy.trades.length, 1);

  const tradeNext = cleanNextOpen.strategy.trades[0];
  assert.equal(tradeNext.entryIndex, 5); // signal on bar 4 -> fills at bar 5 open (104)
  assert.equal(tradeNext.entryPrice, 104);
  assert.equal(tradeNext.exitIndex, 8);  // exit signal on bar 7 -> fills at bar 8 open (99)
  assert.equal(tradeNext.exitPrice, 99);

  // Verify backtest_meta survives worker + sanitizer intact
  assert.equal(cleanNextOpen.strategy.backtestMeta.engine, 'vectorbt');
  assert.equal(cleanNextOpen.strategy.backtestMeta.sharpe, 1.82);
  assert.equal(cleanNextOpen.strategy.backtestMeta.max_drawdown_pct, 6.5);
  assert.equal(cleanNextOpen.strategy.backtestMeta.win_rate_pct, 61.0);
  assert.equal(cleanNextOpen.strategy.backtestMeta.trade_count, 32);
  assert.deepEqual(cleanNextOpen.strategy.backtestMeta.date_range, { start: '2024-01-01', end: '2025-12-31' });

  // Now run identical strategy with `fill_timing: "same_close"`
  const sameCloseSpec = { ...v2Spec, execution: { ...v2Spec.execution, fill_timing: 'same_close' } };
  const rawSameClose = runWorkerBars(JSON.stringify(sameCloseSpec), bars, { ctx: { tfSec: 86400 } });
  assert.equal(rawSameClose.ok, true, rawSameClose.error);
  const tradeClose = rawSameClose.result.strategy.trades[0];
  assert.equal(tradeClose.entryIndex, 4); // signal on bar 4 -> fills at bar 4 close (102)
  assert.equal(tradeClose.entryPrice, 102);
  assert.equal(tradeClose.exitIndex, 7);  // exit signal on bar 7 -> fills at bar 7 close (100)
  assert.equal(tradeClose.exitPrice, 100);
});

test('Schema V2 sl_stop, tp_stop, and ts_stop convert VectorBT fractions (0.02 = 2%) accurately', () => {
  const bars = [
    { time: 1704067200 + 0 * 86400, open: 100, high: 100, low: 100, close: 100, volume: 100 },
    { time: 1704067200 + 1 * 86400, open: 100, high: 101, low: 99,  close: 101, volume: 100 }, // signal on bar 1
    { time: 1704067200 + 2 * 86400, open: 100, high: 101, low: 97,  close: 98,  volume: 100 }, // fills at 100, low=97 hits 2% sl_stop (98)!
    { time: 1704067200 + 3 * 86400, open: 98,  high: 99,  low: 97,  close: 98,  volume: 100 },
  ];
  const spec = {
    schema_version: '2.0',
    name: 'Stop Fraction Test',
    execution: { fill_timing: 'next_open', fees_pct: 0, slippage_pct: 0 },
    risk: { sl_stop: 0.02, tp_stop: 0.05 },
    rules: {
      long_entry: { op: '==', left: 'close', right: 101 },
    },
  };
  const res = runWorkerBars(JSON.stringify(spec), bars, { ctx: { tfSec: 86400 } });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.strategy.trades.length, 1);
  assert.equal(res.result.strategy.trades[0].entryPrice, 100);
  assert.equal(res.result.strategy.trades[0].exitPrice, 98); // exact 2% stop loss
  assert.equal(res.result.strategy.trades[0].reason, 'Stop loss');
});

test('Schema V2 session: "rth" prevents intraday entries during pre/post market while allowing RTH fills', () => {
  const t = (iso) => Math.floor(Date.parse(iso) / 1000);
  // 2025-01-15 EST (UTC-5)
  const bars = [
    { time: t('2025-01-15T13:00:00Z'), open: 100, high: 101, low: 99,  close: 101, volume: 100 }, // 08:00 ET (pre) -> signal ignored
    { time: t('2025-01-15T13:15:00Z'), open: 101, high: 102, low: 100, close: 101, volume: 100 }, // 08:15 ET (pre)
    { time: t('2025-01-15T14:30:00Z'), open: 102, high: 103, low: 101, close: 102, volume: 100 }, // 09:30 ET (rth) -> signal allowed!
    { time: t('2025-01-15T14:45:00Z'), open: 103, high: 105, low: 102, close: 104, volume: 100 }, // 09:45 ET (rth) -> fills at 103!
    { time: t('2025-01-15T15:00:00Z'), open: 104, high: 105, low: 103, close: 100, volume: 100 }, // 10:00 ET (rth) -> exit signal
    { time: t('2025-01-15T15:15:00Z'), open: 101, high: 102, low: 100, close: 101, volume: 100 }, // 10:15 ET (rth) -> exit fills at 101
  ];
  const spec = {
    schema_version: '2.0',
    name: 'RTH Gate Test',
    execution: { freq: '15m', session: 'rth', fill_timing: 'next_open' },
    rules: {
      long_entry: { op: '>=', left: 'close', right: 101 },
      long_exit: { op: '<=', left: 'close', right: 100 },
    },
  };
  const res = runWorkerBars(JSON.stringify(spec), bars, { ctx: { tfSec: 900, tzOffset: 0 } });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.strategy.trades.length, 1);
  assert.equal(res.result.strategy.trades[0].entryIndex, 3); // did NOT enter during pre-market bars 0/1!
  assert.equal(res.result.strategy.trades[0].entryPrice, 103);
});

// ---------------------------------------------------------------------------
// 4. Schema Validation Rejection & V1 Backwards Compatibility + Migration
// ---------------------------------------------------------------------------

test('validateStrategyV2Spec rejects malformed Schema V2 documents clearly', () => {
  assert.throws(
    () => validateStrategyV2Spec({ schema_version: '2.0', name: 'Bad Kind', indicators: [{ kind: 'EMA', length: 9 }] }),
    (e) => e instanceof SpecError && /lowercase/i.test(e.message),
  );
  assert.throws(
    () => validateStrategyV2Spec({ schema_version: '2.0', name: 'Bad Source', indicators: [{ kind: 'ema', source: 'CLOSE', length: 9 }] }),
    (e) => e instanceof SpecError && /source/i.test(e.message),
  );
  assert.throws(
    () => validateStrategyV2Spec({ schema_version: '2.0', name: 'Bad Fill', execution: { fill_timing: 'mid_bar' } }),
    (e) => e instanceof SpecError && /fill_timing/i.test(e.message),
  );
  assert.throws(
    () => validateStrategyV2Spec({ schema_version: '2.0', name: 'Bad Offset', rules: { long_entry: { op: '>', left: { ref: 'close', offset: -1 }, right: 10 } } }),
    (e) => e instanceof SpecError && /offset/i.test(e.message),
  );
});

test('V1 strategies continue executing cleanly and migrateV1ToV2 produces a valid V2 contract', () => {
  const v1 = {
    name: 'Legacy V1 EMA Cross',
    strategy: { capital: 10000, commission: 0.05, slippage: 0.02, fillOn: 'open' },
    indicators: {
      fast: { fn: 'ema', source: 'close', length: 5 },
      slow: { fn: 'ema', source: 'close', length: 10 },
      bands: { fn: 'bb', source: 'close', length: 10, mult: 2 },
    },
    entries: [
      { id: 'Long', side: 'long', when: { crossover: ['fast', 'slow'] } },
    ],
    closes: [
      { id: 'Long', when: { crossunder: ['fast', 'slow'] } },
    ],
    exits: [{ stopLoss: 2.5, takeProfit: 6 }],
    backtest_meta: { engine: 'vectorbt', sharpe: 1.4, trade_count: 18 },
  };

  assert.equal(detectSchemaVersion(v1), '1.0');
  const migrated = migrateV1ToV2(v1);
  assert.equal(migrated.schema_version, '2.0');
  assert.equal(migrated.execution.fill_timing, 'next_open');
  assert.equal(migrated.execution.fees_pct, 0.05);
  assert.equal(migrated.execution.slippage_pct, 0.02);
  assert.equal(migrated.risk.sl_stop, 0.025);
  assert.equal(migrated.risk.tp_stop, 0.06);
  assert.equal(migrated.indicators[2].kind, 'bbands');
  assert.equal(migrated.indicators[2].std, 2);
  assert.equal(migrated.entries[0].when.op, 'cross_above');
  assert.equal(migrated.closes[0].when.op, 'cross_below');
  assert.deepEqual(migrated.backtest_meta, v1.backtest_meta);

  // Validated cleanly by Schema V2 validator
  const validated = validateStrategyV2Spec(migrated);
  assert.equal(validated.schema_version, '2.0');

  // Execute BOTH V1 and migrated V2 on identical bars -> identical trades & equity!
  const bars = Array.from({ length: 80 }, (_, i) => {
    const c = 100 + Math.sin(i / 4) * 10 + i * 0.1;
    return { time: 1704067200 + i * 86400, open: c - 0.3, high: c + 1.2, low: c - 1.2, close: c, volume: 1000 };
  });
  const resV1 = runWorkerBars(JSON.stringify(v1), bars, { ctx: { tfSec: 86400 } });
  const resV2 = runWorkerBars(JSON.stringify(migrated), bars, { ctx: { tfSec: 86400 } });
  assert.equal(resV1.ok, true, resV1.error);
  assert.equal(resV2.ok, true, resV2.error);
  assert.equal(resV1.result.strategy.trades.length, resV2.result.strategy.trades.length);
  assert.ok(resV1.result.strategy.trades.length > 0);
  approx(resV1.result.strategy.summary.finalEquity, resV2.result.strategy.summary.finalEquity, 1e-6);
});

// ---------------------------------------------------------------------------
// 5. Common Condition Primitives, Quorum (at_least), Scaled Operands & New Indicators
// ---------------------------------------------------------------------------

test('Schema V2 condition primitives evaluate deterministically with zero lookahead', () => {
  const t = (iso) => Math.floor(Date.parse(iso) / 1000);
  // 8 deterministic 15m bars on 2025-01-15 EST (UTC-5)
  const bars = [
    // 0: 09:30 ET — base bar
    { time: t('2025-01-15T14:30:00Z'), open: 100, high: 102, low: 99,  close: 100, volume: 100 },
    // 1: 09:45 ET — inside bar (h<=102, l>=99)
    { time: t('2025-01-15T14:45:00Z'), open: 100, high: 101, low: 99.5, close: 101, volume: 100 },
    // 2: 10:00 ET — bullish candle, rising close (2 bars), pct_change(2 bars)=+3%
    { time: t('2025-01-15T15:00:00Z'), open: 101, high: 103.2, low: 100.8, close: 103, volume: 100 },
    // 3: 10:15 ET — gap_up (> +1.5%), breakout_high(3) (>103.2), volume_spike(3, 2.0), outside_bar
    { time: t('2025-01-15T15:15:00Z'), open: 105, high: 110, low: 100, close: 109, volume: 500 },
    // 4: 10:30 ET — enters at next_open=109; closes slightly lower (bearish)
    { time: t('2025-01-15T15:30:00Z'), open: 109, high: 110, low: 107, close: 108, volume: 100 },
    // 5: 10:45 ET — gap_down (< -2%), breakout_low(3) (<100), bearish_candle -> exit signal!
    { time: t('2025-01-15T15:45:00Z'), open: 105, high: 105.5, low: 98,  close: 99,  volume: 300 },
    // 6: 11:00 ET — exits at next_open=99
    { time: t('2025-01-15T16:00:00Z'), open: 99,  high: 100, low: 98,  close: 99,  volume: 100 },
    // 7: 11:15 ET
    { time: t('2025-01-15T16:15:00Z'), open: 99,  high: 100, low: 98,  close: 99,  volume: 100 },
  ];

  const spec = {
    schema_version: '2.0',
    name: 'Condition Primitives Suite',
    indicators: [
      { kind: 'sma', source: 'close', length: 3 },
      { kind: 'donchian', lower_length: 3, upper_length: 3 },
      { kind: 'obv' },
      { kind: 'roc', length: 2 },
    ],
    execution: { freq: '15m', session: 'rth', fill_timing: 'next_open', fees_pct: 0, slippage_pct: 0 },
    rules: {
      long_entry: {
        and: [
          { op: 'time_between', start: '09:45', end: '11:00', timezone: 'America/New_York' },
          { op: 'breakout_high', length: 3 },
          { op: 'volume_spike', length: 3, mult: 1.5 },
          { op: 'gap_up', min_pct: 1.5 },
          { op: 'outside_bar' },
          { op: 'bullish_candle', min_body_pct: 0.3 },
          { op: 'rising', left: 'close', bars: 3 },
          { op: 'consecutive', bars: 2, condition: { op: '>', left: 'close', right: 'open' } },
          { op: 'within_bars', bars: 3, condition: { op: 'inside_bar' } },
          { op: 'pct_change', left: 'close', bars: 2, cmp: '>=', right: 7.0 },
          { op: 'pct_diff', left: 'close', right: 'SMA_3', cmp: '>=', value: 3.0 },
          { op: '>', left: 'close', right: { ref: 'SMA_3', mult: 1.02, add: 0.5 } },
          { op: '!=', left: 'close', right: 0 },
          { op: 'not_between', left: 'close', min: 90, max: 105 },
          {
            at_least: {
              count: 2,
              of: [
                { op: '>', left: 'OBV', right: 0 },
                { op: '>', left: 'ROC_2', right: 5 },
                { op: '<', left: 'close', right: 0 },
              ],
            },
          },
        ],
      },
      long_exit: {
        and: [
          { op: 'breakout_low', length: 3 },
          { op: 'gap_down', min_pct: 2.0 },
          { op: 'bearish_candle', min_body_pct: 0.5 },
          { op: 'falling', left: 'close', bars: 2 },
        ],
      },
    },
    plots: [
      { series: 'DCU_3_3', color: '#00BCD4' },
    ],
  };

  validateStrategyV2Spec(spec);
  const res = runWorkerBars(JSON.stringify(spec), bars, { ctx: { tfSec: 900, tzOffset: 0 } });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.strategy.trades.length, 1);
  assert.equal(res.result.strategy.trades[0].entryIndex, 4); // signal on bar 3 -> next_open on bar 4 (109)
  assert.equal(res.result.strategy.trades[0].entryPrice, 109);
  assert.equal(res.result.strategy.trades[0].exitIndex, 6);  // exit signal on bar 5 -> next_open on bar 6 (99)
  assert.equal(res.result.strategy.trades[0].exitPrice, 99);
});

test('Schema V2 expanded pandas-ta indicators (adx, stoch, supertrend, cci, mfi) and volatility_contraction execute cleanly', () => {
  const bars = Array.from({ length: 60 }, (_, i) => {
    const wave = i < 30 ? Math.sin(i / 2) * 5 : Math.sin(i / 2) * 0.3;
    const drop = i >= 50 ? (i - 49) * 3 : 0;
    const c = 100 + i * 0.5 + wave - drop;
    const spread = i < 30 ? 3.5 : 0.4;
    return {
      time: 1704067200 + i * 86400,
      open: c - spread * 0.2,
      high: c + spread,
      low: c - spread,
      close: c,
      volume: 1000 + (i % 5) * 200,
    };
  });

  const spec = {
    schema_version: '2.0',
    name: 'Expanded Indicators & Squeeze Test',
    indicators: [
      { kind: 'adx', length: 14 },
      { kind: 'stoch', k: 14, d: 3, smooth_k: 3 },
      { kind: 'supertrend', length: 10, multiplier: 3.0 },
      { kind: 'cci', length: 14 },
      { kind: 'mfi', length: 14 },
    ],
    execution: { freq: '1d', session: '24x7', fill_timing: 'next_open' },
    rules: {
      long_entry: {
        and: [
          { op: 'volatility_contraction', short_length: 5, long_length: 20, max_ratio: 0.7 },
          { op: '>=', left: 'ADX_14', right: 0 },
          { op: '>=', left: 'STOCHk_14_3_3', right: 0 },
          { op: '>=', left: 'STOCHd_14_3_3', right: 0 },
          { op: '==', left: 'SUPERTd_10_3.0', right: 1 },
          { op: '>=', left: 'MFI_14', right: 0 },
        ],
      },
      long_exit: { op: '<', left: 'CCI_14', right: -50 },
    },
    plots: [
      { series: 'SUPERT_10_3.0', color: '#4CAF50' },
    ],
  };

  validateStrategyV2Spec(spec);
  const res = runWorkerBars(JSON.stringify(spec), bars, { ctx: { tfSec: 86400 } });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.plots.length, 1);
  assert.ok(res.result.strategy.trades.length >= 1, 'volatility_contraction should trigger once ATR tightens');
});

test('validateStrategyV2Spec rejects malformed condition primitives clearly', () => {
  assert.throws(
    () => validateStrategyV2Spec({
      schema_version: '2.0',
      name: 'Bad Time',
      rules: { long_entry: { op: 'time_between', start: '25:00', end: '16:00' } },
    }),
    (e) => e instanceof SpecError && /HH:MM/i.test(e.message),
  );
  assert.throws(
    () => validateStrategyV2Spec({
      schema_version: '2.0',
      name: 'Bad Primitive Key',
      rules: { long_entry: { op: 'volume_spike', length: 20, unknownKey: true } },
    }),
    (e) => e instanceof SpecError && /unexpected property/i.test(e.message),
  );
  assert.throws(
    () => validateStrategyV2Spec({
      schema_version: '2.0',
      name: 'Bad Quorum',
      rules: { long_entry: { at_least: { count: 3, of: [{ op: 'inside_bar' }] } } },
    }),
    (e) => e instanceof SpecError && /at_least\.count/i.test(e.message),
  );
});
