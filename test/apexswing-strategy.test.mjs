import test from 'node:test';
import assert from 'node:assert/strict';
import { sma, ema, rsi, macd, bb, stochRsi, highest, lowest, dmi, atr, crossover, crossunder } from '../public/js/indicators.js';
import { runBacktest, detectAssetClass, barsPerYearFor } from '../public/js/backtest.js';
import {
  validateApexSwingSpec,
  isApexSwingSpec,
  createRuleContext,
  evaluateConditionGroup,
  buildSingleSymbolBacktestConfig,
  specNeedsBenchmark,
  benchmarkSymbolFor,
} from '../public/js/apexswing-rules.js';
import { runValidationSuite, runMultiSymbolBacktest } from '../public/js/apexswing-portfolio.js';
import { sanitizeResult } from '../public/js/script-sanitize.js';

// Load real script-worker.js with minimal worker stand-in to test end-to-end execution.
let workerReply = null;
globalThis.self = { postMessage: (m) => { workerReply = m; } };
await import('../public/js/script-worker.js');

function makeBars(n = 300, { startTs = 1704067200, tfSec = 86400, seed = 1, drift = 0.001, amp = 0.02, base = 100 } = {}) {
  const bars = [];
  let p = base;
  for (let i = 0; i < n; i++) {
    const o = p;
    const wave = Math.sin((i + seed * 7) / 6) * amp + Math.cos((i + seed * 3) / 17) * (amp * 0.6);
    const c = Math.max(1, o * (1 + drift + wave));
    const spread = Math.abs(c - o) + o * (0.005 + (i % 7 === 0 ? 0.012 : 0.003));
    const h = Math.max(o, c) + spread * 0.5;
    const l = Math.max(0.5, Math.min(o, c) - spread * 0.5);
    const v = 1000 + ((i * 137 + seed * 97) % 900) + (i % 15 === 0 ? 3500 : 0);
    bars.push({ time: startTs + i * tfSec, open: o, high: h, low: l, close: c, volume: v });
    p = c;
  }
  return bars;
}

function packBars(bars) {
  return {
    time: Float64Array.from(bars.map((b) => b.time)),
    open: Float64Array.from(bars.map((b) => b.open)),
    high: Float64Array.from(bars.map((b) => b.high)),
    low: Float64Array.from(bars.map((b) => b.low)),
    close: Float64Array.from(bars.map((b) => b.close)),
    volume: Float64Array.from(bars.map((b) => b.volume)),
  };
}

function runWorker(code, bars, ctx = {}, inputs = {}) {
  workerReply = null;
  self.onmessage({
    data: {
      id: 1,
      code,
      data: packBars(bars),
      inputs,
      ctx: { tfSec: 86400, symbol: 'AAPL', ...ctx },
    },
  });
  return workerReply;
}

// ---------------------------------------------------------------------------
// 1. Strict Schema Validation
// ---------------------------------------------------------------------------
test('validateApexSwingSpec validates complete 6-section schema and rejects invalid configs', () => {
  const valid = {
    strategy_id: 'swing_v1',
    name: 'Swing V1',
    thesis: 'Trend pullback on liquid leaders',
    direction: 'long',
    universe: ['AAPL', 'MSFT', 'NVDA'],
    timeframe: '1d',
    data_start: '2024-01-01',
    data_end: '2024-12-31',
    entry: {
      require_all: [
        { close_above_sma: 50 },
        { any_of: [{ rsi_below: 40 }, { stoch_k_crosses_above: 20 }] },
      ],
    },
    exit: {
      any_of: [{ rsi_above: 70 }, { macd_histogram_turns_negative: true }],
      time_stop_days: 15,
      require_min_profit_pct: 1.5,
    },
    risk: {
      initial_capital: 50000,
      position_sizing: 'percent_equity_risk',
      risk_per_trade: 1.5,
      max_position_pct_equity: 25,
      max_open_positions: 3,
      daily_loss_limit_pct: 3,
      stop_loss_pct: 5,
      take_profit_pct: 12,
      trailing_stop_pct: 4,
      scale_out_pct: 50,
      scale_out_at_r: 2,
      move_stop_to_breakeven_at_r: 1,
      intrabar_fill_order: 'stop_first',
    },
    costs: {
      commission_per_share: 0.005,
      commission_bps: 0,
      slippage_bps: 5,
      borrow_fee_annual_pct: 2,
    },
    validation: {
      walk_forward: { train_window: 120, test_window: 40, step: 40, mode: 'rolling', purge_bars: 2, embargo_bars: 1 },
      holdout: { last_pct: 20 },
    },
  };

  assert.equal(isApexSwingSpec(valid), true);
  const spec = validateApexSwingSpec(valid);
  assert.equal(spec.metadata.strategy_id, 'swing_v1');
  assert.deepEqual(spec.metadata.universe, ['AAPL', 'MSFT', 'NVDA']);
  assert.equal(spec.metadata.tfSec, 86400);
  assert.equal(spec.risk.position_sizing, 'percent_equity_risk');
  assert.equal(spec.validation.holdout.last_pct, 20);

  assert.throws(() => validateApexSwingSpec({ ...valid, direction: 'sideways' }), /direction/);
  assert.throws(() => validateApexSwingSpec({ ...valid, timeframe: '2h' }), /timeframe/);
  assert.throws(() => validateApexSwingSpec({ ...valid, data_start: '2025-01-01', data_end: '2024-01-01' }), /data_start/);
  assert.throws(() => validateApexSwingSpec({ ...valid, entry: { bogus_rule: 10 } }), /unknown condition primitive/);
  assert.throws(() => validateApexSwingSpec({ ...valid, risk: { ...valid.risk, position_sizing: 'martingale' } }), /position_sizing/);
  assert.throws(() => validateApexSwingSpec({ ...valid, entry: { time_stop_days: 5 } }), /only allowed inside exit/);
  assert.throws(() => validateApexSwingSpec({ ...valid, entry: { min_rs_rating: 120 } }), /between 1 and 99/);
});

