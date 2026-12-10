// ApexSwing Lab Declarative YAML/JSON Strategy Schema Validator & Condition Primitive Evaluator.
// Pure zero-dependency ES module: runs identically in Web Worker, browser UI, and Node tests.

import {
  sma, ema, rsi, macd, bb, stochRsi, highest, lowest, dmi, atr, crossover, crossunder,
} from './indicators.js';
import { detectAssetClass } from './backtest.js';

export const VALID_DIRECTIONS = new Set(['long', 'short', 'both']);
export const VALID_TIMEFRAMES = new Set(['1d', '4h', '1h', '15m', '5m', '1m']);
export const VALID_SIZING_MODES = new Set([
  'fixed_dollar_risk',
  'percent_equity_risk',
  'fixed_dollar_notional',
  'fixed_shares',
  'volatility_atr',
]);
export const VALID_INTRABAR_ORDERS = new Set(['stop_first', 'target_first']);
export const VALID_WF_MODES = new Set(['rolling', 'anchored']);

export const APEX_PRIMITIVE_KEYS = new Set([
  'close_above_sma',
  'close_below_sma',
  'close_above_ema',
  'close_below_ema',
  'ema_fast_above_slow',
  'rsi_below',
  'rsi_above',
  'rsi2_below',
  'rsi2_above',
  'stoch_k_crosses_above',
  'stoch_k_crosses_below',
  'stoch_k_above',
  'stoch_k_below',
  'adx_above',
  'macd_above_signal',
  'macd_histogram_turns_negative',
  'macd_histogram_turns_positive',
  'price_breaks_donchian_high',
  'price_breaks_donchian_low',
  'close_below_bb_lower',
  'close_above_bb_upper',
  'volume_above_sma_mult',
  'prior_momentum_min_pct',
  'volatility_contraction_max_ratio',
  'market_above_sma',
  'market_ema_uptrend',
  'min_rs_rating',
]);

export const APEX_EXIT_MODIFIER_KEYS = new Set([
  'time_stop_days',
  'require_min_profit_pct',
]);

const GROUP_KEYS = new Set(['require_all', 'any_of', 'all', 'any', 'not']);
const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const TF_TO_SEC = { '1d': 86400, '4h': 14400, '1h': 3600, '15m': 900, '5m': 300, '1m': 60 };

export class ApexValidationError extends Error {
  constructor(message, { path = '' } = {}) {
    super(path ? `${path}: ${message}` : message);
    this.name = 'SpecError';
    this.path = path;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = Number.isFinite;

function fail(msg, path = '') {
  throw new ApexValidationError(msg, { path });
}

function assertPositiveNum(val, path) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    fail(`expected a positive number, got ${JSON.stringify(val)}`, path);
  }
  return val;
}

function assertNonNegNum(val, path) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    fail(`expected a non-negative number, got ${JSON.stringify(val)}`, path);
  }
  return val;
}

function assertFiniteNum(val, path) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    fail(`expected a finite number, got ${JSON.stringify(val)}`, path);
  }
  return val;
}

function assertBool(val, path) {
  if (typeof val !== 'boolean') {
    fail(`expected true or false, got ${JSON.stringify(val)}`, path);
  }
  return val;
}

/** Detects whether a parsed YAML/JSON object uses the ApexSwing Lab strategy schema. */
export function isApexSwingSpec(raw) {
  if (!isObj(raw)) return false;
  return Boolean(
    raw.strategy_id != null
    || raw.metadata != null
    || raw.universe != null
    || raw.direction != null
    || raw.entry != null
    || raw.entry_rules != null
    || raw.long_entry != null
    || raw.short_entry != null
    || raw.exit_rules != null
    || raw.long_exit != null
    || raw.short_exit != null
    || raw.risk != null
    || raw.position_management != null
    || raw.costs != null
    || raw.validation != null
  );
}

function validateConditionNode(node, path, { allowExitModifiers = false } = {}) {
  if (node === null || node === undefined) return null;
  if (!isObj(node)) fail('condition node must be an object/mapping', path);
  const keys = Object.keys(node);
  if (!keys.length) return {};

  for (const k of keys) {
    const val = node[k];
    const p = `${path}.${k}`;
    if (k === 'require_all' || k === 'any_of' || k === 'all' || k === 'any') {
      if (!Array.isArray(val) || val.length === 0) fail(`"${k}" must be a non-empty list`, p);
      val.forEach((child, idx) => validateConditionNode(child, `${p}[${idx}]`, { allowExitModifiers }));
      continue;
    }
    if (k === 'not') {
      validateConditionNode(val, p, { allowExitModifiers });
      continue;
    }
    if (APEX_EXIT_MODIFIER_KEYS.has(k)) {
      if (!allowExitModifiers) fail(`"${k}" is only allowed inside exit rules`, p);
      if (k === 'time_stop_days') assertPositiveNum(val, p);
      else assertFiniteNum(val, p);
      continue;
    }
    if (!APEX_PRIMITIVE_KEYS.has(k)) {
      fail(`unknown condition primitive "${k}"`, p);
    }
    switch (k) {
      case 'close_above_sma':
      case 'close_below_sma':
      case 'close_above_ema':
      case 'close_below_ema':
      case 'price_breaks_donchian_high':
      case 'price_breaks_donchian_low':
      case 'market_above_sma':
        assertPositiveNum(val, p);
        if (val < 1 || !Number.isInteger(val)) fail('period must be a positive integer', p);
        break;
      case 'ema_fast_above_slow':
      case 'macd_above_signal':
      case 'macd_histogram_turns_negative':
      case 'macd_histogram_turns_positive':
      case 'close_below_bb_lower':
      case 'close_above_bb_upper':
        assertBool(val, p);
        break;
      case 'market_ema_uptrend':
        if (typeof val !== 'boolean' && !isObj(val)) {
          fail('expected boolean or { fast, slow } object', p);
        }
        break;
      case 'rsi_below':
      case 'rsi_above':
      case 'rsi2_below':
      case 'rsi2_above':
      case 'stoch_k_crosses_above':
      case 'stoch_k_crosses_below':
      case 'stoch_k_above':
      case 'stoch_k_below':
      case 'adx_above':
        assertNonNegNum(val, p);
        if (val > 100) fail('oscillator threshold must be between 0 and 100', p);
        break;
      case 'min_rs_rating':
        assertFiniteNum(val, p);
        if (val < 1 || val > 99) fail('min_rs_rating must be between 1 and 99', p);
        break;
      case 'volume_above_sma_mult':
      case 'volatility_contraction_max_ratio':
        assertPositiveNum(val, p);
        break;
      case 'prior_momentum_min_pct':
        assertFiniteNum(val, p);
        break;
      default:
        break;
    }
  }
  return node;
}

