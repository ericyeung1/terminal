// ApexSwing Lab Walk-Forward Validation, Holdout Split, and Multi-Symbol Portfolio Backtester.
// Pure zero-dependency ES module: runs identically in Web Worker, browser UI, and Node tests.

import { runBacktest, detectAssetClass, barsPerYearFor, stats } from './backtest.js';
import {
  validateApexSwingSpec,
  parseWindowDuration,
  createRuleContext,
  evaluateConditionGroup,
  extractExitModifiers,
  computeRawRelativeStrength,
  alignBenchmarkCloses,
} from './apexswing-rules.js';

function findLastIdxBefore(bars, startIdx, maxIdx, targetTime) {
  let last = -1;
  for (let i = startIdx; i <= maxIdx; i++) {
    if (bars[i].time < targetTime) last = i;
    else break;
  }
  return last;
}

function findFirstIdxAtOrAfter(bars, startIdx, maxIdx, targetTime) {
  for (let i = startIdx; i <= maxIdx; i++) {
    if (bars[i].time >= targetTime) return i;
  }
  return -1;
}

/**
 * Evaluates walk-forward validation (`rolling` or `anchored`, with `purge_bars` & `embargo_bars`)
 * and reserved `holdout.last_pct` against a bar series using the caller's segment runner.
 * Supports both numeric bar counts (e.g. `160`) and calendar durations (e.g. `540d`, `180d`, `90d`).
 *
 * `runSegment(startIdx, endIdx)` must return a backtest report `{ summary, trades }` for bars `[startIdx .. endIdx]`.
 */