// ---------------------------------------------------------------------------
// 2. Every Condition Primitive Against Exact Pine-Equivalent Formulas
// ---------------------------------------------------------------------------
test('all 20+ ApexSwing condition primitives match exact Pine Script v5/v6 math', () => {
  const bars = makeBars(320, { seed: 2, drift: 0.0018, amp: 0.022 });
  const bench = makeBars(320, { seed: 9, drift: 0.0005, amp: 0.012 });
  const close = bars.map((b) => b.close);
  const high = bars.map((b) => b.high);
  const low = bars.map((b) => b.low);
  const vol = bars.map((b) => b.volume);
  const range = bars.map((b) => b.high - b.low);
  const ctx = createRuleContext(bars, { benchmarkBars: bench });

  // SMA & EMA
  const sma20 = sma(close, 20);
  const ema20 = ema(close, 20);
  const ema9 = ema(close, 9);
  const ema21 = ema(close, 21);
  assert.deepEqual(evaluateConditionGroup({ close_above_sma: 20 }, ctx), close.map((c, i) => Number.isFinite(sma20[i]) && c > sma20[i]));
  assert.deepEqual(evaluateConditionGroup({ close_below_sma: 20 }, ctx), close.map((c, i) => Number.isFinite(sma20[i]) && c < sma20[i]));
  assert.deepEqual(evaluateConditionGroup({ close_above_ema: 20 }, ctx), close.map((c, i) => Number.isFinite(ema20[i]) && c > ema20[i]));
  assert.deepEqual(evaluateConditionGroup({ close_below_ema: 20 }, ctx), close.map((c, i) => Number.isFinite(ema20[i]) && c < ema20[i]));
  assert.deepEqual(evaluateConditionGroup({ ema_fast_above_slow: true }, ctx), close.map((_, i) => Number.isFinite(ema9[i]) && Number.isFinite(ema21[i]) && ema9[i] > ema21[i]));
  assert.deepEqual(evaluateConditionGroup({ ema_fast_above_slow: false }, ctx), close.map((_, i) => Number.isFinite(ema9[i]) && Number.isFinite(ema21[i]) && !(ema9[i] > ema21[i])));

  // RSI(14) and RSI(2) via Wilder RMA
  const r14 = rsi(close, 14);
  const r2 = rsi(close, 2);
  assert.deepEqual(evaluateConditionGroup({ rsi_below: 45 }, ctx), r14.map((v) => Number.isFinite(v) && v < 45));
  assert.deepEqual(evaluateConditionGroup({ rsi_above: 55 }, ctx), r14.map((v) => Number.isFinite(v) && v > 55));
  assert.deepEqual(evaluateConditionGroup({ rsi2_below: 20 }, ctx), r2.map((v) => Number.isFinite(v) && v < 20));
  assert.deepEqual(evaluateConditionGroup({ rsi2_above: 80 }, ctx), r2.map((v) => Number.isFinite(v) && v > 80));

  // Stoch RSI (14, 14, 3, 3)
  const sr = stochRsi(close, 14, 14, 3, 3);
  assert.ok(sr.k.some((v) => Number.isFinite(v) && v >= 0 && v <= 100));
  assert.deepEqual(evaluateConditionGroup({ stoch_k_crosses_above: 20 }, ctx), crossover(sr.k, 20));
  assert.deepEqual(evaluateConditionGroup({ stoch_k_crosses_below: 80 }, ctx), crossunder(sr.k, 80));
  assert.deepEqual(evaluateConditionGroup({ stoch_k_above: 50 }, ctx), sr.k.map((v) => Number.isFinite(v) && v > 50));
  assert.deepEqual(evaluateConditionGroup({ stoch_k_below: 50 }, ctx), sr.k.map((v) => Number.isFinite(v) && v < 50));

  // ADX (14, 14) Wilder RMA
  const { adx } = dmi(bars, 14, 14);
  assert.deepEqual(evaluateConditionGroup({ adx_above: 20 }, ctx), adx.map((v) => Number.isFinite(v) && v > 20));

  // MACD (12, 26, 9) + exact rising-inflection clause on macd_histogram_turns_positive
  const m = macd(close, 12, 26, 9);
  assert.deepEqual(
    evaluateConditionGroup({ macd_above_signal: true }, ctx),
    m.macd.map((v, i) => Number.isFinite(v) && Number.isFinite(m.signal[i]) && v > m.signal[i]),
  );
  assert.deepEqual(evaluateConditionGroup({ macd_histogram_turns_negative: true }, ctx), crossunder(m.hist, 0));

  const histPos = evaluateConditionGroup({ macd_histogram_turns_positive: true }, ctx);
  const coZero = crossover(m.hist, 0);
  let sawRisingInflectionBelowZero = false;
  for (let i = 1; i < bars.length; i++) {
    if (!Number.isFinite(m.hist[i]) || !Number.isFinite(m.hist[i - 1])) {
      assert.equal(histPos[i], false);
      continue;
    }
    const expected = coZero[i] || (m.hist[i] > m.hist[i - 1] && m.hist[i] > -close[i] * 0.012);
    assert.equal(histPos[i], expected, `mismatch at bar ${i}`);
    if (!coZero[i] && m.hist[i] < 0 && expected) sawRisingInflectionBelowZero = true;
  }
  assert.equal(sawRisingInflectionBelowZero, true, 'expected rising-inflection clause to trigger below zero');

  // Donchian strictly prior N bars [i - N .. i - 1]
  const hh10 = highest(high, 10);
  const ll10 = lowest(low, 10);
  const dch = evaluateConditionGroup({ price_breaks_donchian_high: 10 }, ctx);
  const dcl = evaluateConditionGroup({ price_breaks_donchian_low: 10 }, ctx);
  for (let i = 0; i < bars.length; i++) {
    assert.equal(dch[i], i >= 10 && Number.isFinite(hh10[i - 1]) && close[i] > hh10[i - 1]);
    assert.equal(dcl[i], i >= 10 && Number.isFinite(ll10[i - 1]) && close[i] < ll10[i - 1]);
  }

  // Bollinger Bands (20, 2, population stdev)
  const bands = bb(close, 20, 2);
  assert.deepEqual(evaluateConditionGroup({ close_below_bb_lower: true }, ctx), close.map((c, i) => Number.isFinite(bands.lower[i]) && c < bands.lower[i]));
  assert.deepEqual(evaluateConditionGroup({ close_above_bb_upper: true }, ctx), close.map((c, i) => Number.isFinite(bands.upper[i]) && c > bands.upper[i]));

  // Volume SMA multiplier
  const v20 = sma(vol, 20);
  assert.deepEqual(evaluateConditionGroup({ volume_above_sma_mult: 1.5 }, ctx), vol.map((v, i) => Number.isFinite(v20[i]) && v > v20[i] * 1.5));

  // Prior momentum: max((c/c[21]-1)*100, (c/c[63]-1)*100) >= P
  const pm = evaluateConditionGroup({ prior_momentum_min_pct: 5 }, ctx);
  for (let i = 0; i < bars.length; i++) {
    if (i < 63) {
      assert.equal(pm[i], false);
    } else {
      const m21 = (close[i] / close[i - 21] - 1) * 100;
      const m63 = (close[i] / close[i - 63] - 1) * 100;
      assert.equal(pm[i], Math.max(m21, m63) >= 5);
    }
  }

  // Volatility contraction: sma(H-L, 5) / sma(H-L, 20) <= R
  const r5 = sma(range, 5);
  const r20 = sma(range, 20);
  assert.deepEqual(
    evaluateConditionGroup({ volatility_contraction_max_ratio: 0.9 }, ctx),
    close.map((_, i) => Number.isFinite(r5[i]) && Number.isFinite(r20[i]) && r20[i] > 0 && r5[i] / r20[i] <= 0.9),
  );

  // Market regime & RS rating
  const bClose = bench.map((b) => b.close);
  const bSma50 = sma(bClose, 50);
  const bEma9 = ema(bClose, 9);
  const bEma21 = ema(bClose, 21);
  assert.deepEqual(evaluateConditionGroup({ market_above_sma: 50 }, ctx), bClose.map((c, i) => Number.isFinite(bSma50[i]) && c > bSma50[i]));
  assert.deepEqual(evaluateConditionGroup({ market_ema_uptrend: true }, ctx), bClose.map((_, i) => Number.isFinite(bEma9[i]) && Number.isFinite(bEma21[i]) && bEma9[i] > bEma21[i]));
  const rsPass = evaluateConditionGroup({ min_rs_rating: 60 }, ctx);
  assert.ok(rsPass.some(Boolean), 'outperforming synthetic asset should exceed RS 60');

  assert.equal(specNeedsBenchmark(validateApexSwingSpec({ entry: { market_above_sma: 200 } })), true);
  assert.equal(specNeedsBenchmark(validateApexSwingSpec({ entry: { close_above_sma: 50 } })), false);
  assert.equal(benchmarkSymbolFor('AAPL'), 'SPY');
  assert.equal(benchmarkSymbolFor('BTC-USD'), 'BTCUSDT');
});