function parseIsoDateTs(str, endOfDay = false) {
  if (!str) return null;
  if (typeof str !== 'string' || !DATE_ISO_RE.test(str)) {
    fail(`date must be YYYY-MM-DD, got ${JSON.stringify(str)}`, endOfDay ? 'data_end' : 'data_start');
  }
  const ms = Date.parse(`${str}T${endOfDay ? '23:59:59' : '00:00:00'}Z`);
  if (!Number.isFinite(ms)) fail(`invalid date "${str}"`);
  return Math.floor(ms / 1000);
}

const WINDOW_DUR_RE = /^(\d+(?:\.\d+)?)\s*(b|bar|bars|min|mins|h|hr|hrs|d|day|days|w|wk|wks|m|mo|mon|month|months|y|yr|yrs)$/i;
const UNIT_TO_SEC = {
  min: 60, mins: 60,
  h: 3600, hr: 3600, hrs: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 7 * 86400, wk: 7 * 86400, wks: 7 * 86400,
  m: 30 * 86400, mo: 30 * 86400, mon: 30 * 86400, month: 30 * 86400, months: 30 * 86400,
  y: 365 * 86400, yr: 365 * 86400, yrs: 365 * 86400,
};

/**
 * Parses a walk-forward window value: either a positive bar count (e.g. `160`)
 * or a duration string (e.g. `540d`, `180d`, `90d`, `12w`, `6mo`, `2y`, `24h`, `160b`).
 */
export function parseWindowDuration(val, path = 'window') {
  if (typeof val === 'number') {
    assertPositiveNum(val, path);
    return { raw: Math.floor(val), bars: Math.floor(val), sec: null };
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      assertPositiveNum(n, path);
      return { raw: Math.floor(n), bars: Math.floor(n), sec: null };
    }
    const m = WINDOW_DUR_RE.exec(trimmed);
    if (m) {
      const amt = Number(m[1]);
      if (!Number.isFinite(amt) || amt <= 0) fail(`expected a positive duration, got ${JSON.stringify(val)}`, path);
      const unit = m[2].toLowerCase();
      if (unit === 'b' || unit === 'bar' || unit === 'bars') {
        return { raw: trimmed, bars: Math.max(1, Math.floor(amt)), sec: null };
      }
      return { raw: trimmed, bars: null, sec: amt * UNIT_TO_SEC[unit] };
    }
  }
  fail(`expected a positive number of bars or duration (e.g. 540d, 180d, 90d, 12w, 6mo, 2y), got ${JSON.stringify(val)}`, path);
}

/**
 * Validates and normalizes an ApexSwing Lab YAML/JSON strategy spec into a canonical 6-section object.
 * Throws ApexValidationError (name: 'SpecError') on any schema violation.
 */
