// Watchlist Signal Scanner & Strategy Parameter Optimizer helpers.
// Pure, worker-backed utilities used by StrategyTester's Scanner and Optimizer tabs.

import { engine } from './scripts.js';
import { createFeed, displayTicker } from './datafeed.js';
import { strategyNeedsBenchmark, strategyNeedsSmartMoney, benchmarkSymbolFor } from './strategy-spec.js';
import { apiUrl } from './env.js';

/** Extracts the latest actionable signal state from a backtest report. */
export function extractLatestSignal(report, bars) {
  if (!report || !bars?.length) return { signal: 'FLAT', side: null, barIndex: -1, time: null, price: null, barsAgo: null };
  const lastIdx = bars.length - 1;
  const open = Array.isArray(report.openTrades) && report.openTrades.length
    ? report.openTrades[report.openTrades.length - 1]
    : null;
  if (open) {
    const barsAgo = Math.max(0, lastIdx - open.entryIndex);
    return {
      signal: open.side === 'short' ? 'SHORT' : 'LONG',
      side: open.side,
      active: true,
      fresh: barsAgo <= 3,
      barIndex: open.entryIndex,
      time: bars[open.entryIndex]?.time ?? null,
      price: open.entryPrice,
      pnlPct: open.pnlPct ?? 0,
      barsAgo,
    };
  }
  const trades = Array.isArray(report.trades) ? report.trades : [];
  const last = trades.length ? trades[trades.length - 1] : null;
  if (last) {
    const barsAgo = Math.max(0, lastIdx - last.exitIndex);
    return {
      signal: 'FLAT',
      side: last.side,
      active: false,
      fresh: false,
      barIndex: last.exitIndex,
      time: bars[last.exitIndex]?.time ?? null,
      price: last.exitPrice,
      pnlPct: last.pnlPct ?? 0,
      barsAgo,
    };
  }
  return { signal: 'FLAT', side: null, active: false, fresh: false, barIndex: -1, time: null, price: null, barsAgo: null };
}

/** Builds evenly spaced numeric grid values for a parameter optimization sweep. */
export function buildParamValues(min, max, step, maxCount = 25) {
  const lo = Number(min);
  const hi = Number(max);
  const st = Number(step);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !Number.isFinite(st) || st <= 0) return [];
  if (hi < lo) return [];
  const out = [];
  const decimals = Math.max(0, (String(st).split('.')[1] || '').length, (String(lo).split('.')[1] || '').length);
  const scale = 10 ** Math.min(decimals, 6);
  for (let v = lo; v <= hi + st * 1e-6 && out.length < maxCount; v += st) {
    out.push(Math.round(v * scale) / scale);
  }
  return out;
}

/** Builds Cartesian product of 1 or 2 parameter ranges, capped safely. */
export function buildParamGrid(specs, maxCombinations = 60) {
  const active = (specs || []).filter((s) => s && s.key && Array.isArray(s.values) && s.values.length);
  if (!active.length) return [];
  let combos = [{}];
  for (const spec of active) {
    const next = [];
    for (const base of combos) {
      for (const val of spec.values) {
        next.push({ ...base, [spec.key]: val });
        if (next.length >= maxCombinations) break;
      }
      if (next.length >= maxCombinations) break;
    }
    combos = next;
  }
  return combos;
}

/** Returns numeric strategy inputs suitable for optimization. */
export function optimizableParams(defParams = [], currentParams = {}) {
  return (defParams || [])
    .filter((p) => p && (p.type === 'number' || p.type === 'int' || p.type === 'float' || typeof p.def === 'number'))
    .map((p) => {
      const cur = Number.isFinite(Number(currentParams?.[p.key])) ? Number(currentParams[p.key]) : Number(p.def);
      const isInt = p.type === 'int' || (Number.isInteger(cur) && (!p.step || Number.isInteger(p.step)));
      const step = Number(p.step) > 0 ? Number(p.step) : (isInt ? Math.max(1, Math.round(Math.abs(cur) * 0.25) || 1) : Number((Math.abs(cur) * 0.2 || 0.2).toFixed(2)));
      const min = p.min != null ? Number(p.min) : (isInt ? Math.max(1, cur - step * 2) : Math.max(0.1, Number((cur - step * 2).toFixed(2))));
      const max = p.max != null ? Number(p.max) : (isInt ? cur + step * 2 : Number((cur + step * 2).toFixed(2)));
      return { key: p.key, label: p.label || p.key, current: cur, min, max, step, isInt };
    });
}

async function fetchSmartMoneyForBars(symbol, bars, tzOffset = 0) {
  if (!bars?.length) return null;
  const off = Number.isFinite(tzOffset) ? tzOffset : 0;
  const fromMs = (Number.isFinite(bars[0].utcTime) ? bars[0].utcTime : bars[0].time - off) * 1000;
  const toMs = (Number.isFinite(bars[bars.length - 1].utcTime) ? bars[bars.length - 1].utcTime : bars[bars.length - 1].time - off) * 1000;
  try {
    const q = new URLSearchParams({ symbol, from: String(Math.floor(fromMs)), to: String(Math.ceil(toMs)) });
    const r = await fetch(apiUrl(`api/modules/smart-money/series?${q}`), { credentials: 'same-origin' });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j?.points) ? j : null;
  } catch {
    return null;
  }
}

/**
 * Scans a list of symbols against the active strategy using live feeds and the script worker.
 * Reports progress via `onProgress({ done, total, symbol })` and supports cancellation via `signal`.
 */