// ---------------------------------------------------------------------------
// 3. Position Sizing Modes, Max Position Cap, Crypto Quantization & Costs
// ---------------------------------------------------------------------------
test('all 5 position_sizing modes, max_position_pct_equity, crypto 6-decimal qty, and costs', () => {
  const flatBars = Array.from({ length: 10 }, (_, i) => ({
    time: 1704067200 + i * 86400,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 1000,
  }));
  const buyOnBar1 = flatBars.map((_, i) => i === 1);
  const closeOnBar5 = flatBars.map((_, i) => i === 5);

  const runMode = (props) => runBacktest(
    flatBars,
    { entries: [{ id: 'L', dir: 'long', when: buyOnBar1 }], closes: [{ id: 'L', when: closeOnBar5 }], exits: [{ from: null, stopLoss: 5 }] },
    { initialCapital: 10000, symbol: 'AAPL', ...props },
  );

  // 1. fixed_dollar_risk: $200 risk / $5 stop dist = 40 shares
  assert.ok(Math.abs(runMode({ positionSizing: 'fixed_dollar_risk', riskPerTrade: 200 }).trades[0].qty - 40) < 1e-9);
  // 2. percent_equity_risk: 2% of 10000 = $200 / $5 stop dist = 40 shares
  assert.ok(Math.abs(runMode({ positionSizing: 'percent_equity_risk', riskPerTrade: 2 }).trades[0].qty - 40) < 1e-9);
  // 3. fixed_dollar_notional: $3000 / $100 = 30 shares
  assert.ok(Math.abs(runMode({ positionSizing: 'fixed_dollar_notional', riskPerTrade: 3000 }).trades[0].qty - 30) < 1e-9);
  // 4. fixed_shares: 17 shares
  assert.equal(runMode({ positionSizing: 'fixed_shares', riskPerTrade: 17 }).trades[0].qty, 17);
  // 5. volatility_atr: ATR=4, mult=2 -> $8 stop dist; 1% of $10,000 = $100 -> 12.5 shares
  const atrSeries = flatBars.map(() => 4);
  assert.ok(Math.abs(runMode({ positionSizing: 'volatility_atr', riskPerTrade: 1, atrStopMult: 2, atrSeries }).trades[0].qty - 12.5) < 1e-9);

  // max_position_pct_equity cap (25% of $10,000 = $2,500 -> max 25 shares)
  assert.ok(Math.abs(runMode({ positionSizing: 'fixed_dollar_risk', riskPerTrade: 200, maxPositionPctEquity: 25 }).trades[0].qty - 25) < 1e-9);

  // Crypto 6-decimal quantization
  const cryptoBars = flatBars.map((b) => ({ ...b, open: 30000, high: 30100, low: 29900, close: 30000 }));
  const cryptoRep = runBacktest(
    cryptoBars,
    { entries: [{ id: 'L', dir: 'long', when: buyOnBar1 }], closes: [{ id: 'L', when: closeOnBar5 }], exits: [] },
    { initialCapital: 10000, symbol: 'BTC-USD', positionSizing: 'fixed_dollar_notional', riskPerTrade: 1000, commissionBps: 10, slippageBps: 5 },
  );
  const cQty = cryptoRep.trades[0].qty;
  assert.equal(cQty, Math.floor((1000 / (30000 * 1.0005)) * 1e6 + 1e-12) / 1e6);
  // Commission bps (10 bps = 0.10% per side) + slippage bps (5 bps adverse per side)
  assert.ok(cryptoRep.trades[0].entryPrice > 30000);
  assert.ok(cryptoRep.trades[0].exitPrice < 30000);
  assert.ok(cryptoRep.summary.commissionPaid > 1.9 && cryptoRep.summary.commissionPaid < 2.1);

  // Equity commission_per_share + short borrow fee accrual
  const shortRep = runBacktest(
    flatBars,
    { entries: [{ id: 'S', dir: 'short', when: buyOnBar1 }], closes: [{ id: 'S', when: closeOnBar5 }], exits: [] },
    { initialCapital: 10000, symbol: 'AAPL', positionSizing: 'fixed_shares', riskPerTrade: 100, commissionPerShare: 0.01, borrowFeeAnnualPct: 36.5 },
  );
  assert.equal(shortRep.trades[0].commission, 2); // 100 shares * $0.01 * 2 sides
  // 4 days open at 36.5% annual -> 0.1% per day -> $10/day * 4 days = $40
  assert.ok(Math.abs(shortRep.summary.borrowFeesPaid - 40) < 1e-6);
  assert.ok(Math.abs(shortRep.trades[0].pnl - (-42)) < 1e-6);
});

