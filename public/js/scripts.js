// User indicator scripts: storage, starter templates, and the engine that runs them in a worker.

import { uid } from './util.js';
import { sanitizeResult } from './script-sanitize.js';
import { usesUtcTime } from './script-time.js';
import { isStrategyCode } from './strategy-spec.js';
import { t } from './i18n.js';

const KEY = 'wickline.scripts';
const TIMEOUT_MS = 3000;

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export function packBars(bars, includeUtc = false) {
  const n = bars.length;
  const data = {
    time: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n),
    low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n),
  };
  if (includeUtc) data.utcTime = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (includeUtc) data.utcTime[i] = Number.isFinite(b.utcTime) ? b.utcTime : NaN;
    data.time[i] = b.time; data.open[i] = b.open; data.high[i] = b.high;
    data.low[i] = b.low; data.close[i] = b.close; data.volume[i] = b.volume;
  }
  return data;
}

export class ScriptError extends Error {
  /** `halted`: the script ran too long and was stopped (the message is in the UI language, so test this, not the text). */
  constructor(message, { line = null, logs = [], restarted = false, halted = false } = {}) {
    super(message);
    this.line = line;
    this.logs = logs;
    this.restarted = restarted;
    this.halted = halted;
  }
}

const IDLE_MS = 120000;  // a script's worker that hasn't run for this long is stopped
const MAX_WORKERS = 16;  // more scripts than this at once wait for a worker to become free

/** A short fingerprint of a script's code (for runs that don't name their script). */
function codeKey(code) {
  let h = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) { h ^= code.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `code:${code.length}:${(h >>> 0).toString(36)}`;
}

/** The worker of one script. A script can change things inside its worker, but only for itself. */
class ScriptWorker {
  constructor(key, engine) {
    this.key = key;
    this.engine = engine;
    this.pending = new Map();
    this.idleTimer = null;
    this.spawn();
  }

  spawn() {
    this.worker = new Worker(new URL('./script-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => this.settle(data);
    this.worker.onerror = (e) => {
      e.preventDefault?.();
      // An error between runs (say, from a timer the script left behind) leaves the worker usable.
      if (!this.pending.size) return;
      this.restart(new ScriptError(t('scr.engineError', { msg: String(e.message || 'unknown').slice(0, 200) }), { restarted: true }));
    };
  }

  send(job) {
    clearTimeout(this.idleTimer);
    const { data } = job;
    const limit = job.timeoutMs || TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!this.pending.has(job.id)) return;
      this.pending.delete(job.id);
      job.reject(new ScriptError(t('scr.timeout', { n: Math.round(limit / 1000) }), { halted: true }));
      // Other runs of this script waiting on the stopped worker are retried by their charts.
      this.restart(new ScriptError(t('scr.restarted'), { restarted: true }));
    }, limit);
    this.pending.set(job.id, { ...job, data: null, bars: data.time.length, timer });
    this.worker.postMessage({ id: job.id, code: job.code, data, inputs: job.inputs, ctx: job.ctx }, Object.values(data).map((a) => a.buffer));
  }

  settle(data) {
    const p = data && typeof data === 'object' ? this.pending.get(data.id) : null;
    if (!p) return;
    this.pending.delete(data.id);
    clearTimeout(p.timer);
    if (data.ok) {
      let res = null;
      try { res = sanitizeResult(data.result, { bars: p.bars }); } catch (e) { p.reject(new ScriptError(t('scr.badResult', { msg: e.message }))); }
      if (res) p.resolve({ ...res, ms: Number(data.ms) || 0 });
    } else {
      const line = Number.isInteger(data.line) && data.line > 0 ? data.line : null;
      const logs = Array.isArray(data.logs) ? data.logs.slice(0, 200).map((l) => (typeof l === 'string' ? l.slice(0, 1000) : '')) : [];
      p.reject(new ScriptError(typeof data.error === 'string' ? data.error.slice(0, 500) : t('scr.error'), { line, logs }));
    }
    this.idle();
  }

  restart(reason) {
    try { this.worker.terminate(); } catch { /* ignore */ }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) { clearTimeout(p.timer); p.reject(reason); }
    this.spawn();
    this.idle();
  }

  idle() {
    if (this.pending.size) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.engine.retire(this), IDLE_MS);
    this.engine.workerFree();
  }

  terminate() {
    clearTimeout(this.idleTimer);
    try { this.worker.terminate(); } catch { /* ignore */ }
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new ScriptError(t('scr.restarted'), { restarted: true })); }
    this.pending.clear();
  }
}