export function runValidationSuite(bars, runSegment, validationCfg) {
  if (!validationCfg || !Array.isArray(bars) || bars.length < 10) return null;
  const n = bars.length;
  let devEnd = n - 1;
  let holdout = null;

  // 1. Reserved Holdout Split (`holdout.last_pct`)
  const hoPct = validationCfg.holdout?.last_pct ?? 0;
  if (hoPct > 0 && hoPct < 90) {
    const hoBars = Math.max(2, Math.floor((n * hoPct) / 100));
    const hoStart = Math.max(2, n - hoBars);
    devEnd = hoStart - 1;
    const isRep = runSegment(0, devEnd);
    const hoRep = runSegment(hoStart, n - 1);
    holdout = {
      lastPct: hoPct,
      inSampleBars: devEnd + 1,
      holdoutBars: n - hoStart,
      splitIndex: hoStart,
      splitTime: bars[hoStart]?.time ?? null,
      inSample: pickMetrics(isRep),
      holdout: pickMetrics(hoRep),
    };
  }

  // 2. Walk-Forward Optimization / OOS Folds (strictly inside development split `[0 .. devEnd]`)
  let walkForward = null;
  const wf = validationCfg.walk_forward;
  if (wf) {
    const trainSpec = parseWindowDuration(wf.train_window, 'validation.walk_forward.train_window');
    const testSpec = parseWindowDuration(wf.test_window, 'validation.walk_forward.test_window');
    const stepSpec = wf.step != null
      ? parseWindowDuration(wf.step, 'validation.walk_forward.step')
      : testSpec;
    const purge = Math.max(0, Math.floor(wf.purge_bars || 0));
    const embargo = Math.max(0, Math.floor(wf.embargo_bars || 0));
    const anchored = wf.mode === 'anchored';
    const barDt = Math.max(60, (bars[Math.min(devEnd, 1)]?.time - bars[0]?.time) || 86400);

    const folds = [];
    let cursor = 0;
    let anchoredOffsetSec = 0;
    let guard = 0;

    while (guard++ < 500) {
      let trainStart;
      let trainEnd;
      if (anchored) {
        trainStart = 0;
        if (trainSpec.sec != null) {
          const targetTrainEndTime = bars[0].time + trainSpec.sec + anchoredOffsetSec;
          if (bars[devEnd].time + barDt < targetTrainEndTime) break;
          trainEnd = findLastIdxBefore(bars, 0, devEnd, targetTrainEndTime);
          if (trainEnd < 1) break;
        } else {
          const trainW = Math.max(2, Math.floor(trainSpec.bars));
          trainEnd = trainW + cursor - 1;
        }
      } else {
        trainStart = cursor;
        if (trainStart >= devEnd) break;
        if (trainSpec.sec != null) {
          const targetTrainEndTime = bars[trainStart].time + trainSpec.sec;
          if (bars[devEnd].time + barDt < targetTrainEndTime) break;
          trainEnd = findLastIdxBefore(bars, trainStart, devEnd, targetTrainEndTime);
          if (trainEnd < trainStart + 1) break;
        } else {
          const trainW = Math.max(2, Math.floor(trainSpec.bars));
          trainEnd = cursor + trainW - 1;
        }
      }

      const testStart = trainEnd + 1 + purge;
      if (testStart >= devEnd) break;

      let testEnd;
      if (testSpec.sec != null) {
        const targetTestEndTime = bars[testStart].time + testSpec.sec;
        if (bars[devEnd].time + barDt < targetTestEndTime) break;
        testEnd = findLastIdxBefore(bars, testStart, devEnd, targetTestEndTime);
        if (testEnd < testStart + 1) break;
      } else {
        const testW = Math.max(2, Math.floor(testSpec.bars));
        testEnd = testStart + testW - 1;
      }
      if (testEnd > devEnd) break;

      const trainRep = runSegment(trainStart, trainEnd);
      const testRep = runSegment(testStart, testEnd);
      folds.push({
        fold: folds.length + 1,
        trainStart,
        trainEnd,
        testStart,
        testEnd,
        trainStartTime: bars[trainStart]?.time ?? null,
        testStartTime: bars[testStart]?.time ?? null,
        testEndTime: bars[testEnd]?.time ?? null,
        train: pickMetrics(trainRep),
        test: pickMetrics(testRep),
      });

      if (anchored) {
        if (stepSpec.sec != null) {
          anchoredOffsetSec += stepSpec.sec + embargo * barDt;
        } else {
          cursor += Math.max(1, Math.floor(stepSpec.bars)) + embargo;
        }
      } else if (stepSpec.sec != null) {
        const nextIdx = findFirstIdxAtOrAfter(bars, trainStart + 1, devEnd, bars[trainStart].time + stepSpec.sec);
        if (nextIdx === -1) break;
        cursor = nextIdx + embargo;
      } else {
        cursor += Math.max(1, Math.floor(stepSpec.bars)) + embargo;
      }
    }

    const oosReturns = folds.map((f) => f.test.netProfitPct).filter(Number.isFinite);
    const oosSharpes = folds.map((f) => f.test.sharpe).filter(Number.isFinite);
    const oosTrades = folds.reduce((a, f) => a + (f.test.trades || 0), 0);
    const positiveFolds = oosReturns.filter((r) => r > 0).length;
    walkForward = {
      mode: wf.mode,
      trainWindow: trainSpec.raw,
      testWindow: testSpec.raw,
      step: stepSpec.raw,
      purgeBars: purge,
      embargoBars: embargo,
      foldCount: folds.length,
      folds,
      aggregate: {
        oosTrades,
        avgOosReturnPct: oosReturns.length ? oosReturns.reduce((a, b) => a + b, 0) / oosReturns.length : null,
        avgOosSharpe: oosSharpes.length ? oosSharpes.reduce((a, b) => a + b, 0) / oosSharpes.length : null,
        positiveFoldPct: folds.length ? (positiveFolds / folds.length) * 100 : null,
        worstFoldReturnPct: oosReturns.length ? Math.min(...oosReturns) : null,
      },
    };
  }

  return { holdout, walkForward };
}

function pickMetrics(rep) {
  const s = rep?.summary || {};
  return {
    netProfit: s.netProfit ?? 0,
    netProfitPct: s.netProfitPct ?? 0,
    trades: s.trades ?? 0,
    winRate: s.winRate ?? null,
    profitFactor: s.profitFactor ?? null,
    maxDrawdownPct: s.maxDrawdownPct ?? 0,
    sharpe: s.sharpe ?? null,
    sortino: s.sortino ?? null,
  };
}

// ---------------------------------------------------------------------------
// Multi-Symbol Shared-Capital Portfolio Backtest Engine (ApexSwing Lab Parity)
// ---------------------------------------------------------------------------