export function validateApexSwingSpec(raw) {
  if (!isObj(raw)) fail('Strategy document must be an object/mapping');
  const metaSrc = isObj(raw.metadata) ? { ...raw, ...raw.metadata } : raw;

  // 1. Metadata
  const strategyId = String(metaSrc.strategy_id || metaSrc.id || metaSrc.name || 'apex_strategy').trim();
  const name = String(metaSrc.name || metaSrc.title || strategyId).trim();
  const thesis = metaSrc.thesis != null ? String(metaSrc.thesis) : '';
  const direction = String(metaSrc.direction || 'long').toLowerCase();
  if (!VALID_DIRECTIONS.has(direction)) {
    fail(`direction must be one of long, short, both; got ${JSON.stringify(metaSrc.direction)}`, 'direction');
  }

  let universe = [];
  if (metaSrc.universe !== undefined) {
    if (!Array.isArray(metaSrc.universe) || metaSrc.universe.length === 0) {
      fail('universe must be a non-empty array of ticker strings', 'universe');
    }
    universe = metaSrc.universe.map((t, idx) => {
      if (typeof t !== 'string' || !t.trim()) fail('ticker must be a non-empty string', `universe[${idx}]`);
      return t.trim();
    });
  }

  const timeframe = metaSrc.timeframe != null ? String(metaSrc.timeframe).toLowerCase() : null;
  if (timeframe != null && !VALID_TIMEFRAMES.has(timeframe)) {
    fail(`timeframe must be one of ${[...VALID_TIMEFRAMES].join(', ')}; got ${JSON.stringify(metaSrc.timeframe)}`, 'timeframe');
  }
  const dataStart = metaSrc.data_start ?? null;
  const dataEnd = metaSrc.data_end ?? null;
  const dataStartTs = parseIsoDateTs(dataStart, false);
  const dataEndTs = parseIsoDateTs(dataEnd, true);
  if (dataStartTs != null && dataEndTs != null && dataStartTs > dataEndTs) {
    fail('data_start must be on or before data_end', 'data_start');
  }

  // 2. Entry & Exit Logic
  const rawEntry = raw.entry ?? raw.entry_rules ?? null;
  const rawExit = raw.exit ?? raw.exit_rules ?? null;
  let longEntry = raw.long_entry ?? null;
  let shortEntry = raw.short_entry ?? null;
  let longExit = raw.long_exit ?? null;
  let shortExit = raw.short_exit ?? null;

  if (isObj(rawEntry)) {
    if (rawEntry.long !== undefined || rawEntry.short !== undefined) {
      if (rawEntry.long !== undefined) longEntry = rawEntry.long;
      if (rawEntry.short !== undefined) shortEntry = rawEntry.short;
    } else if (direction === 'short') {
      shortEntry = rawEntry;
    } else if (direction === 'both') {
      longEntry = rawEntry;
    } else {
      longEntry = rawEntry;
    }
  }
  if (isObj(rawExit)) {
    if (rawExit.long !== undefined || rawExit.short !== undefined) {
      if (rawExit.long !== undefined) longExit = rawExit.long;
      if (rawExit.short !== undefined) shortExit = rawExit.short;
    } else if (direction === 'short') {
      shortExit = rawExit;
    } else {
      longExit = rawExit;
      if (direction === 'both' && !shortExit) shortExit = rawExit;
    }
  }

  if (longEntry) validateConditionNode(longEntry, 'entry.long', { allowExitModifiers: false });
  if (shortEntry) validateConditionNode(shortEntry, 'entry.short', { allowExitModifiers: false });
  if (longExit) validateConditionNode(longExit, 'exit.long', { allowExitModifiers: true });
  if (shortExit) validateConditionNode(shortExit, 'exit.short', { allowExitModifiers: true });

  if (!longEntry && !shortEntry) {
    fail('strategy must define entry rules (entry, entry_rules, long_entry, or short_entry)', 'entry');
  }

  // 3. Risk & Position Management
  const riskSrc = isObj(raw.risk)
    ? raw.risk
    : isObj(raw.position_management)
      ? raw.position_management
      : isObj(raw.risk_management)
        ? raw.risk_management
        : {};
  const risk = {
    initial_capital: riskSrc.initial_capital ?? riskSrc.capital ?? raw.initial_capital ?? raw.capital ?? 100000,
    position_sizing: riskSrc.position_sizing ?? null,
    risk_per_trade: riskSrc.risk_per_trade ?? null,
    atr_stop_mult: riskSrc.atr_stop_mult ?? 2,
    max_position_pct_equity: riskSrc.max_position_pct_equity ?? null,
    max_open_positions: riskSrc.max_open_positions ?? null,
    daily_loss_limit_pct: riskSrc.daily_loss_limit_pct ?? null,
    stop_loss_pct: riskSrc.stop_loss_pct ?? null,
    take_profit_pct: riskSrc.take_profit_pct ?? null,
    trailing_stop_pct: riskSrc.trailing_stop_pct ?? null,
    scale_out_pct: riskSrc.scale_out_pct ?? 0,
    scale_out_at_r: riskSrc.scale_out_at_r ?? 0,
    scale_out_after_days: riskSrc.scale_out_after_days ?? 0,
    move_stop_to_breakeven_at_r: riskSrc.move_stop_to_breakeven_at_r ?? 0,
    intrabar_fill_order: riskSrc.intrabar_fill_order ?? riskSrc.tie_breaker ?? 'stop_first',
    time_stop_days: riskSrc.time_stop_days ?? null,
    require_min_profit_pct: riskSrc.require_min_profit_pct ?? null,
  };

  assertPositiveNum(risk.initial_capital, 'risk.initial_capital');
  if (risk.position_sizing != null && !VALID_SIZING_MODES.has(risk.position_sizing)) {
    fail(`position_sizing must be one of ${[...VALID_SIZING_MODES].join(', ')}; got ${JSON.stringify(risk.position_sizing)}`, 'risk.position_sizing');
  }
  if (risk.risk_per_trade != null) assertPositiveNum(risk.risk_per_trade, 'risk.risk_per_trade');
  if (risk.atr_stop_mult != null) assertPositiveNum(risk.atr_stop_mult, 'risk.atr_stop_mult');
  if (risk.max_position_pct_equity != null) assertPositiveNum(risk.max_position_pct_equity, 'risk.max_position_pct_equity');
  if (risk.max_open_positions != null) {
    assertPositiveNum(risk.max_open_positions, 'risk.max_open_positions');
    if (!Number.isInteger(risk.max_open_positions)) fail('must be a positive integer', 'risk.max_open_positions');
  }
  if (risk.daily_loss_limit_pct != null) assertNonNegNum(risk.daily_loss_limit_pct, 'risk.daily_loss_limit_pct');
  if (risk.stop_loss_pct != null) assertNonNegNum(risk.stop_loss_pct, 'risk.stop_loss_pct');
  if (risk.take_profit_pct != null) assertNonNegNum(risk.take_profit_pct, 'risk.take_profit_pct');
  if (risk.trailing_stop_pct != null) assertNonNegNum(risk.trailing_stop_pct, 'risk.trailing_stop_pct');
  if (risk.scale_out_pct != null) {
    assertNonNegNum(risk.scale_out_pct, 'risk.scale_out_pct');
    if (risk.scale_out_pct >= 100) fail('scale_out_pct must be < 100', 'risk.scale_out_pct');
  }
  if (risk.scale_out_at_r != null) assertNonNegNum(risk.scale_out_at_r, 'risk.scale_out_at_r');
  if (risk.scale_out_after_days != null) assertNonNegNum(risk.scale_out_after_days, 'risk.scale_out_after_days');
  if (risk.move_stop_to_breakeven_at_r != null) assertNonNegNum(risk.move_stop_to_breakeven_at_r, 'risk.move_stop_to_breakeven_at_r');
  if (!VALID_INTRABAR_ORDERS.has(risk.intrabar_fill_order)) {
    fail(`intrabar_fill_order must be stop_first or target_first`, 'risk.intrabar_fill_order');
  }

  // 4. Costs
  const costSrc = isObj(raw.costs) ? raw.costs : {};
  const costs = {
    commission_per_share: costSrc.commission_per_share ?? 0,
    commission_bps: costSrc.commission_bps ?? 0,
    slippage_bps: costSrc.slippage_bps ?? 0,
    borrow_fee_annual_pct: costSrc.borrow_fee_annual_pct ?? 0,
  };
  assertNonNegNum(costs.commission_per_share, 'costs.commission_per_share');
  assertNonNegNum(costs.commission_bps, 'costs.commission_bps');
  assertNonNegNum(costs.slippage_bps, 'costs.slippage_bps');
  assertNonNegNum(costs.borrow_fee_annual_pct, 'costs.borrow_fee_annual_pct');

  // 5. Validation (Walk-forward & Holdout)
  const valSrc = isObj(raw.validation) ? raw.validation : null;
  let validation = null;
  if (valSrc) {
    let walkForward = null;
    const wf = valSrc.walk_forward ?? valSrc.walkForward ?? null;
    if (isObj(wf)) {
      const mode = String(wf.mode || wf.type || (wf.anchored ? 'anchored' : 'rolling')).toLowerCase();
      if (!VALID_WF_MODES.has(mode)) fail(`walk_forward mode must be rolling or anchored`, 'validation.walk_forward.mode');
      const tw = parseWindowDuration(wf.train_window, 'validation.walk_forward.train_window');
      const tew = parseWindowDuration(wf.test_window, 'validation.walk_forward.test_window');
      const stp = wf.step != null ? parseWindowDuration(wf.step, 'validation.walk_forward.step') : tew;
      walkForward = {
        train_window: tw.raw,
        test_window: tew.raw,
        step: stp.raw,
        mode,
        purge_bars: assertNonNegNum(wf.purge_bars ?? 0, 'validation.walk_forward.purge_bars'),
        embargo_bars: assertNonNegNum(wf.embargo_bars ?? 0, 'validation.walk_forward.embargo_bars'),
      };
    }
    let holdout = null;
    const ho = valSrc.holdout ?? null;
    if (isObj(ho) && ho.last_pct != null) {
      const pct = assertNonNegNum(ho.last_pct, 'validation.holdout.last_pct');
      if (pct >= 90) fail('holdout.last_pct must be < 90', 'validation.holdout.last_pct');
      holdout = { last_pct: pct };
    }
    if (walkForward || holdout) validation = { walk_forward: walkForward, holdout };
  }

  return {
    metadata: {
      strategy_id: strategyId,
      name,
      thesis,
      direction,
      universe,
      timeframe,
      tfSec: timeframe ? TF_TO_SEC[timeframe] : null,
      data_start: dataStart,
      data_end: dataEnd,
      dataStartTs,
      dataEndTs,
    },
    entry: { long: longEntry, short: shortEntry },
    exit: { long: longExit, short: shortExit },
    risk,
    costs,
    validation,
  };
}