// ---------------------------------------------------------------------------
// 4. Intrabar Tie-Breaker, Gap-Through Opens, Scale-Out, Breakeven, Time Stop, Min Profit, Daily Loss Limit
// ---------------------------------------------------------------------------
test('intrabar stop_first vs target_first, gap-through fills, scale-out, breakeven, time stop, min-profit gate, and daily loss limit', () => {
  // Tie-breaker: bar 2 enters at open 100; bar 3 hits BOTH low 90 (stop 95) and high 115 (target 110)
  const tieBars = [
    { time: 1704067200, open: 100, high: 101, low: 99, close: 100, volume: 100 },
    { time: 1704153600, open: 100, high: 101, low: 99, close: 100, volume: 100 },
    { time: 1704240000, open: 100, high: 101, low: 99, close: 100, volume: 100 },
    { time: 1704326400, open: 100, high: 115, low: 90, close: 105, volume: 100 },
  ];
  const rules = {
    entries: [{ id: 'L', dir: 'long', when: [false, true, false, false] }],
    closes: [],
    exits: [{ from: null, stopLoss: 5, takeProfit: 10 }],
  };
  const stopFirst = runBacktest(tieBars, rules, { intrabarOrder: 'stop_first', positionSizing: 'fixed_shares', riskPerTrade: 10 });
  const targetFirst = runBacktest(tieBars, rules, { intrabarOrder: 'target_first', positionSizing: 'fixed_shares', riskPerTrade: 10 });
  assert.equal(stopFirst.trades[0].reason, 'Stop loss');
  assert.equal(stopFirst.trades[0].exitPrice, 95);
  assert.equal(targetFirst.trades[0].reason, 'Take profit');
  assert.ok(Math.abs(targetFirst.trades[0].exitPrice - 110) < 1e-9);

  // Gap-through open fills at worse open (88 < 95 stop)
  const gapBars = [...tieBars.slice(0, 3), { time: 1704326400, open: 88, high: 102, low: 87, close: 99, volume: 100 }];
  const gapRep = runBacktest(gapBars, rules, { positionSizing: 'fixed_shares', riskPerTrade: 10 });
  assert.equal(gapRep.trades[0].exitPrice, 88);
  assert.equal(gapRep.trades[0].reason, 'Stop loss');

  // Scale-out at 2R + move stop to breakeven at 1R
  const scaleBars = [
    { time: 1704067200, open: 100, high: 101, low: 99, close: 100, volume: 100 },
    { time: 1704153600, open: 100, high: 101, low: 99, close: 100, volume: 100 }, // signal on close
    { time: 1704240000, open: 100, high: 102, low: 99, close: 101, volume: 100 }, // fill at 100, stop dist = 5
    { time: 1704326400, open: 101, high: 111, low: 100, close: 108, volume: 100 }, // hits 2R (110) -> scale out 50%, BE armed (>=1R=105)
    { time: 1704412800, open: 105, high: 106, low: 99, close: 99, volume: 100 }, // drops through BE (100) -> exits remaining 50% at 100
  ];
  const scaleRep = runBacktest(
    scaleBars,
    { entries: [{ id: 'L', dir: 'long', when: [false, true, false, false, false] }], closes: [], exits: [{ from: null, stopLoss: 5 }] },
    { positionSizing: 'fixed_shares', riskPerTrade: 10, scaleOutPct: 50, scaleOutAtR: 2, moveStopToBreakevenAtR: 1 },
  );
  assert.equal(scaleRep.trades.length, 2);
  assert.equal(scaleRep.trades[0].qty, 5);
  assert.equal(scaleRep.trades[0].exitPrice, 110);
  assert.equal(scaleRep.trades[1].qty, 5);
  assert.equal(scaleRep.trades[1].reason, 'Breakeven stop');
  assert.equal(scaleRep.trades[1].exitPrice, 100);

  // Time stop (daily bars) & require_min_profit_pct exit gate
  const tsBars = Array.from({ length: 10 }, (_, i) => ({
    time: 1704067200 + i * 86400,
    open: 100,
    high: 101,
    low: 99,
    close: i === 4 ? 100.5 : 100, // +0.5% on bar 4 (< 2% min profit)
    volume: 100,
  }));
  const tsRep = runBacktest(
    tsBars,
    {
      entries: [{ id: 'L', dir: 'long', when: tsBars.map((_, i) => i === 0) }],
      closes: [{ id: 'L', when: tsBars.map((_, i) => i === 4), requireMinProfitPct: 2 }],
      exits: [],
    },
    { timeStopDays: 5, positionSizing: 'fixed_shares', riskPerTrade: 10 },
    null,
    86400,
  );
  // Close on bar 4 was blocked because +0.5% < 2%, so trade exits via Time stop queued on bar 6 (5 bars after entry bar 1) -> fills bar 7
  assert.equal(tsRep.trades.length, 1);
  assert.equal(tsRep.trades[0].reason, 'Time stop');
  assert.equal(tsRep.trades[0].exitIndex, 7);

  // Daily loss limit halts new entries on same UTC day
  const intradayBars = [
    { time: 1704067200 + 0 * 3600, open: 100, high: 100, low: 100, close: 100, volume: 100 }, // signal 1
    { time: 1704067200 + 1 * 3600, open: 100, high: 100, low: 94, close: 94, volume: 100 },  // enters 100, stops at 95 (-5% >= 3% daily limit)
    { time: 1704067200 + 2 * 3600, open: 95, high: 96, low: 94, close: 95, volume: 100 },   // signal 2 same UTC day (should be halted!)
    { time: 1704067200 + 3 * 3600, open: 95, high: 96, low: 94, close: 95, volume: 100 },
  ];
  const dllRep = runBacktest(
    intradayBars,
    {
      entries: [{ id: 'L', dir: 'long', when: [true, false, true, false] }],
      closes: [],
      exits: [{ from: null, stopLoss: 5 }],
    },
    { initialCapital: 10000, sizeType: 'percent', sizeValue: 100, dailyLossLimitPct: 3 },
    null,
    3600,
  );
  assert.equal(dllRep.trades.length, 1);
  assert.equal(dllRep.openTrades.length, 0);
});