/**
 * Runs scripts, each in a worker of its own: a script that changes built-ins (say,
 * `Array.prototype.push`) or hangs can't touch another script's results. Workers that sit idle are
 * stopped, and at most MAX_WORKERS run at once.
 */
class ScriptEngine {
  constructor() {
    this.seq = 0;
    this.workers = new Map(); // key → ScriptWorker, least recently used first
    this.queue = [];          // [key, job] waiting for a free worker
  }

  /**
   * Runs a script over bars. `key` names the script (its id); runs with the same key share a worker.
   * Resolves with { meta, inputs, plots, hlines, fills, markers, consts, logs, ms }. `timeoutMs`: how long
   * it may run (a backtest over a long date range needs more than a chart's few seconds).
   */
  run(code, bars, inputs = {}, ctx = {}, key = null, { timeoutMs = TIMEOUT_MS } = {}) {
    const src = String(code ?? '');
    const k = key == null || key === '' ? codeKey(src) : `script:${key}`;
    return new Promise((resolve, reject) => {
      // The bars are packed now, so a run that has to wait for a worker still uses the bars of this moment.
      this.dispatch(k, { id: ++this.seq, code: src, data: packBars(bars, usesUtcTime(src) || /schema_version/.test(src)), inputs, ctx, timeoutMs, resolve, reject });
    });
  }

  dispatch(key, job) {
    let w = this.workers.get(key);
    if (w) {
      this.workers.delete(key); // most recently used goes last
    } else {
      if (this.workers.size >= MAX_WORKERS && !this.retireIdle()) { this.queue.push([key, job]); return; }
      w = new ScriptWorker(key, this);
    }
    this.workers.set(key, w);
    w.send(job);
  }

  /** Stops the least recently used worker that has nothing to do. */
  retireIdle() {
    for (const w of this.workers.values()) {
      if (!w.pending.size) { this.retire(w); return true; }
    }
    return false;
  }

  retire(w) {
    w.terminate();
    if (this.workers.get(w.key) === w) this.workers.delete(w.key);
  }

  workerFree() {
    if (!this.queue.length) return;
    const waiting = this.queue;
    this.queue = [];
    for (const [key, job] of waiting) this.dispatch(key, job);
  }
}

let engineInstance = null;
export const engine = () => (engineInstance ||= new ScriptEngine());

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

const listeners = new Set();

function readAll() {
  try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; }
}