// ---------------------------------------------------------------------------
// Benchmark Alignment & Relative Strength (1-99)
// ---------------------------------------------------------------------------

/** Aligns benchmark bar closes onto target bar timestamps using latest bar <= target.time (zero lookahead). */
export function alignBenchmarkCloses(targetBars, benchmarkBars) {
  const n = targetBars.length;
  const out = new Array(n).fill(NaN);
  if (!Array.isArray(benchmarkBars) || !benchmarkBars.length) return out;
  let j = 0;
  const m = benchmarkBars.length;
  for (let i = 0; i < n; i++) {
    const t = targetBars[i].time;
    while (j + 1 < m && benchmarkBars[j + 1].time <= t) j++;
    if (benchmarkBars[j].time <= t) out[i] = benchmarkBars[j].close;
  }
  return out;
}

/**
 * Computes weighted multi-period relative excess return vs benchmark (IBD-style 40/20/20/20 across 63/126/189/252 bars,
 * gracefully scaling to available lookbacks on shorter series).
 */
export function computeRawRelativeStrength(close, benchClose) {
  const n = close.length;
  const out = new Array(n).fill(NaN);
  const windows = [
    { len: 63, w: 0.4 },
    { len: 126, w: 0.2 },
    { len: 189, w: 0.2 },
    { len: 252, w: 0.2 },
  ];
  for (let i = 0; i < n; i++) {
    const c = close[i];
    const b = benchClose[i];
    if (!isNum(c) || !isNum(b) || c <= 0 || b <= 0) continue;
    let wSum = 0;
    let score = 0;
    for (const { len, w } of windows) {
      if (i >= len && isNum(close[i - len]) && close[i - len] > 0 && isNum(benchClose[i - len]) && benchClose[i - len] > 0) {
        const symRet = c / close[i - len] - 1;
        const mktRet = b / benchClose[i - len] - 1;
        score += w * ((symRet - mktRet) * 100);
        wSum += w;
      }
    }
    if (wSum === 0 && i >= 21 && isNum(close[i - 21]) && close[i - 21] > 0 && isNum(benchClose[i - 21]) && benchClose[i - 21] > 0) {
      const symRet = c / close[i - 21] - 1;
      const mktRet = b / benchClose[i - 21] - 1;
      score = (symRet - mktRet) * 100;
      wSum = 1;
    }
    if (wSum > 0) out[i] = score / wSum;
  }
  return out;
}