// ---------------------------------------------------------------------------
// 5. Annualization (252d Equities vs 365d Crypto, 2190 bars/yr on 4h crypto)
// ---------------------------------------------------------------------------
test('asset-class annualization uses 252 trading days for equities and 365 days (2190 on 4h) for crypto', () => {
  assert.equal(detectAssetClass('AAPL'), 'equity');
  assert.equal(detectAssetClass('SPY'), 'equity');
  assert.equal(detectAssetClass('BTC-USD'), 'crypto');
  assert.equal(detectAssetClass('BINANCE:BTCUSDT'), 'crypto');
  assert.equal(detectAssetClass('ETHUSDT'), 'crypto');

  assert.equal(barsPerYearFor(86400, 'equity'), 252);
  assert.equal(barsPerYearFor(86400, 'crypto'), 365);
  assert.equal(barsPerYearFor(14400, 'crypto'), 2190); // 365 * 6 = 2190 bars/year on 4h crypto
  assert.equal(barsPerYearFor(3600, 'crypto'), 8760);

  const bars = makeBars(100, { tfSec: 14400 });
  const eqRep = runBacktest(bars, { entries: [], closes: [], exits: [] }, { symbol: 'AAPL' }, null, 86400);
  const crRep = runBacktest(bars, { entries: [], closes: [], exits: [] }, { symbol: 'BTC-USD' }, null, 14400);
  assert.equal(eqRep.summary.annualizationDays, 252);
  assert.equal(eqRep.summary.barsPerYear, 252);
  assert.equal(crRep.summary.annualizationDays, 365);
  assert.equal(crRep.summary.barsPerYear, 2190);
});

