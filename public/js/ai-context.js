// Pre-computed, token-frugal chart facts for the AI assistant (free API tiers have tight limits).
// Pure functions: no DOM, no network.

const fin = Number.isFinite;

function rnd(v) {
  if (!fin(v)) return null;
  const a = Math.abs(v);
  return Number(v.toFixed(a >= 1000 ? 2 : a >= 1 ? 3 : 5));
}

export function sma(a, n) {
  if (a.length < n) return null;
  let s = 0;
  for (let i = a.length - n; i < a.length; i++) s += a[i];
  return s / n;
}

function emaSeries(a, n) {
  if (a.length < n) return [];
  const k = 2 / (n + 1);
  let e = a.slice(0, n).reduce((x, y) => x + y, 0) / n;
  const out = [e];
  for (let i = n; i < a.length; i++) {
    e = a[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

export function ema(a, n) {
  const s = emaSeries(a, n);
  return s.length ? s[s.length - 1] : null;
}

export function rsi(a, n = 14) {
  if (a.length <= n) return null;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= n; i++) {
    const d = a[i] - a[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  g /= n;
  l /= n;
  for (let i = n + 1; i < a.length; i++) {
    const d = a[i] - a[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n;
    l = (l * (n - 1) + Math.max(-d, 0)) / n;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

export function atr(bars, n = 14) {
  if (bars.length <= n) return null;
  const tr = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    tr.push(Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)));
  }
  let v = tr.slice(0, n).reduce((x, y) => x + y, 0) / n;
  for (let i = n; i < tr.length; i++) v = (v * (n - 1) + tr[i]) / n;
  return v;
}

function macdHist(a) {
  const e12 = emaSeries(a, 12);
  const e26 = emaSeries(a, 26);
  if (!e26.length) return null;
  const off = e12.length - e26.length;
  const line = e26.map((v, i) => e12[i + off] - v);
  const sig = emaSeries(line, 9);
  return sig.length ? line[line.length - 1] - sig[sig.length - 1] : null;
}

function cleanBars(bars) {
  return (Array.isArray(bars) ? bars : []).filter((b) => b && fin(b.close) && fin(b.high) && fin(b.low) && fin(b.open));
}

// Swing pivots (k bars each side) -> support/resistance clusters with touch counts and structure.
function swings(bars, k = 3, lookback = 150) {
  const s = bars.slice(-lookback);
  const highs = [];
  const lows = [];
  for (let i = k; i < s.length - k; i++) {
    let isH = true;
    let isL = true;
    for (let j = 1; j <= k; j++) {
      if (s[i].high < s[i - j].high || s[i].high < s[i + j].high) isH = false;
      if (s[i].low > s[i - j].low || s[i].low > s[i + j].low) isL = false;
    }
    if (isH) highs.push(s[i].high);
    if (isL) lows.push(s[i].low);
  }
  return { highs, lows };
}

function cluster(prices, tol) {
  const out = [];
  for (const p of [...prices].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && Math.abs(p - last.price) <= tol) {
      last.price = (last.price * last.touches + p) / (last.touches + 1);
      last.touches += 1;
    } else out.push({ price: p, touches: 1 });
  }
  return out;
}

function structure(highs, lows) {
  if (highs.length < 2 || lows.length < 2) return null;
  const hh = highs[highs.length - 1] > highs[highs.length - 2];
  const hl = lows[lows.length - 1] > lows[lows.length - 2];
  if (hh && hl) return 'uptrend (HH/HL)';
  if (!hh && !hl) return 'downtrend (LH/LL)';
  return 'range/mixed';
}

function levels(bars, price, a) {
  const { highs, lows } = swings(bars);
  const tol = fin(a) ? a * 0.5 : price * 0.003;
  const all = cluster([...highs, ...lows], tol);
  const sup = all.filter((l) => l.price < price).sort((x, y) => y.price - x.price).slice(0, 2);
  const res = all.filter((l) => l.price >= price).sort((x, y) => x.price - y.price).slice(0, 2);
  const fmt = (l) => ({ p: rnd(l.price), n: l.touches });
  return { support: sup.map(fmt), resistance: res.map(fmt), structure: structure(highs, lows) };
}

// Merge every `f` bars (aligned to the newest bar) into one, to approximate a higher timeframe.
export function resample(bars, f) {
  const out = [];
  for (let end = bars.length; end > 0; end -= f) {
    const part = bars.slice(Math.max(0, end - f), end);
    out.unshift({
      open: part[0].open,
      high: Math.max(...part.map((b) => b.high)),
      low: Math.min(...part.map((b) => b.low)),
      close: part[part.length - 1].close,
      volume: part.reduce((s, b) => s + (fin(b.volume) ? b.volume : 0), 0),
    });
  }
  return out;
}

function htfSummary(bars, f = 4) {
  if (bars.length < f * 40) return null;
  const h = resample(bars, f);
  const c = h.map((b) => b.close);
  const e20 = ema(c, 20);
  const sw = swings(h, 2, 80);
  const last = c[c.length - 1];
  return {
    factor: f,
    trend: fin(e20) ? (last > e20 ? 'above EMA20' : 'below EMA20') : null,
    structure: structure(sw.highs, sw.lows),
    rsi: rnd(rsi(c)),
    swingHigh: sw.highs.length ? rnd(sw.highs[sw.highs.length - 1]) : null,
    swingLow: sw.lows.length ? rnd(sw.lows[sw.lows.length - 1]) : null,
  };
}

/** Computed facts from the chart's bars: a few numbers instead of hundreds of candles. */
export function computeChartFacts(rawBars) {
  const bars = cleanBars(rawBars);
  if (bars.length < 20) return null;
  const c = bars.map((b) => b.close);
  const price = c[c.length - 1];
  const a = atr(bars);
  const vols = bars.map((b) => b.volume).filter(fin);
  const lastVol = fin(bars[bars.length - 1].volume) ? bars[bars.length - 1].volume : null;
  const avgVol = vols.length > 21 ? sma(vols.slice(0, -1), 20) : null;
  return {
    ind: {
      rsi14: rnd(rsi(c)),
      ema20: rnd(ema(c, 20)),
      ema50: rnd(ema(c, 50)),
      sma200: rnd(sma(c, 200)),
      macdHist: rnd(macdHist(c)),
      atr14: rnd(a),
    },
    volRatio: lastVol !== null && avgVol ? Number((lastVol / avgVol).toFixed(2)) : null,
    levels: levels(bars, price, a),
    htf: htfSummary(bars),
  };
}

/** Compact strategy summary from a backtest report (summary stats + last few trades). */
export function summarizeStrategy(name, report, maxTrades = 5) {
  const s = report?.summary;
  if (!s) return null;
  const trades = (report.trades || []).slice(-maxTrades).map((t) => ({
    side: t.side,
    entry: rnd(t.entryPrice),
    exit: rnd(t.exitPrice),
    pnlPct: rnd(t.pnlPct),
  }));
  const open = (report.openTrades || []).slice(0, 3).map((t) => ({ side: t.side, entry: rnd(t.entryPrice), pnlPct: rnd(t.pnlPct) }));
  return {
    name: String(name || 'Strategy').slice(0, 48),
    netProfitPct: rnd(s.netProfitPct),
    trades: s.trades,
    winRate: rnd(s.winRate),
    profitFactor: fin(s.profitFactor) ? rnd(s.profitFactor) : null,
    maxDrawdownPct: rnd(s.maxDrawdownPct),
    sharpe: rnd(s.sharpe),
    buyHoldPct: rnd(s.buyHoldPct),
    openPnl: rnd(s.openPnl),
    lastTrades: trades,
    openTrades: open,
  };
}