/** Maps a single-symbol excess relative strength series into a deterministic 1-99 RS Rating. */
export function computeSingleSymbolRsRating(close, benchClose) {
  const raw = computeRawRelativeStrength(close, benchClose);
  return raw.map((v) => {
    if (!isNum(v)) return NaN;
    // Center 0% excess return at 50; +33% excess -> ~99, -33% excess -> ~1
    return Math.max(1, Math.min(99, Math.round(50 + v * 1.5)));
  });
}

// ---------------------------------------------------------------------------
// Condition Primitive Evaluator (with memoized indicator cache)
// ---------------------------------------------------------------------------

/** Inspects a validated spec to see whether it references benchmark/market primitives. */
export function specNeedsBenchmark(spec) {
  const check = (node) => {
    if (!isObj(node)) return false;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'market_above_sma' || k === 'market_ema_uptrend' || k === 'min_rs_rating') return true;
      if (Array.isArray(v) && v.some(check)) return true;
      if (isObj(v) && check(v)) return true;
    }
    return false;
  };
  return check(spec.entry?.long) || check(spec.entry?.short) || check(spec.exit?.long) || check(spec.exit?.short);
}

/** Returns the default benchmark symbol for a given ticker or universe ('SPY' for equities, 'BTC-USD' for crypto). */
export function benchmarkSymbolFor(symbol, universe = []) {
  const probe = symbol || universe[0] || '';
  return detectAssetClass(probe) === 'crypto' ? 'BTCUSDT' : 'SPY';
}

/** Extracts exit modifiers (`time_stop_days`, `require_min_profit_pct`) embedded inside an exit condition tree. */
export function extractExitModifiers(node) {
  const mods = { timeStopDays: null, requireMinProfitPct: null };
  const walk = (x) => {
    if (!isObj(x)) return;
    if (x.time_stop_days != null) mods.timeStopDays = x.time_stop_days;
    if (x.require_min_profit_pct != null) mods.requireMinProfitPct = x.require_min_profit_pct;
    for (const k of ['require_all', 'any_of', 'all', 'any']) {
      if (Array.isArray(x[k])) x[k].forEach(walk);
    }
    if (isObj(x.not)) walk(x.not);
  };
  walk(node);
  return mods;
}

/** Creates a memoized indicator context for a single symbol's bar array. */
export function createRuleContext(bars, { benchmarkBars = null, rsRatingSeries = null } = {}) {
  const n = bars.length;
  const close = bars.map((b) => b.close);
  const high = bars.map((b) => b.high);
  const low = bars.map((b) => b.low);
  const volume = bars.map((b) => b.volume);
  const range = bars.map((b) => b.high - b.low);
  const benchClose = benchmarkBars ? alignBenchmarkCloses(bars, benchmarkBars) : null;
  const cache = new Map();
  const memo = (key, fn) => {
    if (!cache.has(key)) cache.set(key, fn());
    return cache.get(key);
  };

  return {
    n,
    bars,
    close,
    high,
    low,
    volume,
    range,
    benchClose,
    rsRatingSeries,
    smaClose: (len) => memo(`sma:${len}`, () => sma(close, len)),
    emaClose: (len) => memo(`ema:${len}`, () => ema(close, len)),
    rsi: (len) => memo(`rsi:${len}`, () => rsi(close, len)),
    stochRsi: () => memo('stochRsi:14:14:3:3', () => stochRsi(close, 14, 14, 3, 3)),
    dmi14: () => memo('dmi:14:14', () => dmi(bars, 14, 14)),
    atr14: () => memo('atr:14', () => atr(bars, 14)),
    macd12269: () => memo('macd:12:26:9', () => macd(close, 12, 26, 9)),
    bb20: () => memo('bb:20:2', () => bb(close, 20, 2)),
    donchianHigh: (len) => memo(`dch:${len}`, () => highest(high, len)),
    donchianLow: (len) => memo(`dcl:${len}`, () => lowest(low, len)),
    volSma20: () => memo('volSma:20', () => sma(volume, 20)),
    rangeSma: (len) => memo(`rngSma:${len}`, () => sma(range, len)),
    benchSma: (len) => memo(`bSma:${len}`, () => (benchClose ? sma(benchClose, len) : new Array(n).fill(NaN))),
    benchEma: (len) => memo(`bEma:${len}`, () => (benchClose ? ema(benchClose, len) : new Array(n).fill(NaN))),
    rsRating: () => memo('rsRating', () => {
      if (rsRatingSeries && rsRatingSeries.length === n) return rsRatingSeries;
      if (benchClose) return computeSingleSymbolRsRating(close, benchClose);
      return new Array(n).fill(NaN);
    }),
  };
}