// ---------------------------------------------------------------------------
// 6. Walk-Forward Validation (Rolling & Anchored, Purge & Embargo) & Holdout
// ---------------------------------------------------------------------------
test('runValidationSuite computes holdout split and rolling/anchored walk-forward folds with purge & embargo', () => {
  const bars = makeBars(300);
  const runSeg = (startIdx, endIdx) => {
    const slice = bars.slice(startIdx, endIdx + 1);
    return runBacktest(
      slice,
      {
        entries: [{ id: 'L', dir: 'long', when: slice.map((_, i) => i % 10 === 1) }],
        closes: [{ id: 'L', when: slice.map((_, i) => i % 10 === 6) }],
        exits: [],
      },
      { initialCapital: 10000, symbol: 'AAPL' },
    );
  };

  const rolling = runValidationSuite(bars, runSeg, {
    holdout: { last_pct: 20 },
    walk_forward: { train_window: 100, test_window: 30, step: 30, mode: 'rolling', purge_bars: 5, embargo_bars: 3 },
  });
  assert.equal(rolling.holdout.lastPct, 20);
  assert.equal(rolling.holdout.holdoutBars, 60);
  assert.equal(rolling.holdout.inSampleBars, 240);
  assert.ok(rolling.walkForward.foldCount >= 3);
  assert.equal(rolling.walkForward.folds[0].trainStart, 0);
  assert.equal(rolling.walkForward.folds[0].trainEnd, 99);
  assert.equal(rolling.walkForward.folds[0].testStart, 105); // 99 + 1 + purge(5)
  assert.equal(rolling.walkForward.folds[0].testEnd, 134);
  assert.equal(rolling.walkForward.folds[1].trainStart, 33); // step(30) + embargo(3)
  // Every fold strictly stays inside development split [0..239]
  assert.ok(rolling.walkForward.folds.every((f) => f.testEnd < 240));

  const anchored = runValidationSuite(bars, runSeg, {
    walk_forward: { train_window: 100, test_window: 40, step: 40, mode: 'anchored', purge_bars: 2, embargo_bars: 0 },
  });
  assert.ok(anchored.walkForward.foldCount >= 3);
  assert.ok(anchored.walkForward.folds.every((f) => f.trainStart === 0));
  assert.equal(anchored.walkForward.folds[1].trainEnd, 139);
});