function writeAll(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

export const scriptStore = {
  list() { return readAll(); },
  get(id) { return readAll().find((s) => s.id === id) || null; },
  /** `community` ({ id, updated, author, issue }) marks a copy installed from the community library. */
  save({ id, name, code, community }) {
    const list = readAll();
    const now = Date.now();
    let s = id && list.find((x) => x.id === id);
    if (s) Object.assign(s, { name, code, updated: now }, community ? { community } : {});
    else { s = { id: id || uid(), name, code, created: now, updated: now, ...(community ? { community } : {}) }; list.push(s); }
    writeAll(list);
    listeners.forEach((fn) => fn(s.id));
    return s.id;
  },
  remove(id) {
    writeAll(readAll().filter((s) => s.id !== id));
    listeners.forEach((fn) => fn(id));
  },
  /** fn(scriptId) is called whenever a script is saved or deleted (also from other windows). */
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};

// Keep other windows (pop-outs) in sync.
window.addEventListener('storage', (e) => {
  if (e.key === KEY) listeners.forEach((fn) => fn(null));
});

// ---------------------------------------------------------------------------
// Starter templates
// ---------------------------------------------------------------------------

// `label` is what the New ▾ menu shows (it groups strategies under their own title); `name`, added
// below, is the full name ("Strategy: …" for strategies). Both are in the UI language; the code isn't.
export const TEMPLATES = [
  {
    label: t('scr.tpl.blank'),
    code: `// Your indicator. Save with Ctrl+S, put it on the chart with Ctrl+Enter.
indicator('My indicator', { overlay: true });

const length = input('Length', 20, { min: 1 });

plot(ta.sma(close, length), { title: 'SMA', color: '#4FA3F7' });
`,
  },
  {
    label: t('scr.tpl.emaCrossSignals'),
    code: `// Two EMAs with a shaded gap and buy/sell markers where they cross.
indicator('EMA Cross Signals', { overlay: true });

const fastLength = input('Fast EMA', 9, { min: 1 });
const slowLength = input('Slow EMA', 21, { min: 1 });

const fast = ta.ema(close, fastLength);
const slow = ta.ema(close, slowLength);

const a = plot(fast, { title: 'Fast', color: '#00BCD4' });
const b = plot(slow, { title: 'Slow', color: '#FF9800' });
fill(a, b, { color: 'rgba(0, 188, 212, 0.08)' });

marker(ta.crossover(fast, slow), { position: 'below', shape: 'up', color: '#34B886', text: 'Buy' });
marker(ta.crossunder(fast, slow), { position: 'above', shape: 'down', color: '#EC5246', text: 'Sell' });
`,
  },
  {
    label: t('scr.tpl.rsiZones'),
    code: `// RSI in its own pane; the line turns red when overbought and green when oversold.
indicator('RSI Zones', { overlay: false, precision: 1 });

const length = input('Length', 14, { min: 2 });
const upper = input('Overbought', 70);
const lower = input('Oversold', 30);

const r = ta.rsi(close, length);
plot(r, {
  title: 'RSI',
  color: r.map((v) => (v > upper ? '#EC5246' : v < lower ? '#34B886' : '#7E57C2')),
});
hline(upper);
hline(lower);
fill(upper, lower, { color: 'rgba(126, 87, 194, 0.08)' });
`,
  },
  {
    label: t('scr.tpl.volumeSpikes'),
    code: `// Marks bars whose volume is far above its recent average.
indicator('Volume Spikes', { overlay: true });

const length = input('Average length', 20, { min: 1 });
const multiple = input('Spike multiple', 2.5, { min: 1, step: 0.1 });

const average = ta.sma(volume, length);
const spike = volume.map((v, i) => v > average[i] * multiple);

marker(spike.map((s, i) => s && close[i] >= open[i]), { position: 'below', shape: 'circle', color: '#34B886' });
marker(spike.map((s, i) => s && close[i] < open[i]), { position: 'above', shape: 'circle', color: '#EC5246' });
`,
  },
  {
    label: t('scr.tpl.macdColors'),
    code: `// MACD with a histogram colored by direction and whether it is growing or fading.
indicator('MACD Colors', { overlay: false });

const { macd, signal, hist } = ta.macd(close, input('Fast', 12), input('Slow', 26), input('Signal', 9));

plot(hist, {
  title: 'Histogram',
  style: 'histogram',
  color: hist.map((h, i) => (h >= 0
    ? (h >= hist[i - 1] ? '#26A69A' : '#B2DFDB')
    : (h <= hist[i - 1] ? '#FF5252' : '#FFCDD2'))),
});
plot(macd, { title: 'MACD', color: '#4FA3F7' });
plot(signal, { title: 'Signal', color: '#FF6D00' });
hline(0);
`,
  },
  {
    label: t('scr.tpl.rangeBreakout'),
    code: `// Highest high and lowest low of the last N bars, with markers on breakouts.
indicator('Range Breakout', { overlay: true });

const length = input('Lookback', 20, { min: 2 });
const showMarkers = input('Show markers', true);

// Range of the previous N bars (excluding the current one).
const top = ta.shift(ta.highest(high, length), 1);
const bottom = ta.shift(ta.lowest(low, length), 1);

const a = plot(top, { title: 'Range high', color: '#34B886', style: 'step' });
const b = plot(bottom, { title: 'Range low', color: '#EC5246', style: 'step' });
fill(a, b, { color: 'rgba(120, 123, 134, 0.06)' });

if (showMarkers) {
  marker(close.map((c, i) => c > top[i] && close[i - 1] <= top[i - 1]), { position: 'below', shape: 'up', color: '#34B886' });
  marker(close.map((c, i) => c < bottom[i] && close[i - 1] >= bottom[i - 1]), { position: 'above', shape: 'down', color: '#EC5246' });
}
`,
  },
  {
    label: 'Smart Money Trend & Squeeze (YAML)',
    code: `# Executes real point-in-time Smart Money derivatives filters (Hyperliquid funding/basis +
# OKX open interest & top-trader skew) directly in the YAML strategy engine with zero lookahead.
# Automatically loads historical derivatives for crypto symbols; on equities (where derivatives
# series are unavailable), falls back to trend/momentum unless requireSmartMoney = 1.
name: Smart Money Trend & Squeeze (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.06
  slippage: 0.02
  fillOn: open
  maxBars: 72

inputs:
  triggerLen: { title: Trigger EMA, default: 20, min: 2 }
  midLen: { title: Mid Trend EMA, default: 50, min: 5 }
  regimeLen: { title: Regime EMA, default: 200, min: 20 }
  rsiLen: { title: RSI length, default: 14, min: 2 }
  requireSmartMoney: { title: "Require Smart Money data (1=strict, 0=fallback)", default: 0, min: 0, max: 1, step: 1 }
  maxLongFundingApr: { title: Max Long funding APR %, default: 25, min: -50, max: 200, step: 5 }
  minShortFundingApr: { title: Min Short crowded funding APR %, default: 15, min: -50, max: 200, step: 5 }
  minLongBias: { title: Min Long Smart Money bias, default: 0, min: -1, max: 1, step: 0.05 }
  maxShortBias: { title: Max Short Smart Money bias, default: 0, min: -1, max: 1, step: 0.05 }
  minTopLongRatio: { title: Min Top-Trader L/S ratio (Long), default: 1.05, min: 0.5, max: 3, step: 0.05 }
  maxTopShortRatio: { title: Max Top-Trader L/S ratio (Short), default: 1.15, min: 0.5, max: 3, step: 0.05 }
  stopLoss: { title: Stop loss %, default: 2.5, min: 0, step: 0.5 }
  takeProfit: { title: Take profit %, default: 4.5, min: 0, step: 0.5 }

indicators:
  ema20:
    fn: ema
    source: close
    length: $triggerLen
  ema50:
    fn: ema
    source: close
    length: $midLen
  ema200:
    fn: ema
    source: close
    length: $regimeLen
  r:
    fn: rsi
    source: close
    length: $rsiLen
  smReady:
    expr: smart_money_available == 1
  smLongOk:
    expr: (smReady and nz(funding_apr, 0) <= maxLongFundingApr and (isnan(top_trader_ratio) or top_trader_ratio >= minTopLongRatio) and (nz(smart_money_bias, 0) >= minLongBias or nz(funding_apr, 0) <= -5 or nz(oi_change_pct, 0) >= 1.5)) or (!smReady and requireSmartMoney == 0)
  smShortOk:
    expr: (smReady and (nz(funding_apr, 0) >= minShortFundingApr or (isfinite(top_trader_ratio) and top_trader_ratio <= maxTopShortRatio) or nz(smart_money_bias, 0) <= maxShortBias)) or (!smReady and requireSmartMoney == 0)

plots:
  - series: ema20
    title: EMA 20
    color: "#00BCD4"
  - series: ema50
    title: EMA 50
    color: "#FF9800"
  - series: ema200
    title: EMA 200
    color: "#AB47BC"
    width: 2

entries:
  - id: Long
    side: long
    when: ema50 > ema200 and crossover(close, ema20) and r >= 45 and r <= 68 and smLongOk
  - id: Short
    side: short
    when: ema50 < ema200 and crossunder(close, ema20) and r >= 32 and r <= 55 and smShortOk

closes:
  - id: Long
    when: crossunder(ema20, ema50) or (smReady and nz(funding_apr, 0) > 60)
  - id: Short
    when: crossover(ema20, ema50) or (smReady and nz(funding_apr, 0) < -15)

exits:
  - stopLoss: $stopLoss
    takeProfit: $takeProfit
`,
  },
  {
    label: 'EMA Cross (YAML)',
    code: `# Declarative YAML Backtest Strategy — goes long on fast EMA cross above slow EMA and short on cross below.
name: EMA Cross (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  fastLength:
    title: Fast EMA
    default: 12
    min: 1
  slowLength:
    title: Slow EMA
    default: 26
    min: 2
  stopLoss:
    title: Stop loss %
    default: 3
    min: 0
    step: 0.5
  takeProfit:
    title: Take profit %
    default: 6
    min: 0
    step: 0.5

indicators:
  fast:
    fn: ema
    source: close
    length: $fastLength
  slow:
    fn: ema
    source: close
    length: $slowLength

plots:
  - series: fast
    title: Fast EMA
    color: "#00BCD4"
  - series: slow
    title: Slow EMA
    color: "#FF9800"

entries:
  - id: Long
    side: long
    when: crossover(fast, slow)
  - id: Short
    side: short
    when: crossunder(fast, slow)

exits:
  - stopLoss: $stopLoss
    takeProfit: $takeProfit
`,
  },
  {
    label: 'RSI Mean Reversion (JSON)',
    code: `{
  "name": "RSI Mean Reversion (JSON)",
  "overlay": false,
  "strategy": {
    "capital": 10000,
    "size": { "percent": 100 },
    "commission": 0.1,
    "fillOn": "open"
  },
  "inputs": {
    "length": { "title": "RSI length", "default": 14, "min": 2 },
    "oversold": { "title": "Buy when RSI crosses above", "default": 30 },
    "exitLevel": { "title": "Sell when RSI reaches", "default": 60 },
    "stopLoss": { "title": "Stop loss %", "default": 8, "min": 0, "step": 0.5 }
  },
  "indicators": {
    "r": { "fn": "rsi", "source": "close", "length": "$length" }
  },
  "plots": [
    { "series": "r", "title": "RSI", "color": "#7E57C2" }
  ],
  "hlines": [
    { "price": "$oversold", "color": "#34B886" },
    { "price": "$exitLevel", "color": "#EC5246" }
  ],
  "entries": [
    { "id": "Buy", "side": "long", "when": "crossover(r, oversold)" }
  ],
  "closes": [
    { "id": "Buy", "when": "r >= exitLevel" }
  ],
  "exits": [
    { "stopLoss": "$stopLoss" }
  ]
}
`,
  },
  {
    label: 'Breakout + Trailing Stop (YAML)',
    code: `# Buys a breakout above the highest high of the last N bars and rides it with a trailing stop.
name: Breakout + Trailing Stop (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  length: { title: Breakout lookback, default: 20, min: 2 }
  trail: { title: Trailing stop %, default: 4, min: 0.5, step: 0.5 }

indicators:
  upper:
    fn: highest
    source: high
    length: $length
    shift: 1
  lower:
    fn: lowest
    source: low
    length: $length
    shift: 1

plots:
  - series: upper
    title: Upper
    color: "#34B886"
    style: step
  - series: lower
    title: Lower
    color: "#EC5246"
    style: step

entries:
  - id: Breakout
    side: long
    when: close > upper and not (close[1] > upper[1])

closes:
  - id: Breakout
    when: close < lower

exits:
  - trailing: $trail
`,
  },
  {
    label: 'Supertrend + Time Stop (YAML)',
    code: `# Enters when Supertrend turns up and exits when it turns down or after maxBars.
name: Supertrend + Time Stop (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open
  maxBars: $maxBars

inputs:
  factor: { title: Factor, default: 3, min: 0.5, step: 0.5 }
  atrLength: { title: ATR length, default: 10, min: 1 }
  maxBars: { title: Max bars in trade, default: 30, min: 1 }

indicators:
  st:
    fn: supertrend
    factor: $factor
    length: $atrLength

plots:
  - series: st.value
    title: Supertrend
    color: "#34B886"

entries:
  - id: Trend
    side: long
    when: st.direction == 1 and st.direction[1] == -1

closes:
  - id: Trend
    when: st.direction == -1 and st.direction[1] == 1
`,
  },
  {
    label: 'Golden Cross (YAML)',
    code: `# Long-term trend system: long when the 50 SMA crosses above the 200 SMA, exit when it drops below.
name: Golden Cross (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  fastLength: { title: Fast SMA, default: 50, min: 1 }
  slowLength: { title: Slow SMA, default: 200, min: 2 }

indicators:
  fast:
    fn: sma
    source: close
    length: $fastLength
  slow:
    fn: sma
    source: close
    length: $slowLength

plots:
  - series: fast
    title: Fast SMA
    color: "#FFB300"
  - series: slow
    title: Slow SMA
    color: "#7E57C2"
    width: 2

entries:
  - id: Long
    side: long
    when: fast > slow and not (fast[1] > slow[1])

closes:
  - id: Long
    when: fast < slow
`,
  },
  {
    label: 'MACD + Trend Filter (YAML)',
    code: `# Multi-output MACD with 200 EMA trend filter in YAML format.
name: MACD + Trend Filter (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  trendLen: { title: Trend EMA, default: 200, min: 2 }
  fastLen: { title: MACD fast, default: 12, min: 1 }
  slowLen: { title: MACD slow, default: 26, min: 2 }
  signalLen: { title: MACD signal, default: 9, min: 1 }
  stopLoss: { title: Stop loss %, default: 3, min: 0, step: 0.5 }
  takeProfit: { title: Take profit %, default: 6, min: 0, step: 0.5 }

indicators:
  trend:
    fn: ema
    source: close
    length: $trendLen
  m:
    fn: macd
    source: close
    fast: $fastLen
    slow: $slowLen
    signal: $signalLen

plots:
  - series: trend
    title: Trend EMA
    color: "#FF9800"
    width: 2

entries:
  - id: Long
    side: long
    when: crossover(m.macd, m.signal) and close > trend
  - id: Short
    side: short
    when: crossunder(m.macd, m.signal) and close < trend

closes:
  - id: Long
    when: crossunder(m.macd, m.signal)
  - id: Short
    when: crossover(m.macd, m.signal)

exits:
  - stopLoss: $stopLoss
    takeProfit: $takeProfit
`,
  },
  {
    label: 'Bollinger Mean Reversion (YAML)',
    code: `# Buys when price crosses back above the lower Bollinger Band and exits at the middle band.
name: Bollinger Mean Reversion (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  length: { title: Length, default: 20, min: 2 }
  mult: { title: StdDev, default: 2, min: 0.5, step: 0.1 }
  stopLoss: { title: Stop loss %, default: 5, min: 0, step: 0.5 }

indicators:
  b:
    fn: bb
    source: close
    length: $length
    mult: $mult

plots:
  - id: upperPlot
    series: b.upper
    title: Upper
    color: "#4FA3F7"
  - series: b.basis
    title: Basis
    color: "#FF6D00"
  - id: lowerPlot
    series: b.lower
    title: Lower
    color: "#4FA3F7"

fills:
  - from: upperPlot
    to: lowerPlot
    color: "rgba(79, 163, 247, 0.06)"

entries:
  - id: Long
    side: long
    when: crossover(close, b.lower)

closes:
  - id: Long
    when: close >= b.basis

exits:
  - stopLoss: $stopLoss
`,
  },
  {
    label: 'Turtle Breakout (YAML)',
    code: `# Turtle breakout rules: buy a 20-bar high, exit on a 10-bar low or a 2x ATR protective stop.
name: Turtle Breakout (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  entryLength: { title: Entry lookback, default: 20, min: 2 }
  exitLength: { title: Exit lookback, default: 10, min: 2 }
  atrMult: { title: Stop (x ATR), default: 2, min: 0.5, step: 0.5 }

indicators:
  upper:
    fn: highest
    source: high
    length: $entryLength
    shift: 1
  lower:
    fn: lowest
    source: low
    length: $exitLength
    shift: 1
  a:
    fn: atr
    length: 20
  atrStop: "upper - atrMult * a"

plots:
  - series: upper
    title: Entry channel
    color: "#34B886"
    style: step
  - series: lower
    title: Exit channel
    color: "#EC5246"
    style: step

entries:
  - id: Long
    side: long
    when: close > upper and not (close[1] > upper[1])

closes:
  - id: Long
    when: close < lower

exits:
  - stopPrice: atrStop
`,
  },
  {
    label: 'RSI(2) Pullback (YAML)',
    code: `# Short-term pullback system: above the 200 SMA, buy deeply oversold RSI(2) and exit above the 5 SMA.
name: RSI(2) Pullback (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.05
  fillOn: open

inputs:
  rsiLength: { title: RSI length, default: 2, min: 2 }
  buyBelow: { title: Buy when RSI below, default: 10, min: 1, max: 50 }
  trendLength: { title: Trend SMA, default: 200, min: 2 }
  exitLength: { title: Exit SMA, default: 5, min: 2 }

indicators:
  r:
    fn: rsi
    source: close
    length: $rsiLength
  trend:
    fn: sma
    source: close
    length: $trendLength
  exitMa:
    fn: sma
    source: close
    length: $exitLength

plots:
  - series: trend
    title: Trend SMA
    color: "#7E57C2"
    width: 2
  - series: exitMa
    title: Exit SMA
    color: "#00BCD4"

entries:
  - id: Long
    side: long
    when: close > trend and r < buyBelow and not (close[1] > trend[1] and r[1] < buyBelow)

closes:
  - id: Long
    when: close > exitMa
`,
  },
  {
    label: 'Supertrend + ADX (YAML)',
    code: `# Follows Supertrend flips long and short, filtered by ADX trend strength.
name: Supertrend + ADX (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  factor: { title: Factor, default: 3, min: 0.5, step: 0.5 }
  atrLength: { title: ATR length, default: 10, min: 1 }
  adxLength: { title: ADX length, default: 14, min: 2 }
  minAdx: { title: Trade when ADX above, default: 20, min: 0 }

indicators:
  st:
    fn: supertrend
    factor: $factor
    length: $atrLength
  d:
    fn: dmi
    diLen: $adxLength
    adxLen: $adxLength

plots:
  - series: st.value
    title: Supertrend
    color: "#34B886"

entries:
  - id: Long
    side: long
    when: st.direction == 1 and st.direction[1] == -1 and d.adx > minAdx
  - id: Short
    side: short
    when: st.direction == -1 and st.direction[1] == 1 and d.adx > minAdx

closes:
  - id: Long
    when: st.direction == -1 and st.direction[1] == 1
  - id: Short
    when: st.direction == 1 and st.direction[1] == -1
`,
  },
  {
    label: 'Parabolic SAR Flip (YAML)',
    code: `# Always-in trend follower: long when Parabolic SAR flips below price, short when it flips above.
name: Parabolic SAR Flip (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  start: { title: Start, default: 0.02, min: 0.001, step: 0.01 }
  increment: { title: Increment, default: 0.02, min: 0.001, step: 0.01 }
  maximum: { title: Maximum, default: 0.2, min: 0.01, step: 0.05 }

indicators:
  p:
    fn: psar
    start: $start
    increment: $increment
    maximum: $maximum

plots:
  - series: p.sar
    title: SAR
    style: dots
    color: "#34B886"

entries:
  - id: Long
    side: long
    when: p.dir == 1 and p.dir[1] == -1
  - id: Short
    side: short
    when: p.dir == -1 and p.dir[1] == 1
`,
  },
  {
    label: 'Stochastic Pullback (YAML)',
    code: `# Buys Stochastic oversold %K/%D cross above the 200 EMA and exits on overbought or stop loss.
name: Stochastic Pullback (YAML)
overlay: false

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  kLength: { title: "%K length", default: 14, min: 1 }
  smooth: { title: "%K smoothing", default: 3, min: 1 }
  dLength: { title: "%D length", default: 3, min: 1 }
  trendLength: { title: Trend EMA, default: 200, min: 2 }
  oversold: { title: Oversold, default: 20 }
  overbought: { title: Overbought, default: 80 }
  stopLoss: { title: Stop loss %, default: 4, min: 0, step: 0.5 }

indicators:
  s:
    fn: stoch
    k: $kLength
    smooth: $smooth
    d: $dLength
  trend:
    fn: ema
    source: close
    length: $trendLength
  lowK:
    fn: lowest
    source: s.k
    length: 5

plots:
  - series: s.k
    title: "%K"
    color: "#4FA3F7"
  - series: s.d
    title: "%D"
    color: "#FF9800"

hlines:
  - price: $overbought
    color: "#EC5246"
  - price: $oversold
    color: "#34B886"

fills:
  - from: $overbought
    to: $oversold
    color: "rgba(79, 163, 247, 0.06)"

entries:
  - id: Long
    side: long
    when: crossover(s.k, s.d) and lowK < oversold and close > trend

closes:
  - id: Long
    when: s.k > overbought

exits:
  - stopLoss: $stopLoss
`,
  },
  {
    label: 'Squeeze Breakout (YAML)',
    code: `# Bollinger volatility squeeze breakout with trailing stop.
name: Squeeze Breakout (YAML)
overlay: true

strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
  fillOn: open

inputs:
  length: { title: Length, default: 20, min: 2 }
  mult: { title: StdDev, default: 2, min: 0.5, step: 0.1 }
  lookback: { title: "Squeeze: narrowest in (bars)", default: 60, min: 5 }
  win: { title: "Breakout within (bars)", default: 10, min: 1 }
  trail: { title: Trailing stop %, default: 3, min: 0.5, step: 0.5 }

indicators:
  b:
    fn: bb
    source: close
    length: $length
    mult: $mult
  width: "(b.upper - b.lower) / b.basis"
  narrowest:
    fn: lowest
    source: width
    length: $lookback
  sqFlag: "iff(width <= narrowest * 1.05, 1, 0)"
  recentSqueeze:
    fn: highest
    source: sqFlag
    length: $win

plots:
  - id: upperPlot
    series: b.upper
    title: Upper
    color: "#4FA3F7"
  - series: b.basis
    title: Basis
    color: "#8E8A82"
  - id: lowerPlot
    series: b.lower
    title: Lower
    color: "#4FA3F7"

fills:
  - from: upperPlot
    to: lowerPlot
    color: "rgba(79, 163, 247, 0.06)"

markers:
  - when: sqFlag == 1 and sqFlag[1] == 0
    position: below
    shape: circle
    color: "#FFB300"

entries:
  - id: Long
    side: long
    when: close > b.upper and recentSqueeze == 1 and not (close[1] > b.upper[1] and recentSqueeze[1] == 1)
  - id: Short
    side: short
    when: close < b.lower and recentSqueeze == 1 and not (close[1] < b.lower[1] and recentSqueeze[1] == 1)

exits:
  - trailing: $trail
`,
  },
  {
    label: 'ApexSwing Trend Swing (YAML)',
    code: `# ApexSwing Lab 6-section declarative YAML strategy
strategy_id: apex_trend_swing_v1
name: ApexSwing Trend Swing (YAML)
thesis: Enter long on trend alignment + MACD rising inflection with partial scale-out and breakeven stop.
direction: long
universe: [AAPL, NVDA, MSFT]
timeframe: 1d

entry:
  require_all:
    - ema_fast_above_slow: true
    - macd_histogram_turns_positive: true
    - close_above_sma: 20

exit:
  any_of:
    - macd_histogram_turns_negative: true
    - close_below_ema: 21
  time_stop_days: 20

risk:
  initial_capital: 100000
  position_sizing: percent_equity_risk
  risk_per_trade: 1.0
  max_position_pct_equity: 25
  max_open_positions: 1
  daily_loss_limit_pct: 3.0
  stop_loss_pct: 3.0
  take_profit_pct: 9.0
  scale_out_pct: 50
  scale_out_at_r: 1.5
  move_stop_to_breakeven_at_r: 1.0
  intrabar_fill_order: stop_first

costs:
  commission_per_share: 0.005
  slippage_bps: 5
  borrow_fee_annual_pct: 0

validation:
  walk_forward:
    train_window: 160
    test_window: 60
    step: 60
    mode: rolling
    purge_bars: 5
    embargo_bars: 2
  holdout:
    last_pct: 20
`,
  },
  {
    label: 'ApexSwing Crypto Momentum (JSON)',
    code: `{
  "strategy_id": "apex_crypto_momentum_v1",
  "name": "ApexSwing Crypto Momentum (JSON)",
  "thesis": "Donchian & Stoch RSI crypto swing strategy with 10 bps fees and 365-day annualization.",
  "direction": "long",
  "universe": ["BTC-USD", "ETH-USD"],
  "timeframe": "4h",
  "entry": {
    "any_of": [
      {
        "require_all": [
          { "ema_fast_above_slow": true },
          { "stoch_k_crosses_above": 25 }
        ]
      },
      {
        "require_all": [
          { "price_breaks_donchian_high": 20 },
          { "adx_above": 15 }
        ]
      }
    ]
  },
  "exit": {
    "any_of": [
      { "stoch_k_crosses_below": 80 },
      { "price_breaks_donchian_low": 10 }
    ],
    "require_min_profit_pct": 0.5
  },
  "risk": {
    "initial_capital": 50000,
    "position_sizing": "fixed_dollar_risk",
    "risk_per_trade": 500,
    "max_position_pct_equity": 50,
    "max_open_positions": 1,
    "stop_loss_pct": 4.0,
    "trailing_stop_pct": 6.0,
    "scale_out_pct": 50,
    "scale_out_at_r": 2.0,
    "move_stop_to_breakeven_at_r": 1.0,
    "intrabar_fill_order": "stop_first"
  },
  "costs": {
    "commission_bps": 10,
    "slippage_bps": 5
  },
  "validation": {
    "walk_forward": {
      "train_window": 180,
      "test_window": 60,
      "step": 60,
      "mode": "anchored",
      "purge_bars": 4,
      "embargo_bars": 2
    },
    "holdout": {
      "last_pct": 20
    }
  }
}
`,
  },
  {
    label: 'Schema V2: EMA + RSI + VWAP (JSON)',
    code: `{
  "schema_version": "2.0",
  "name": "EMA + RSI + VWAP (Schema V2)",
  "description": "pandas-ta + VectorBT parity strategy with deterministic aliases, boolean rule tree, and Colab OOS metadata.",
  "overlay": true,
  "indicators": [
    { "kind": "ema", "source": "close", "length": 9 },
    { "kind": "ema", "source": "close", "length": 21 },
    { "kind": "rsi", "source": "close", "length": 14 },
    { "kind": "vwap", "anchor": "D" }
  ],
  "execution": {
    "freq": "15m",
    "session": "rth",
    "fill_timing": "next_open",
    "capital": 10000,
    "size": { "percent": 100 },
    "fees_pct": 0.05,
    "slippage_pct": 0.02
  },
  "risk": {
    "sl_stop": 0.02,
    "tp_stop": 0.05,
    "ts_stop": 0.03
  },
  "rules": {
    "long_entry": {
      "and": [
        { "op": "cross_above", "left": "EMA_9", "right": "EMA_21" },
        { "op": ">", "left": "close", "right": "VWAP_D" },
        { "op": "between", "left": "RSI_14", "min": 45, "max": 70 }
      ]
    },
    "long_exit": {
      "or": [
        { "op": "cross_below", "left": "EMA_9", "right": "EMA_21" },
        { "op": ">", "left": "RSI_14", "right": 78 }
      ]
    }
  },
  "plots": [
    { "series": "EMA_9", "title": "EMA 9", "color": "#00BCD4" },
    { "series": "EMA_21", "title": "EMA 21", "color": "#FF9800" },
    { "series": "VWAP_D", "title": "VWAP", "color": "#AB47BC" }
  ],
  "backtest_meta": {
    "engine": "vectorbt",
    "oos": true,
    "sharpe": 1.65,
    "max_drawdown_pct": 8.4,
    "win_rate_pct": 56.2,
    "trade_count": 48,
    "date_range": { "start": "2024-01-01", "end": "2025-12-31" }
  }
}
`,
  },
].map((tpl) => ({ ...tpl, name: isStrategyCode(tpl.code) ? t('scr.tpl.strategy', { name: tpl.label }) : tpl.label }));