function evalPrimitive(key, val, ctx) {
  const { n, close, volume, benchClose } = ctx;
  const out = new Array(n).fill(false);

  switch (key) {
    case 'close_above_sma': {
      const s = ctx.smaClose(val);
      for (let i = 0; i < n; i++) out[i] = isNum(s[i]) && close[i] > s[i];
      return out;
    }
    case 'close_below_sma': {
      const s = ctx.smaClose(val);
      for (let i = 0; i < n; i++) out[i] = isNum(s[i]) && close[i] < s[i];
      return out;
    }
    case 'close_above_ema': {
      const e = ctx.emaClose(val);
      for (let i = 0; i < n; i++) out[i] = isNum(e[i]) && close[i] > e[i];
      return out;
    }
    case 'close_below_ema': {
      const e = ctx.emaClose(val);
      for (let i = 0; i < n; i++) out[i] = isNum(e[i]) && close[i] < e[i];
      return out;
    }
    case 'ema_fast_above_slow': {
      const f = ctx.emaClose(9);
      const s = ctx.emaClose(21);
      for (let i = 0; i < n; i++) {
        if (isNum(f[i]) && isNum(s[i])) out[i] = val ? f[i] > s[i] : !(f[i] > s[i]);
      }
      return out;
    }
    case 'rsi_below': {
      const r = ctx.rsi(14);
      for (let i = 0; i < n; i++) out[i] = isNum(r[i]) && r[i] < val;
      return out;
    }
    case 'rsi_above': {
      const r = ctx.rsi(14);
      for (let i = 0; i < n; i++) out[i] = isNum(r[i]) && r[i] > val;
      return out;
    }
    case 'rsi2_below': {
      const r = ctx.rsi(2);
      for (let i = 0; i < n; i++) out[i] = isNum(r[i]) && r[i] < val;
      return out;
    }
    case 'rsi2_above': {
      const r = ctx.rsi(2);
      for (let i = 0; i < n; i++) out[i] = isNum(r[i]) && r[i] > val;
      return out;
    }
    case 'stoch_k_crosses_above': {
      const { k } = ctx.stochRsi();
      return crossover(k, val);
    }
    case 'stoch_k_crosses_below': {
      const { k } = ctx.stochRsi();
      return crossunder(k, val);
    }
    case 'stoch_k_above': {
      const { k } = ctx.stochRsi();
      for (let i = 0; i < n; i++) out[i] = isNum(k[i]) && k[i] > val;
      return out;
    }
    case 'stoch_k_below': {
      const { k } = ctx.stochRsi();
      for (let i = 0; i < n; i++) out[i] = isNum(k[i]) && k[i] < val;
      return out;
    }
    case 'adx_above': {
      const { adx } = ctx.dmi14();
      for (let i = 0; i < n; i++) out[i] = isNum(adx[i]) && adx[i] > val;
      return out;
    }
    case 'macd_above_signal': {
      const { macd: m, signal: s } = ctx.macd12269();
      for (let i = 0; i < n; i++) {
        if (isNum(m[i]) && isNum(s[i])) out[i] = val ? m[i] > s[i] : !(m[i] > s[i]);
      }
      return out;
    }
    case 'macd_histogram_turns_negative': {
      const { hist } = ctx.macd12269();
      const cu = crossunder(hist, 0);
      return val ? cu : cu.map((x, i) => isNum(hist[i]) && !x);
    }
    case 'macd_histogram_turns_positive': {
      const { hist } = ctx.macd12269();
      const co = crossover(hist, 0);
      for (let i = 1; i < n; i++) {
        if (!isNum(hist[i]) || !isNum(hist[i - 1])) continue;
        // Exact ApexSwing rising-inflection clause: ta.crossover(hist, 0) or (hist > hist[1] and hist > -close * 0.012)
        const cond = co[i] || (hist[i] > hist[i - 1] && hist[i] > -close[i] * 0.012);
        out[i] = val ? cond : !cond;
      }
      return out;
    }
    case 'price_breaks_donchian_high': {
      // Strictly prior N bars: [i - N .. i - 1] === ta.highest(high, N)[1]
      const hh = ctx.donchianHigh(val);
      for (let i = val; i < n; i++) {
        out[i] = isNum(hh[i - 1]) && close[i] > hh[i - 1];
      }
      return out;
    }
    case 'price_breaks_donchian_low': {
      // Strictly prior N bars: [i - N .. i - 1] === ta.lowest(low, N)[1]
      const ll = ctx.donchianLow(val);
      for (let i = val; i < n; i++) {
        out[i] = isNum(ll[i - 1]) && close[i] < ll[i - 1];
      }
      return out;
    }
    case 'close_below_bb_lower': {
      const { lower } = ctx.bb20();
      for (let i = 0; i < n; i++) {
        if (isNum(lower[i])) out[i] = val ? close[i] < lower[i] : !(close[i] < lower[i]);
      }
      return out;
    }
    case 'close_above_bb_upper': {
      const { upper } = ctx.bb20();
      for (let i = 0; i < n; i++) {
        if (isNum(upper[i])) out[i] = val ? close[i] > upper[i] : !(close[i] > upper[i]);
      }
      return out;
    }
    case 'volume_above_sma_mult': {
      const vs = ctx.volSma20();
      for (let i = 0; i < n; i++) out[i] = isNum(vs[i]) && volume[i] > vs[i] * val;
      return out;
    }
    case 'prior_momentum_min_pct': {
      // Exact Pine equivalent: math.max((close/close[21]-1)*100, (close/close[63]-1)*100) >= P
      for (let i = 63; i < n; i++) {
        const c21 = close[i - 21];
        const c63 = close[i - 63];
        if (c21 > 0 && c63 > 0) {
          const m21 = (close[i] / c21 - 1) * 100;
          const m63 = (close[i] / c63 - 1) * 100;
          out[i] = Math.max(m21, m63) >= val;
        }
      }
      return out;
    }
    case 'volatility_contraction_max_ratio': {
      // Exact Pine equivalent: ta.sma(high - low, 5) / ta.sma(high - low, 20) <= R
      const r5 = ctx.rangeSma(5);
      const r20 = ctx.rangeSma(20);
      for (let i = 0; i < n; i++) {
        if (isNum(r5[i]) && isNum(r20[i]) && r20[i] > 0) {
          out[i] = (r5[i] / r20[i]) <= val;
        }
      }
      return out;
    }
    case 'market_above_sma': {
      if (!benchClose) return out;
      const bs = ctx.benchSma(val);
      for (let i = 0; i < n; i++) out[i] = isNum(benchClose[i]) && isNum(bs[i]) && benchClose[i] > bs[i];
      return out;
    }
    case 'market_ema_uptrend': {
      if (!benchClose) return out;
      const fastLen = isObj(val) ? (val.fast || 9) : 9;
      const slowLen = isObj(val) ? (val.slow || 21) : 21;
      const want = isObj(val) ? true : Boolean(val);
      const bf = ctx.benchEma(fastLen);
      const bs = ctx.benchEma(slowLen);
      for (let i = 0; i < n; i++) {
        if (isNum(bf[i]) && isNum(bs[i])) out[i] = want ? bf[i] > bs[i] : !(bf[i] > bs[i]);
      }
      return out;
    }
    case 'min_rs_rating': {
      const rs = ctx.rsRating();
      for (let i = 0; i < n; i++) out[i] = isNum(rs[i]) && rs[i] >= val;
      return out;
    }
    default:
      fail(`Unsupported condition primitive "${key}"`);
  }
}