// ---------------------------------------------------------------------------
// 7. Multi-Symbol Shared-Capital Portfolio Engine + 1-to-1 Parity With Single-Symbol
// ---------------------------------------------------------------------------
test('runMultiSymbolBacktest matches runBacktest 1-to-1 for 1-symbol universe and enforces max_open_positions on multi-symbol', () => {
  const btcBars = makeBars(220, { seed: 1, drift: 0.002, amp: 0.025, tfSec: 14400 });
  const ethBars = makeBars(220, { seed: 4, drift: 0.0015, amp: 0.03, tfSec: 14400 });
  const solBars = makeBars(220, { seed: 7, drift: 0.003, amp: 0.035, tfSec: 14400 });

  const singleSpec = validateApexSwingSpec({
    strategy_id: 'parity_test',
    name: 'Parity Test',
    direction: 'long',
    universe: ['BTC-USD'],
    timeframe: '4h',
    entry: { require_all: [{ ema_fast_above_slow: true }, { rsi_below: 68 }] },
    exit: { any_of: [{ ema_fast_above_slow: false }, { rsi_above: 75 }] },
    risk: {
      initial_capital: 25000,
      position_sizing: 'percent_equity_risk',
      risk_per_trade: 1.5,
      max_position_pct_equity: 80,
      max_open_positions: 1,
      stop_loss_pct: 4,
      take_profit_pct: 9,
      scale_out_pct: 50,
      scale_out_at_r: 1.5,
      move_stop_to_breakeven_at_r: 1,
      intrabar_fill_order: 'stop_first',
    },
    costs: { commission_bps: 10, slippage_bps: 5 },
  });

  const cfg = buildSingleSymbolBacktestConfig(singleSpec, btcBars, { symbol: 'BTC-USD' });
  const singleRep = runBacktest(btcBars, cfg.rules, cfg.props, null, 14400);
  const portSingle = runMultiSymbolBacktest({ 'BTC-USD': btcBars }, singleSpec, { tfSec: 14400 });

  assert.ok(singleRep.trades.length > 3, 'expected multiple trades for parity check');
  assert.equal(portSingle.trades.length, singleRep.trades.length);
  assert.ok(Math.abs(portSingle.summary.netProfit - singleRep.summary.netProfit) < 1e-6);
  assert.ok(Math.abs(portSingle.summary.finalEquity - singleRep.summary.finalEquity) < 1e-6);
  assert.ok(Math.abs(portSingle.summary.commissionPaid - singleRep.summary.commissionPaid) < 1e-6);
  assert.equal(portSingle.summary.barsPerYear, 2190);
  for (let i = 0; i < singleRep.trades.length; i++) {
    assert.equal(portSingle.trades[i].entryIndex, singleRep.trades[i].entryIndex);
    assert.equal(portSingle.trades[i].exitIndex, singleRep.trades[i].exitIndex);
    assert.ok(Math.abs(portSingle.trades[i].qty - singleRep.trades[i].qty) < 1e-9);
    assert.ok(Math.abs(portSingle.trades[i].pnl - singleRep.trades[i].pnl) < 1e-6);
  }

  // Multi-symbol portfolio with max_open_positions: 2 and cross-sectional min_rs_rating
  const multiSpec = validateApexSwingSpec({
    strategy_id: 'multi_port',
    name: 'Multi Portfolio',
    direction: 'long',
    universe: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
    timeframe: '4h',
    entry: { require_all: [{ close_above_ema: 20 }, { min_rs_rating: 30 }] },
    exit: { close_below_ema: 20 },
    risk: {
      initial_capital: 100000,
      position_sizing: 'fixed_dollar_notional',
      risk_per_trade: 30000,
      max_open_positions: 2,
      stop_loss_pct: 6,
    },
    costs: { commission_bps: 10, slippage_bps: 5 },
  });
  const portMulti = runMultiSymbolBacktest(
    { 'BTC-USD': btcBars, 'ETH-USD': ethBars, 'SOL-USD': solBars },
    multiSpec,
    { benchmarkBars: btcBars, tfSec: 14400 },
  );
  assert.equal(portMulti.symbols.length, 3);
  assert.ok(portMulti.trades.length > 0);
  // Verify concurrent open positions never exceed 2 at any timeline bar
  for (let t = 0; t < portMulti.timeline.length; t++) {
    let openCount = 0;
    for (const tr of portMulti.trades) {
      if (tr.entryTimelineIdx <= t && t < tr.exitTimelineIdx) openCount++;
    }
    assert.ok(openCount <= 2, `concurrent open positions ${openCount} exceeded max_open_positions=2 at t=${t}`);
  }
});

// ---------------------------------------------------------------------------
// 8. End-to-End Worker + Sanitizer (ApexSwing YAML, ApexSwing JSON, Legacy spec-compiler YAML)
// ---------------------------------------------------------------------------
test('script-worker + sanitizeResult execute ApexSwing YAML, ApexSwing JSON, and legacy spec-compiler YAML cleanly', () => {
  const bars = makeBars(320, { seed: 3, drift: 0.001, amp: 0.025 });
  const bench = makeBars(320, { seed: 5, drift: 0.0005, amp: 0.01 });

  const apexYaml = `
strategy_id: e2e_yaml
name: E2E ApexSwing YAML
thesis: Trend + StochRSI pullback with validation
direction: long
universe: [AAPL, MSFT]
timeframe: 1d
entry:
  require_all:
    - close_above_sma: 20
    - market_above_sma: 20
    - any_of:
        - rsi_below: 60
        - macd_histogram_turns_positive: true
exit:
  any_of:
    - close_below_sma: 20
    - rsi_above: 75
  time_stop_days: 20
risk:
  initial_capital: 50000
  position_sizing: percent_equity_risk
  risk_per_trade: 1.5
  max_position_pct_equity: 50
  max_open_positions: 2
  stop_loss_pct: 5
  take_profit_pct: 12
  scale_out_pct: 50
  scale_out_at_r: 1.5
  move_stop_to_breakeven_at_r: 1
costs:
  commission_per_share: 0.005
  slippage_bps: 5
validation:
  walk_forward:
    train_window: 100
    test_window: 40
    step: 40
    mode: rolling
    purge_bars: 2
    embargo_bars: 1
  holdout:
    last_pct: 20
`;

  const yamlRes = runWorker(apexYaml, bars, { symbol: 'AAPL', benchmark: packBars(bench) });
  assert.equal(yamlRes.ok, true, yamlRes.error);
  const cleanYaml = sanitizeResult(yamlRes.result, { bars: bars.length });
  assert.equal(cleanYaml.meta.name, 'E2E ApexSwing YAML');
  assert.equal(cleanYaml.meta.strategy, true);
  assert.ok(cleanYaml.plots.length >= 1);
  assert.ok(cleanYaml.strategy.trades.length > 0);
  assert.equal(cleanYaml.strategy.summary.annualizationDays, 252);
  assert.ok(cleanYaml.strategy.validation.holdout.holdoutBars > 0);
  assert.ok(cleanYaml.strategy.validation.walkForward.foldCount >= 2);
  assert.equal(cleanYaml.strategy.apexMeta.strategyId, 'e2e_yaml');
  assert.deepEqual(cleanYaml.strategy.apexMeta.universe, ['AAPL', 'MSFT']);

  // ApexSwing JSON
  const apexJson = JSON.stringify({
    strategy_id: 'e2e_json',
    name: 'E2E Crypto JSON',
    direction: 'long',
    universe: ['BTC-USD'],
    timeframe: '4h',
    entry: { require_all: [{ ema_fast_above_slow: true }, { macd_above_signal: true }] },
    exit: { ema_fast_above_slow: false },
    risk: { initial_capital: 20000, position_sizing: 'fixed_dollar_notional', risk_per_trade: 10000, stop_loss_pct: 4 },
    costs: { commission_bps: 10, slippage_bps: 5 },
  });
  const jsonRes = runWorker(apexJson, bars, { symbol: 'BTC-USD', tfSec: 14400 });
  assert.equal(jsonRes.ok, true, jsonRes.error);
  const cleanJson = sanitizeResult(jsonRes.result, { bars: bars.length });
  assert.equal(cleanJson.strategy.summary.annualizationDays, 365);
  assert.equal(cleanJson.strategy.summary.barsPerYear, 2190);
  assert.ok(cleanJson.strategy.trades.length > 0);

  // Backward compatibility with legacy spec-compiler.js style YAML (`and`/`above`/`below`/`name` on entry)
  const legacySpecCompilerYaml = `
name: Legacy Spec Compiler Style
overlay: true
strategy:
  capital: 10000
  size: { percent: 100 }
indicators:
  fast: { fn: ema, source: close, length: 9 }
  slow: { fn: ema, source: close, length: 21 }
entries:
  - name: Long
    side: long
    when:
      and:
        - above: [fast, slow]
        - above: [close, fast]
closes:
  - id: Long
    when:
      below: [fast, slow]
`;
  const legRes = runWorker(legacySpecCompilerYaml, bars);
  assert.equal(legRes.ok, true, legRes.error);
  assert.ok(legRes.result.strategy.trades.length > 0);
});