export async function scanWatchlistSymbols({
  symbols,
  tf,
  code,
  params = {},
  strategyProps = null,
  onProgress,
  signal,
}) {
  const unique = [...new Set((symbols || []).filter(Boolean))];
  const results = [];
  const needsBench = strategyNeedsBenchmark(code);
  const needsSm = strategyNeedsSmartMoney(code);
  const benchCache = new Map();

  const loadBench = async (sym) => {
    const bSym = benchmarkSymbolFor(sym);
    if (benchCache.has(bSym)) return benchCache.get(bSym);
    const bf = createFeed(bSym, tf);
    try {
      const init = await bf.loadInitial();
      const b = init?.bars || null;
      benchCache.set(bSym, b);
      return b;
    } catch {
      benchCache.set(bSym, null);
      return null;
    } finally {
      bf.close?.();
    }
  };

  let done = 0;
  for (const sym of unique) {
    if (signal?.aborted) break;
    onProgress?.({ done, total: unique.length, symbol: displayTicker(sym) });
    const feed = createFeed(sym, tf);
    try {
      const init = await feed.loadInitial();
      if (signal?.aborted) break;
      const bars = init?.bars || [];
      if (bars.length < 10) {
        results.push({ symbol: sym, ticker: displayTicker(sym), error: 'Not enough bars', signal: 'FLAT' });
        done++;
        continue;
      }
      const [benchmark, smartMoney] = await Promise.all([
        needsBench ? loadBench(sym) : Promise.resolve(null),
        needsSm ? fetchSmartMoneyForBars(sym, bars, init?.meta?.tzOffset) : Promise.resolve(null),
      ]);
      if (signal?.aborted) break;
      const res = await engine().run(
        code,
        bars,
        params,
        {
          tfSec: tf.sec,
          symbol: sym,
          tzOffset: init?.meta?.tzOffset,
          strategy: strategyProps,
          benchmark,
          smartMoney,
          noPlots: true,
        },
        `scan:${sym}`,
        { timeoutMs: 12000 },
      );
      if (signal?.aborted) break;
      if (!res?.strategy) {
        results.push({ symbol: sym, ticker: displayTicker(sym), error: 'Not a strategy', signal: 'FLAT' });
      } else {
        const s = res.strategy.summary;
        const latest = extractLatestSignal(res.strategy, bars);
        results.push({
          symbol: sym,
          ticker: displayTicker(sym),
          lastClose: bars[bars.length - 1]?.close ?? null,
          ...latest,
          netProfitPct: s.netProfitPct,
          netProfit: s.netProfit,
          winRate: s.winRate,
          profitFactor: s.profitFactor,
          trades: s.trades,
          maxDrawdownPct: s.maxDrawdownPct,
          sharpe: s.sharpe,
        });
      }
    } catch (e) {
      results.push({ symbol: sym, ticker: displayTicker(sym), error: e?.message || 'Scan failed', signal: 'FLAT' });
    } finally {
      feed.close?.();
    }
    done++;
  }
  onProgress?.({ done, total: unique.length, symbol: '' });
  return results;
}

/**
 * Runs a parameter sweep with optional In-Sample / Out-of-Sample split.
 * Evaluates each parameter combination on IS bars and OOS bars independently.
 */
export async function optimizeStrategyGrid({
  bars,
  tfSec,
  symbol,
  tzOffset,
  code,
  baseParams = {},
  strategyProps = null,
  combinations = [],
  splitPct = 70,
  benchmark = null,
  smartMoney = null,
  onProgress,
  signal,
}) {
  if (!bars?.length || !combinations.length) return [];
  const clampedSplit = Math.max(50, Math.min(100, Number(splitPct) || 70));
  const splitIdx = clampedSplit < 100 ? Math.floor((bars.length * clampedSplit) / 100) : bars.length;
  const hasOos = clampedSplit < 100 && splitIdx >= 20 && bars.length - splitIdx >= 10;
  const isBars = hasOos ? bars.slice(0, splitIdx) : bars;
  const oosBars = hasOos ? bars.slice(splitIdx) : null;
  const rows = [];

  for (let i = 0; i < combinations.length; i++) {
    if (signal?.aborted) break;
    const combo = combinations[i];
    const merged = { ...baseParams, ...combo };
    onProgress?.({ done: i, total: combinations.length });
    try {
      const isRes = await engine().run(
        code,
        isBars,
        merged,
        { tfSec, symbol, tzOffset, strategy: strategyProps, benchmark, smartMoney, noPlots: true },
        `opt-is:${i}`,
        { timeoutMs: 10000 },
      );
      if (signal?.aborted) break;
      const isSum = isRes?.strategy?.summary;
      if (!isSum) continue;
      let oosSum = null;
      if (oosBars) {
        const oosRes = await engine().run(
          code,
          oosBars,
          merged,
          { tfSec, symbol, tzOffset, strategy: strategyProps, benchmark, smartMoney, noPlots: true },
          `opt-oos:${i}`,
          { timeoutMs: 10000 },
        );
        if (signal?.aborted) break;
        oosSum = oosRes?.strategy?.summary || null;
      }
      rows.push({
        combo,
        merged,
        isReturnPct: isSum.netProfitPct,
        isWinRate: isSum.winRate,
        isProfitFactor: isSum.profitFactor,
        isSharpe: isSum.sharpe,
        isMaxDdPct: isSum.maxDrawdownPct,
        isTrades: isSum.trades,
        oosReturnPct: oosSum?.netProfitPct ?? null,
        oosWinRate: oosSum?.winRate ?? null,
        oosProfitFactor: oosSum?.profitFactor ?? null,
        oosTrades: oosSum?.trades ?? null,
      });
    } catch {
      // Skip invalid combinations (e.g. fastLen >= slowLen)
    }
  }
  onProgress?.({ done: combinations.length, total: combinations.length });
  return rows;
}