/**
 * Evaluates an ApexSwing boolean rule tree (`require_all`, `any_of`, `not`, primitive maps).
 * Returns a boolean array of length `ctx.n`, or `null` if the node contains ONLY exit modifiers (e.g. `time_stop_days`).
 */
export function evaluateConditionGroup(node, ctx) {
  if (!isObj(node)) return null;
  const parts = [];

  for (const [k, v] of Object.entries(node)) {
    if (APEX_EXIT_MODIFIER_KEYS.has(k)) continue;
    if (k === 'require_all' || k === 'all') {
      const sub = v.map((child) => evaluateConditionGroup(child, ctx)).filter(Boolean);
      if (sub.length) {
        const combined = new Array(ctx.n);
        for (let i = 0; i < ctx.n; i++) {
          let ok = true;
          for (let s = 0; s < sub.length; s++) if (!sub[s][i]) { ok = false; break; }
          combined[i] = ok;
        }
        parts.push(combined);
      }
    } else if (k === 'any_of' || k === 'any') {
      const sub = v.map((child) => evaluateConditionGroup(child, ctx)).filter(Boolean);
      if (sub.length) {
        const combined = new Array(ctx.n);
        for (let i = 0; i < ctx.n; i++) {
          let ok = false;
          for (let s = 0; s < sub.length; s++) if (sub[s][i]) { ok = true; break; }
          combined[i] = ok;
        }
        parts.push(combined);
      }
    } else if (k === 'not') {
      const inner = evaluateConditionGroup(v, ctx);
      if (inner) parts.push(inner.map((b) => !b));
    } else if (APEX_PRIMITIVE_KEYS.has(k)) {
      parts.push(evalPrimitive(k, v, ctx));
    }
  }

  if (!parts.length) return null;
  if (parts.length === 1) return parts[0];
  const combined = new Array(ctx.n);
  for (let i = 0; i < ctx.n; i++) {
    let ok = true;
    for (let s = 0; s < parts.length; s++) if (!parts[s][i]) { ok = false; break; }
    combined[i] = ok;
  }
  return combined;
}