function quantizeQty(qty, decimals) {
  if (decimals == null || !Number.isFinite(decimals)) return qty;
  const f = 10 ** Math.max(0, Math.min(8, Math.floor(decimals)));
  return Math.floor(qty * f + 1e-12) / f;
}

/**
 * Simulates a shared-capital multi-symbol portfolio across `universe` tickers with a global
 * `max_open_positions` cap, cross-sectional 1-99 RS Rating, benchmark alignment, and identical
 * execution math to single-symbol `runBacktest`.
 *
 * When `universe.length === 1` and `max_open_positions === 1`, produces 1-to-1 matching trades & P&L.
 *
 * @param {Record<string, Array<{time,open,high,low,close,volume}>>} symbolBarsMap
 * @param {object} rawSpec - Parsed ApexSwing YAML/JSON object (or already validated spec)
 * @param {{ benchmarkBars?: Array, tfSec?: number }} opts
 */
export function runMultiSymbolBacktest(symbolBarsMap, rawSpec, { benchmarkBars = null, tfSec = null } = {}) {
  const spec = rawSpec.metadata && rawSpec.risk && rawSpec.costs ? rawSpec : validateApexSwingSpec(rawSpec);
  const symbols = spec.metadata.universe.length
    ? spec.metadata.universe.filter((sym) => Array.isArray(symbolBarsMap[sym]) && symbolBarsMap[sym].length > 0)
    : Object.keys(symbolBarsMap).filter((sym) => Array.isArray(symbolBarsMap[sym]) && symbolBarsMap[sym].length > 0);

  if (!symbols.length) {
    throw new Error('No bar data available for any symbol in strategy universe');
  }

  const effectiveTfSec = tfSec || spec.metadata.tfSec || 86400;
  const assetClass = detectAssetClass(symbols[0]);
  const annualizationDays = assetClass === 'equity' ? 252 : 365;
  const barsPerYear = barsPerYearFor(effectiveTfSec, assetClass);
  const qtyDecimals = spec.risk.position_sizing && assetClass === 'crypto' ? 6 : null;

  // Build union timeline sorted ascending
  const timeSet = new Set();
  const symIndexMaps = new Map();
  for (const sym of symbols) {
    const arr = symbolBarsMap[sym];
    const m = new Map();
    for (let i = 0; i < arr.length; i++) {
      timeSet.add(arr[i].time);
      m.set(arr[i].time, i);
    }
    symIndexMaps.set(sym, m);
  }
  const timeline = [...timeSet].sort((a, b) => a - b);
  const T = timeline.length;

  // Cross-sectional 1-99 RS Rating when multiple symbols & benchmark are present
  const rsSeriesBySym = new Map();
  if (symbols.length > 1 && benchmarkBars?.length) {
    const rawBySym = new Map();
    for (const sym of symbols) {
      const bars = symbolBarsMap[sym];
      const closes = bars.map((b) => b.close);
      const benchAligned = alignBenchmarkCloses(bars, benchmarkBars);
      rawBySym.set(sym, computeRawRelativeStrength(closes, benchAligned));
      rsSeriesBySym.set(sym, new Array(bars.length).fill(NaN));
    }
    for (let tIdx = 0; tIdx < T; tIdx++) {
      const ts = timeline[tIdx];
      const ranked = [];
      for (const sym of symbols) {
        const bi = symIndexMaps.get(sym).get(ts);
        if (bi == null) continue;
        const val = rawBySym.get(sym)[bi];
        if (Number.isFinite(val)) ranked.push({ sym, bi, val });
      }
      if (!ranked.length) continue;
      ranked.sort((a, b) => a.val - b.val);
      const len = ranked.length;
      for (let r = 0; r < len; r++) {
        const score = len === 1 ? 50 : Math.max(1, Math.min(99, Math.round(1 + (r / (len - 1)) * 98)));
        rsSeriesBySym.get(ranked[r].sym)[ranked[r].bi] = score;
      }
    }
  }

  // Precompute signals & ATR per symbol
  const symData = new Map();
  const dir = spec.metadata.direction;
  const longExitMods = extractExitModifiers(spec.exit.long);
  const shortExitMods = extractExitModifiers(spec.exit.short);
  const timeStopDays = spec.risk.time_stop_days ?? longExitMods.timeStopDays ?? shortExitMods.timeStopDays ?? 0;
  const globalMinProf = spec.risk.require_min_profit_pct ?? null;

  for (const sym of symbols) {
    const bars = symbolBarsMap[sym];
    const ctx = createRuleContext(bars, {
      benchmarkBars,
      rsRatingSeries: rsSeriesBySym.get(sym) || null,
    });
    const longEntry = (dir === 'long' || dir === 'both') && spec.entry.long ? evaluateConditionGroup(spec.entry.long, ctx) : null;
    const shortEntry = (dir === 'short' || dir === 'both') && spec.entry.short ? evaluateConditionGroup(spec.entry.short, ctx) : null;
    const longExit = (dir === 'long' || dir === 'both') && spec.exit.long ? evaluateConditionGroup(spec.exit.long, ctx) : null;
    const shortExit = (dir === 'short' || dir === 'both') && spec.exit.short ? evaluateConditionGroup(spec.exit.short, ctx) : null;
    const atrSeries = (spec.risk.position_sizing === 'volatility_atr' || spec.risk.scale_out_at_r > 0 || spec.risk.move_stop_to_breakeven_at_r > 0)
      ? ctx.atr14()
      : null;
    symData.set(sym, { bars, longEntry, shortEntry, longExit, shortExit, atrSeries, lastClose: bars[0].close });
  }

  // Shared portfolio state
  const initialCapital = spec.risk.initial_capital;
  const maxOpenPositions = spec.risk.max_open_positions ?? symbols.length;
  const totalSlipRate = (spec.costs.slippage_bps || 0) / 10000;
  const slip = (price, isBuy) => price * (1 + (isBuy ? 1 : -1) * totalSlipRate);
  const calcComm = (px, qty) => (Math.abs(px * qty) * (spec.costs.commission_bps || 0)) / 10000
    + Math.abs(qty) * (spec.costs.commission_per_share || 0);
  const inWindow = (ts) => (spec.metadata.dataStartTs == null || ts >= spec.metadata.dataStartTs)
    && (spec.metadata.dataEndTs == null || ts <= spec.metadata.dataEndTs);

  const openLots = new Map(); // symbol -> lot (one net position per symbol)
  const pendingBySym = new Map(); // symbol -> array of orders to fill at next bar open
  const trades = [];
  const equity = new Float64Array(T);
  const drawdown = new Float64Array(T);
  let realized = 0;
  let commissionPaid = 0;
  let borrowFeesPaid = 0;
  let curDay = null;
  let dayStartEquity = initialCapital;
  let dailyHalted = false;
  let barsInMarket = 0;

  const markPrice = (sym, override) => override ?? symData.get(sym).lastClose;
  const portfolioOpenPnl = (overrides = null) => {
    let sum = 0;
    for (const [sym, lot] of openLots) {
      const px = markPrice(sym, overrides?.get(sym));
      sum += (lot.side === 'long' ? px - lot.price : lot.price - px) * lot.qty;
    }
    return sum;
  };
  const portfolioEquity = (overrides = null) => initialCapital + realized + portfolioOpenPnl(overrides);

  const resolveStopDist = (sym, px, bi) => {
    let dist = null;
    if (spec.risk.stop_loss_pct > 0) dist = px * (spec.risk.stop_loss_pct / 100);
    const atrArr = symData.get(sym).atrSeries;
    const ref = bi > 0 ? bi - 1 : bi;
    if (dist == null && atrArr && Number.isFinite(atrArr[ref]) && atrArr[ref] > 0) {
      dist = atrArr[ref] * (spec.risk.atr_stop_mult || 2);
    }
    return dist;
  };

  function closeLot(sym, lot, price, bi, tIdx, reason, frac = 1) {
    const f = Math.max(0, Math.min(1, frac));
    if (f <= 0) return;
    const isPartial = f < 0.999999;
    let qtyToClose = isPartial ? lot.qty * f : lot.qty;
    if (isPartial && qtyDecimals != null) qtyToClose = quantizeQty(qtyToClose, qtyDecimals);
    if (!(qtyToClose > 0)) return;
    if (qtyToClose >= lot.qty * 0.999999) qtyToClose = lot.qty;
    const actualFrac = qtyToClose / lot.qty;

    const px = slip(price, lot.side === 'short');
    const comm = calcComm(px, qtyToClose);
    const gross = (lot.side === 'long' ? px - lot.price : lot.price - px) * qtyToClose;
    const entryCommShare = lot.entryComm * actualFrac;
    const borrowShare = lot.borrowFee * actualFrac;
    realized += gross - comm;
    commissionPaid += comm;
    const pnl = gross - comm - entryCommShare - borrowShare;
    trades.push({
      symbol: sym,
      id: lot.id,
      side: lot.side,
      qty: qtyToClose,
      entryIndex: lot.entryBarIdx,
      exitIndex: bi,
      entryTimelineIdx: lot.entryTIdx,
      exitTimelineIdx: tIdx,
      entryTime: lot.entryTime,
      exitTime: timeline[tIdx],
      entryPrice: lot.price,
      exitPrice: px,
      reason,
      pnl,
      pnlPct: (pnl / (lot.price * qtyToClose)) * 100,
      commission: comm + entryCommShare,
      borrowFee: borrowShare,
      runup: lot.runup * actualFrac,
      drawdown: lot.dd * actualFrac,
      bars: bi - lot.entryBarIdx,
    });
    if (qtyToClose >= lot.qty - 1e-12) {
      openLots.delete(sym);
    } else {
      lot.qty -= qtyToClose;
      lot.entryComm -= entryCommShare;
      lot.borrowFee -= borrowShare;
      lot.runup *= (1 - actualFrac);
      lot.dd *= (1 - actualFrac);
      lot.scaledOut = true;
    }
  }

  function openLot(sym, order, price, bi, tIdx, openOverrides) {
    if (dailyHalted || !inWindow(timeline[tIdx])) return;
    const existing = openLots.get(sym);
    if (existing && existing.side !== order.dir) {
      closeLot(sym, existing, price, bi, tIdx, 'Reverse');
    }
    if (openLots.has(sym)) return;
    if (openLots.size >= maxOpenPositions) return;

    const px = slip(price, order.dir === 'long');
    const eq = portfolioEquity(openOverrides);
    if (eq <= 0) return;

    const stopDist = resolveStopDist(sym, px, bi);
    const atrArr = symData.get(sym).atrSeries;
    const ref = bi > 0 ? bi - 1 : bi;
    const atrVal = atrArr ? atrArr[ref] : NaN;
    const rpt = Number(spec.risk.risk_per_trade);
    let qty;
    switch (spec.risk.position_sizing) {
      case 'fixed_dollar_risk': {
        const dollars = Number.isFinite(rpt) && rpt > 0 ? rpt : eq * 0.01;
        qty = stopDist && stopDist > 0 ? dollars / stopDist : dollars / px;
        break;
      }
      case 'percent_equity_risk': {
        const pct = Number.isFinite(rpt) && rpt > 0 ? rpt : 1;
        const dollars = eq * (pct / 100);
        qty = stopDist && stopDist > 0 ? dollars / stopDist : dollars / px;
        break;
      }
      case 'fixed_dollar_notional': {
        const dollars = Number.isFinite(rpt) && rpt > 0 ? rpt : eq;
        qty = dollars / px;
        break;
      }
      case 'fixed_shares':
        qty = Number.isFinite(rpt) && rpt > 0 ? rpt : 1;
        break;
      case 'volatility_atr': {
        const dollars = Number.isFinite(rpt) && rpt > 0 ? (rpt <= 100 ? eq * (rpt / 100) : rpt) : eq * 0.01;
        const atrDist = Number.isFinite(atrVal) && atrVal > 0 ? atrVal * (spec.risk.atr_stop_mult || 2) : stopDist;
        qty = atrDist && atrDist > 0 ? dollars / atrDist : dollars / px;
        break;
      }
      default: {
        const pct = spec.risk.max_position_pct_equity ?? (100 / Math.max(1, maxOpenPositions));
        qty = (eq * (pct / 100)) / px;
      }
    }

    if (spec.risk.max_position_pct_equity != null && spec.risk.max_position_pct_equity > 0) {
      qty = Math.min(qty, (eq * (spec.risk.max_position_pct_equity / 100)) / px);
    }
    if (qtyDecimals != null) qty = quantizeQty(qty, qtyDecimals);
    if (!(qty > 0) || !Number.isFinite(qty)) return;

    const comm = calcComm(px, qty);
    realized -= comm;
    commissionPaid += comm;
    openLots.set(sym, {
      symbol: sym,
      id: order.id,
      side: order.dir,
      qty,
      price: px,
      entryBarIdx: bi,
      entryTIdx: tIdx,
      entryTime: timeline[tIdx],
      entryComm: comm,
      borrowFee: 0,
      best: order.dir === 'long' ? -Infinity : Infinity,
      runup: 0,
      dd: 0,
      initialStopDist: stopDist,
      breakeven: false,
      scaledOut: false,
    });
  }

  for (let tIdx = 0; tIdx < T; tIdx++) {
    const ts = timeline[tIdx];
    const openOverrides = new Map();
    const activeSyms = [];
    for (const sym of symbols) {
      const bi = symIndexMaps.get(sym).get(ts);
      if (bi != null) {
        activeSyms.push({ sym, bi, b: symData.get(sym).bars[bi] });
        openOverrides.set(sym, symData.get(sym).bars[bi].open);
      }
    }

    const dayKey = Math.floor(ts / 86400);
    if (dayKey !== curDay) {
      curDay = dayKey;
      dayStartEquity = portfolioEquity(openOverrides);
      dailyHalted = false;
    }

    // Borrow fee accrual on short positions
    if (spec.costs.borrow_fee_annual_pct > 0 && openLots.size && tIdx > 0) {
      const dtSec = Math.max(0, ts - timeline[tIdx - 1]) || effectiveTfSec;
      const rate = (spec.costs.borrow_fee_annual_pct / 100) * (dtSec / (365 * 86400));
      for (const lot of openLots.values()) {
        if (lot.side === 'short') {
          const fee = Math.abs(lot.price * lot.qty) * rate;
          lot.borrowFee += fee;
          realized -= fee;
          borrowFeesPaid += fee;
        }
      }
    }

    // 1. Execute pending closes/scale-outs first across all symbols
    for (const { sym, bi, b } of activeSyms) {
      const orders = pendingBySym.get(sym);
      if (!orders?.length) continue;
      for (const o of orders) {
        const lot = openLots.get(sym);
        if (!lot) continue;
        if (o.type === 'close') closeLot(sym, lot, b.open, bi, tIdx, o.reason || 'Close');
        else if (o.type === 'scale_out' && !lot.scaledOut) closeLot(sym, lot, b.open, bi, tIdx, o.reason || 'Scale out', o.pct / 100);
      }
    }
    // 2. Execute pending entries across symbols (deterministic universe order)
    for (const { sym, bi, b } of activeSyms) {
      const orders = pendingBySym.get(sym);
      if (!orders?.length) continue;
      for (const o of orders) {
        if (o.type === 'entry') openLot(sym, o, b.open, bi, tIdx, openOverrides);
      }
      pendingBySym.delete(sym);
    }

    // 3. Intrabar stops, targets, trailing, scale-out, breakeven, and bar close mark-to-market
    for (const { sym, bi, b } of activeSyms) {
      const sd = symData.get(sym);
      sd.lastClose = b.close;
      const lot = openLots.get(sym);
      if (!lot) continue;

      const long = lot.side === 'long';
      let stop = null, stopReason = 'Stop loss', target = null;
      const addStop = (p, reason) => {
        if (p != null && (stop == null || (long ? p > stop : p < stop))) { stop = p; stopReason = reason; }
      };
      if (spec.risk.stop_loss_pct > 0) {
        addStop(long ? lot.price * (1 - spec.risk.stop_loss_pct / 100) : lot.price * (1 + spec.risk.stop_loss_pct / 100), 'Stop loss');
      }
      if (spec.risk.take_profit_pct > 0) {
        target = long ? lot.price * (1 + spec.risk.take_profit_pct / 100) : lot.price * (1 - spec.risk.take_profit_pct / 100);
      }
      if (spec.risk.trailing_stop_pct > 0 && Number.isFinite(lot.best)) {
        addStop(long ? lot.best * (1 - spec.risk.trailing_stop_pct / 100) : lot.best * (1 + spec.risk.trailing_stop_pct / 100), 'Trailing stop');
      }
      if (lot.breakeven) addStop(lot.price, 'Breakeven stop');

      let exited = false;
      if (long) {
        if (stop != null && b.open <= stop) { closeLot(sym, lot, b.open, bi, tIdx, stopReason); exited = true; }
        else if (target != null && b.open >= target) { closeLot(sym, lot, b.open, bi, tIdx, 'Take profit'); exited = true; }
      } else {
        if (stop != null && b.open >= stop) { closeLot(sym, lot, b.open, bi, tIdx, stopReason); exited = true; }
        else if (target != null && b.open <= target) { closeLot(sym, lot, b.open, bi, tIdx, 'Take profit'); exited = true; }
      }

      if (!exited) {
        const stopHit = stop != null && (long ? b.low <= stop : b.high >= stop);
        const targetHit = target != null && (long ? b.high >= target : b.low <= target);
        if (stopHit && targetHit) {
          if (spec.risk.intrabar_fill_order === 'target_first') closeLot(sym, lot, target, bi, tIdx, 'Take profit');
          else closeLot(sym, lot, stop, bi, tIdx, stopReason);
          exited = true;
        } else if (stopHit) {
          closeLot(sym, lot, stop, bi, tIdx, stopReason);
          exited = true;
        } else if (targetHit) {
          closeLot(sym, lot, target, bi, tIdx, 'Take profit');
          exited = true;
        }
      }

      if (!exited && openLots.has(sym)) {
        if (spec.risk.scale_out_pct > 0 && spec.risk.scale_out_at_r > 0 && !lot.scaledOut && lot.initialStopDist > 0) {
          const rLevel = long
            ? lot.price + spec.risk.scale_out_at_r * lot.initialStopDist
            : lot.price - spec.risk.scale_out_at_r * lot.initialStopDist;
          if (long ? b.high >= rLevel : b.low <= rLevel) {
            const fillPx = long ? Math.max(b.open, rLevel) : Math.min(b.open, rLevel);
            closeLot(sym, lot, fillPx, bi, tIdx, `Scale out ${spec.risk.scale_out_at_r}R`, spec.risk.scale_out_pct / 100);
          }
        }
        if (spec.risk.move_stop_to_breakeven_at_r > 0 && !lot.breakeven && lot.initialStopDist > 0) {
          const beLevel = long
            ? lot.price + spec.risk.move_stop_to_breakeven_at_r * lot.initialStopDist
            : lot.price - spec.risk.move_stop_to_breakeven_at_r * lot.initialStopDist;
          if (long ? b.high >= beLevel : b.low <= beLevel) lot.breakeven = true;
        }
        lot.best = long ? Math.max(lot.best, b.high) : Math.min(lot.best, b.low);
        const fav = (long ? b.high - lot.price : lot.price - b.low) * lot.qty;
        const adv = (long ? lot.price - b.low : b.high - lot.price) * lot.qty;
        lot.runup = Math.max(lot.runup, fav);
        lot.dd = Math.max(lot.dd, adv);
      }
    }

    // 4. Daily loss limit check on close
    if (spec.risk.daily_loss_limit_pct > 0 && dayStartEquity > 0) {
      if (((dayStartEquity - portfolioEquity()) / dayStartEquity) * 100 >= spec.risk.daily_loss_limit_pct) {
        dailyHalted = true;
      }
    }

    // 5. Evaluate close & entry signals on bar close (queued for next bar open)
    for (const { sym, bi, b } of activeSyms) {
      const sd = symData.get(sym);
      const q = [];
      const lot = openLots.get(sym);
      if (lot) {
        const exitArr = lot.side === 'long' ? sd.longExit : sd.shortExit;
        const minProf = (lot.side === 'long' ? longExitMods.requireMinProfitPct : shortExitMods.requireMinProfitPct) ?? globalMinProf;
        if (exitArr?.[bi]) {
          const openRet = lot.side === 'long' ? (b.close / lot.price - 1) * 100 : (lot.price / b.close - 1) * 100;
          if (minProf == null || openRet >= minProf) {
            q.push({ type: 'close', id: lot.id, reason: 'Close' });
          }
        }
        if (timeStopDays > 0) {
          const elapsed = effectiveTfSec >= 86400 ? (bi - lot.entryBarIdx) >= timeStopDays : (b.time - lot.entryTime) >= timeStopDays * 86400;
          if (elapsed) q.push({ type: 'close', id: lot.id, reason: 'Time stop' });
        }
        if (spec.risk.scale_out_pct > 0 && spec.risk.scale_out_after_days > 0 && !lot.scaledOut) {
          const elapsed = effectiveTfSec >= 86400
            ? (bi - lot.entryBarIdx) >= spec.risk.scale_out_after_days
            : (b.time - lot.entryTime) >= spec.risk.scale_out_after_days * 86400;
          if (elapsed) q.push({ type: 'scale_out', id: lot.id, pct: spec.risk.scale_out_pct, reason: 'Scale out' });
        }
      }
      if (!dailyHalted && inWindow(ts)) {
        if (sd.longEntry?.[bi]) q.push({ type: 'entry', id: 'Long', dir: 'long' });
        if (sd.shortEntry?.[bi]) q.push({ type: 'entry', id: 'Short', dir: 'short' });
      }
      if (q.length) pendingBySym.set(sym, q);
    }

    if (openLots.size > 0) barsInMarket++;
    equity[tIdx] = portfolioEquity();
  }

  let peak = -Infinity, maxDD = 0, maxDDPct = 0;
  for (let i = 0; i < T; i++) {
    peak = Math.max(peak, equity[i]);
    const dd = peak - equity[i];
    drawdown[i] = peak > 0 ? -(dd / peak) * 100 : 0;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0 && dd / peak > maxDDPct) maxDDPct = dd / peak;
  }

  const openTrades = [...openLots.values()].map((l) => {
    const lastClose = symData.get(l.symbol).lastClose;
    const pnl = (l.side === 'long' ? lastClose - l.price : l.price - lastClose) * l.qty - l.entryComm - l.borrowFee;
    return {
      symbol: l.symbol,
      id: l.id,
      side: l.side,
      qty: l.qty,
      entryIndex: l.entryBarIdx,
      entryPrice: l.price,
      pnl,
      pnlPct: (pnl / (l.price * l.qty)) * 100,
      bars: (symData.get(l.symbol).bars.length - 1) - l.entryBarIdx,
    };
  });

  const rets = [];
  for (let i = 1; i < T; i++) if (equity[i - 1] > 0) rets.push(equity[i] / equity[i - 1] - 1);
  const mean = rets.reduce((a, r) => a + r, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length || 1));
  const downside = Math.sqrt(rets.reduce((a, r) => a + Math.min(r, 0) ** 2, 0) / (rets.length || 1));
  const perYear = Math.sqrt(barsPerYear);

  const perSymbol = {};
  for (const sym of symbols) {
    perSymbol[sym] = stats(trades.filter((tr) => tr.symbol === sym), initialCapital);
  }

  const summary = {
    ...stats(trades, initialCapital),
    long: stats(trades.filter((t) => t.side === 'long'), initialCapital),
    short: stats(trades.filter((t) => t.side === 'short'), initialCapital),
    maxDrawdown: maxDD,
    maxDrawdownPct: maxDDPct * 100,
    openPnl: openTrades.reduce((a, t) => a + t.pnl, 0),
    finalEquity: equity[T - 1] ?? initialCapital,
    sharpe: sd > 0 ? (mean / sd) * perYear : null,
    sortino: downside > 0 ? (mean / downside) * perYear : null,
    exposurePct: T ? (barsInMarket / T) * 100 : 0,
    commissionPaid,
    borrowFeesPaid,
    annualizationDays,
    barsPerYear,
    bars: T,
    symbols: symbols.length,
    maxOpenPositions,
  };

  return { spec, symbols, timeline, trades, openTrades, equity, drawdown, perSymbol, summary };
}