// ---------------------------------------------------------------------------
// 9. Duration-based Walk-Forward Windows (540d / 180d / 90d) + User Config
// ---------------------------------------------------------------------------
test('user risk/costs/validation YAML with 540d/180d/90d walk-forward durations runs cleanly end-to-end', () => {
  const dailyBars = makeBars(1500, { startTs: 1577836800, tfSec: 86400, seed: 11, drift: 0.0008, amp: 0.022 });
  const userYaml = `
strategy_id: user_swing_test
name: User Swing Validation Test
direction: long
universe: [AAPL, MSFT, NVDA]
timeframe: 1d

entry:
  require_all:
    - ema_fast_above_slow: true
    - close_above_sma: 20

exit:
  any_of:
    - ema_fast_above_slow: false
    - rsi_above: 78

risk:
  position_sizing: percent_equity_risk
  risk_per_trade: 1.5
  max_position_pct_equity: 22
  max_open_positions: 3
  stop_loss_pct: 7
  trailing_stop_pct: 10
  scale_out_pct: 50
  scale_out_at_r: 2
  move_stop_to_breakeven_at_r: 1.5
  daily_loss_limit_pct: 2.5

costs:
  commission_per_share: 0.005
  slippage_bps: 6

validation:
  walk_forward:
    train_window: 540d
    test_window: 180d
    step: 90d
    mode: rolling
    purge_bars: 5
    embargo_bars: 2
  holdout:
    last_pct: 20
`;

  const res = runWorker(userYaml, dailyBars, { symbol: 'AAPL', tfSec: 86400 });
  assert.equal(res.ok, true, res.error);
  const clean = sanitizeResult(res.result, { bars: dailyBars.length });

  assert.equal(clean.strategy.props.maxPositionPctEquity, 22);
  assert.equal(clean.strategy.props.maxOpenPositions, 3);
  assert.equal(clean.strategy.props.scaleOutPct, 50);
  assert.equal(clean.strategy.props.scaleOutAtR, 2);
  assert.equal(clean.strategy.props.moveStopToBreakevenAtR, 1.5);
  assert.equal(clean.strategy.props.dailyLossLimitPct, 2.5);
  assert.equal(clean.strategy.props.commissionPerShare, 0.005);
  assert.equal(clean.strategy.props.slippageBps, 6);
  assert.equal(clean.strategy.summary.annualizationDays, 252);
  assert.ok(clean.strategy.trades.length > 5);

  const { holdout, walkForward } = clean.strategy.validation;
  assert.equal(holdout.lastPct, 20);
  assert.equal(holdout.holdoutBars, 300);
  assert.equal(holdout.inSampleBars, 1200);
  assert.equal(walkForward.mode, 'rolling');
  assert.equal(walkForward.trainWindow, '540d');
  assert.equal(walkForward.testWindow, '180d');
  assert.equal(walkForward.step, '90d');
  assert.equal(walkForward.purgeBars, 5);
  assert.equal(walkForward.embargoBars, 2);
  assert.ok(walkForward.foldCount >= 5, `expected >= 5 rolling folds on 1200 dev bars, got ${walkForward.foldCount}`);
  // Verify exact fold 1 bounds: 540d train (0..539) + 5 purge -> test starts 545, lasts 180d (545..724)
  assert.equal(walkForward.folds[0].trainStart, 0);
  assert.equal(walkForward.folds[0].trainEnd, 539);
  assert.equal(walkForward.folds[0].testStart, 545);
  assert.equal(walkForward.folds[0].testEnd, 724);
  // Fold 2 steps 90d + 2 embargo -> starts at bar 92
  assert.equal(walkForward.folds[1].trainStart, 92);
  assert.ok(walkForward.folds.every((f) => f.testEnd < 1200));
});