/** Auto-extracts overlay chart plots for price-scale indicators referenced in an ApexSwing strategy. */
export function extractAutoPlots(spec, ctx) {
  const plots = [];
  const seen = new Set();
  const palette = ['#4FA3F7', '#FF9800', '#00BCD4', '#AB47BC', '#34B886', '#EC5246'];
  let colorIdx = 0;
  const add = (key, title, series, style = 'line') => {
    if (seen.has(key)) return;
    seen.add(key);
    plots.push({ title, series, color: palette[colorIdx++ % palette.length], style });
  };

  const walk = (node) => {
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'close_above_sma' || k === 'close_below_sma') {
        add(`sma:${v}`, `SMA ${v}`, ctx.smaClose(v));
      } else if (k === 'close_above_ema' || k === 'close_below_ema') {
        add(`ema:${v}`, `EMA ${v}`, ctx.emaClose(v));
      } else if (k === 'ema_fast_above_slow') {
        add('ema:9', 'EMA 9', ctx.emaClose(9));
        add('ema:21', 'EMA 21', ctx.emaClose(21));
      } else if (k === 'price_breaks_donchian_high') {
        const hh = ctx.donchianHigh(v);
        add(`dch:${v}`, `Donchian High ${v}`, hh.map((_, i) => (i >= v ? hh[i - 1] : NaN)), 'step');
      } else if (k === 'price_breaks_donchian_low') {
        const ll = ctx.donchianLow(v);
        add(`dcl:${v}`, `Donchian Low ${v}`, ll.map((_, i) => (i >= v ? ll[i - 1] : NaN)), 'step');
      } else if (k === 'close_below_bb_lower' || k === 'close_above_bb_upper') {
        const b = ctx.bb20();
        add('bb:upper', 'BB Upper', b.upper);
        add('bb:lower', 'BB Lower', b.lower);
      } else if (Array.isArray(v)) {
        v.forEach(walk);
      } else if (isObj(v)) {
        walk(v);
      }
    }
  };
  walk(spec.entry?.long);
  walk(spec.entry?.short);
  walk(spec.exit?.long);
  walk(spec.exit?.short);
  return plots;
}

/** Builds backtest props & rules for a validated ApexSwing spec on a single symbol. */
export function buildSingleSymbolBacktestConfig(spec, bars, { symbol = '', benchmarkBars = null, rsRatingSeries = null } = {}) {
  const ctx = createRuleContext(bars, { benchmarkBars, rsRatingSeries });
  const entries = [];
  const closes = [];
  const exits = [];

  const dir = spec.metadata.direction;
  if ((dir === 'long' || dir === 'both') && spec.entry.long) {
    const sig = evaluateConditionGroup(spec.entry.long, ctx);
    if (sig) entries.push({ id: 'Long', dir: 'long', when: sig });
  }
  if ((dir === 'short' || dir === 'both') && spec.entry.short) {
    const sig = evaluateConditionGroup(spec.entry.short, ctx);
    if (sig) entries.push({ id: 'Short', dir: 'short', when: sig });
  }

  const longExitMods = extractExitModifiers(spec.exit.long);
  const shortExitMods = extractExitModifiers(spec.exit.short);
  const timeStopDays = spec.risk.time_stop_days ?? longExitMods.timeStopDays ?? shortExitMods.timeStopDays ?? 0;
  const globalMinProf = spec.risk.require_min_profit_pct ?? null;

  if ((dir === 'long' || dir === 'both') && spec.exit.long) {
    const sig = evaluateConditionGroup(spec.exit.long, ctx);
    if (sig) {
      closes.push({
        id: 'Long',
        when: sig,
        requireMinProfitPct: longExitMods.requireMinProfitPct ?? globalMinProf,
      });
    }
  }
  if ((dir === 'short' || dir === 'both') && spec.exit.short) {
    const sig = evaluateConditionGroup(spec.exit.short, ctx);
    if (sig) {
      closes.push({
        id: 'Short',
        when: sig,
        requireMinProfitPct: shortExitMods.requireMinProfitPct ?? globalMinProf,
      });
    }
  }

  if (spec.risk.stop_loss_pct > 0 || spec.risk.take_profit_pct > 0 || spec.risk.trailing_stop_pct > 0) {
    exits.push({
      from: null,
      stopLoss: spec.risk.stop_loss_pct || 0,
      takeProfit: spec.risk.take_profit_pct || 0,
      trailing: spec.risk.trailing_stop_pct || 0,
      stopPrice: null,
      limitPrice: null,
    });
  }

  const resolvedSymbol = symbol || spec.metadata.universe[0] || '';
  const props = {
    initialCapital: spec.risk.initial_capital,
    sizeType: 'percent',
    sizeValue: spec.risk.max_position_pct_equity ?? 100,
    commission: 0,
    slippage: 0,
    pyramiding: 1,
    fillOn: 'open',
    intrabarOrder: spec.risk.intrabar_fill_order,
    commissionBps: spec.costs.commission_bps,
    commissionPerShare: spec.costs.commission_per_share,
    slippageBps: spec.costs.slippage_bps,
    borrowFeeAnnualPct: spec.costs.borrow_fee_annual_pct,
    positionSizing: spec.risk.position_sizing,
    riskPerTrade: spec.risk.risk_per_trade,
    atrStopMult: spec.risk.atr_stop_mult,
    maxPositionPctEquity: spec.risk.max_position_pct_equity,
    maxOpenPositions: spec.risk.max_open_positions,
    dailyLossLimitPct: spec.risk.daily_loss_limit_pct,
    scaleOutPct: spec.risk.scale_out_pct,
    scaleOutAtR: spec.risk.scale_out_at_r,
    scaleOutAfterDays: spec.risk.scale_out_after_days,
    moveStopToBreakevenAtR: spec.risk.move_stop_to_breakeven_at_r,
    timeStopDays,
    requireMinProfitPct: globalMinProf,
    symbol: resolvedSymbol,
    assetClass: detectAssetClass(resolvedSymbol),
    dataStartTs: spec.metadata.dataStartTs,
    dataEndTs: spec.metadata.dataEndTs,
    atrSeries: spec.risk.position_sizing === 'volatility_atr' || spec.risk.scale_out_at_r > 0 || spec.risk.move_stop_to_breakeven_at_r > 0
      ? ctx.atr14()
      : null,
  };

  return { ctx, rules: { entries, closes, exits }, props };
}
