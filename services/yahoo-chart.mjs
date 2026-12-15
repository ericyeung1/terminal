import { cleanSpikes, fixFxDailyCloses, fixFxIntradayBars, isStaleHistory } from '../lib/clean-bars.mjs';
import {
  assertChartBarSeconds,
  classifyBarStatus,
  inferCalendar,
  inferSessionScope,
  stitchBarSeries,
} from '../lib/market-data-parity.mjs';
import { parseTf, yahooPlan, aggregateSessions, sessionStart } from '../public/js/timeframes.js';
import { offsetAt } from '../lib/tz.mjs';
import { yahooGet } from '../providers/yahoo.mjs';
import { noteYahoo } from './history.mjs';

export const DAY = 86400;

/**
 * Session opens from a chart answer's meta, in chart time (exchange time at today's offset, like
 * the bars): `starts`, each day's open from Yahoo's trading periods (pre-market's when the bars
 * include it), and `open`, today's as seconds after midnight. US option contracts trade from
 * 9:30 New York, though Yahoo gives them whole days.
 */
function sessionOpens(m, off, prepost) {
  const option = m.instrumentType === 'OPTION';
  const at = (p) => {
    if (!p || !Number.isFinite(p.start) || (Number.isFinite(p.end) && p.end <= p.start)) return null;
    if (!option) return p.start + off;
    const g = Number.isFinite(p.gmtoffset) ? p.gmtoffset : off;
    return Math.floor((p.start + g) / DAY) * DAY + 9.5 * 3600 - g + off;
  };
  const tp = m.tradingPeriods;
  const lists = Array.isArray(tp) ? [tp] : tp ? [prepost && !option ? tp.pre : null, tp.regular] : [];
  const byDay = new Map(); // chart day ??its earliest open
  for (const list of lists) {
    for (const p of Array.isArray(list) ? list.flat() : []) {
      const s = at(p);
      if (s == null) continue;
      const d = Math.floor(s / DAY);
      if (!(byDay.get(d) <= s)) byDay.set(d, s);
    }
  }
  const cur = m.currentTradingPeriod;
  const today = (prepost && !option ? at(cur?.pre) : null) ?? at(cur?.regular);
  return {
    starts: [...byDay.values()].sort((a, b) => a - b),
    open: today == null ? null : ((today % DAY) + DAY) % DAY,
  };
}

// Grouped chart buckets can start before their first trade. Resolve that start with the
// exchange's historical offset; an unchanged timestamp keeps its exact provider instant.
export function chartBucketUtc(tz, off) {
  return (time, source) => {
    if (time === source.time) return source.utcTime;
    const estimate = source.utcTime + time - source.time;
    const utc = time - offsetAt(tz, estimate, off);
    return time - offsetAt(tz, utc, off);
  };
}

export function normalizeChart(json, tfCfg, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const res = json?.chart?.result?.[0];
  if (!res) throw Object.assign(new Error(json?.chart?.error?.description || 'No data'), { status: 404 });

  const m = res.meta || {};
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const off = m.gmtoffset || 0; // show times in the exchange's local time
  // ...each bar at its own day's offset, so a summer bar is still at 9:30 in winter (lib/tz.mjs).
  const tz = m.exchangeTimezoneName || null;

  let bars = [];
  const lastIdx = ts.length - 1;
  const rmPrice = Number.isFinite(m.regularMarketPrice) ? m.regularMarketPrice : null;
  const rmTime = Number.isFinite(m.regularMarketTime) ? m.regularMarketTime : null;
  const barSpan = tfCfg.interval === '1mo' ? 32 * DAY
    : tfCfg.interval === '1wk' ? 8 * DAY
    : tfCfg.daily ? 2 * DAY
    : Math.max(tfCfg.spacing || 60, 60);
  for (let i = 0; i < ts.length; i++) {
    let o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    const utcSec = assertChartBarSeconds(ts[i]);
    // Yahoo frequently returns close: null on today's 1d/1wk candle while meta.regularMarketPrice
    // holds the live/closing price. Recover the bar instead of dropping the latest candle.
    if (
      i === lastIdx &&
      c == null &&
      rmPrice != null &&
      (rmTime == null || (rmTime >= utcSec && rmTime < utcSec + barSpan))
    ) {
      c = rmPrice;
      if (tfCfg.interval === '1d') {
        if (o == null) o = bars.length ? bars[bars.length - 1].close : c;
        if (h == null && Number.isFinite(m.regularMarketDayHigh)) h = m.regularMarketDayHigh;
        if (l == null && Number.isFinite(m.regularMarketDayLow)) l = m.regularMarketDayLow;
      }
      if (o != null && h != null && l != null) {
        h = Math.max(h, o, c);
        l = Math.min(l, o, c);
      }
    }
    if (o == null || h == null || l == null || c == null) continue;
    let t = utcSec + offsetAt(tz, utcSec, off);
    if (tfCfg.daily) t = Math.floor(t / DAY) * DAY;
    bars.push({ time: t, utcTime: utcSec, open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
  }
  bars.sort((a, b) => a.time - b.time);

  // If Yahoo omitted today's 1d bar completely while meta carries today's regular-session range, append it.
  if (
    tfCfg.daily &&
    tfCfg.interval === '1d' &&
    bars.length > 0 &&
    rmPrice != null &&
    rmTime != null &&
    Number.isFinite(m.regularMarketDayHigh) &&
    Number.isFinite(m.regularMarketDayLow)
  ) {
    const rmDay = Math.floor((rmTime + offsetAt(tz, rmTime, off)) / DAY) * DAY;
    const prev = bars[bars.length - 1];
    if (rmDay > prev.time) {
      const o = prev.close;
      const c = rmPrice;
      bars.push({
        time: rmDay,
        utcTime: rmTime,
        open: o,
        high: Math.max(m.regularMarketDayHigh, o, c),
        low: Math.min(m.regularMarketDayLow, o, c),
        close: c,
        volume: Number.isFinite(m.regularMarketVolume) ? m.regularMarketVolume : 0,
      });
    }
  }

  // Merge points that are closer together than one bar (Yahoo appends a live/closing point).
  const merged = [];
  for (const b of bars) {
    const prev = merged[merged.length - 1];
    if (prev && b.time - prev.time < tfCfg.spacing) {
      prev.high = Math.max(prev.high, b.high);
      prev.low = Math.min(prev.low, b.low);
      prev.close = b.close;
      prev.volume = Math.max(prev.volume, b.volume);
    } else {
      merged.push({ ...b });
    }
  }
  bars = merged;

  // Yahoo adds a zero-volume "official close" point at the end of a session (e.g. 16:00 for US stocks).
  // Fold it into the session's last real bar instead of showing a flat extra candle.
  if (!tfCfg.daily) {
    bars = bars.filter((b, i) => {
      const prev = bars[i - 1], next = bars[i + 1];
      const isClosePrint = b.volume === 0 && b.open === b.close && b.high === b.low && prev && prev.volume > 0
        && (!next || Math.floor(next.time / DAY) !== Math.floor(b.time / DAY));
      if (!isClosePrint) return true;
      prev.close = b.close;
      prev.high = Math.max(prev.high, b.close);
      prev.low = Math.min(prev.low, b.close);
      return false;
    });
  }

  // Bad prints (mostly pre-market / after-hours) would squash the chart; clip them.
  if (!tfCfg.daily) bars = cleanSpikes(bars);
  // Daily forex bars come with each finished day's close equal to its open: rebuild the closes.
  if (tfCfg.interval === '1d' && m.instrumentType === 'CURRENCY') fixFxDailyCloses(bars);
  // Intraday forex bars are often one price each (dashes, not candles): start each at the previous close.
  if (!tfCfg.daily && m.instrumentType === 'CURRENCY') {
    const step = (parseInt(tfCfg.interval, 10) || 0) * ({ m: 60, h: 3600 }[tfCfg.interval.slice(-1)] || 0);
    fixFxIntradayBars(bars, step ? step * 3 : Infinity);
  }

  // Grouped timeframes restart at each session's open (from Yahoo's trading periods; a day they
  // don't cover starts at its first bar). The chart starts live bars of a new session there too.
  const sess = tfCfg.daily ? null : sessionOpens(m, off, tfCfg.prepost);
  const base = bars; // before grouping: what downloaded history keeps (recordYahoo)
  if (tfCfg.aggregate) {
    const anchor = sess.starts.length ? (t) => sessionStart(t, null, sess.starts) : null;
    bars = aggregateSessions(bars, tfCfg.aggregate, { anchor, utcAt: chartBucketUtc(tz, off) });
  }

  const exchange = m.fullExchangeName || m.exchangeName || '';
  const type = m.instrumentType || '';
  const isCryptoOrFx = type === 'CRYPTOCURRENCY' || type === 'CURRENCY';
  const adjustments = isCryptoOrFx ? 'none' : 'split';
  const spacingSec = tfCfg.aggregate || tfCfg.spacing || (tfCfg.daily ? DAY : 60);
  const lastBar = bars[bars.length - 1];
  const lastBarStatus = lastBar ? classifyBarStatus(lastBar.utcTime ?? lastBar.time, spacingSec, nowSec) : null;

  const out = {
    meta: {
      symbol: m.symbol,
      name: m.longName || m.shortName || m.symbol,
      currency: m.currency || '',
      exchange,
      type,
      precision: Number.isInteger(m.priceHint) ? m.priceHint : 2,
      price: m.regularMarketPrice,
      tzOffset: off,
      sessionOpen: sess?.open ?? null, // seconds after midnight, chart time
      provider: 'yahoo',
      calendar: inferCalendar({ exchange, exchangeTimezone: tz, instrumentType: type }),
      exchangeTimezone: tz || 'UTC',
      sessionScope: inferSessionScope({ instrumentType: type, daily: !!tfCfg.daily, prepost: !!tfCfg.prepost }),
      adjustments,
      lastBarStatus,
      retrievedAt: new Date(nowSec * 1000).toISOString().replace(/\.000Z$/, 'Z'),
    },
    bars,
  };
  // For downloaded history, not sent to the page (not enumerable, so JSON leaves them out).
  Object.defineProperty(out, 'history', { value: { base, tz, off, type, currency: m.currency || '' } });
  return out;
}

export async function yahooChart(symbol, tf, live, prepost = false) {
  const t = parseTf(tf);
  const cfg = t && yahooPlan(t);
  if (!cfg) throw Object.assign(new Error(`Unsupported timeframe ${tf}`), { status: 400 });
  // prepost: also pre-market and after-hours bars (intraday only; daily bars are the regular session).
  const params = new URLSearchParams({ interval: cfg.interval, includePrePost: prepost && !cfg.daily ? 'true' : 'false' });
  if (live) params.set('range', cfg.live);
  else if (cfg.full) { params.set('period1', '0'); params.set('period2', String(Math.floor(Date.now() / 1000))); }
  else params.set('range', cfg.range);
  // Round period2 so the cache key stays stable for a minute.
  if (params.has('period2')) params.set('period2', String(Math.floor(Date.now() / 60000) * 60));
  // Yahoo keeps an option contract's intraday history only as 1-minute bars (the last 7 days):
  // build other intraday timeframes from those. A contract's symbol (underlying, yymmdd, C/P,
  // strike ? 1000: "SPY261204C00690000") goes there straight away, as its own interval is always empty.
  const fromMinutes = !cfg.daily && cfg.interval !== '1m';
  const minutes = async () => {
    const one = new URLSearchParams({ interval: '1m', range: live ? '1d' : '7d', includePrePost: 'false' });
    const size = cfg.aggregate || cfg.spacing;
    const minute = await yahooGet(`/v8/finance/chart/${encodeURIComponent(symbol)}?${one}`, live ? 8000 : 60000);
    return normalizeChart(minute, { spacing: 60, aggregate: size > 60 ? size : 0 });
  };
  if (fromMinutes && /^[A-Z.]{1,6}\d{6}[CP]\d{8}$/.test(symbol)) return minutes();
  const json = await yahooGet(`/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`, live ? 8000 : 15000);
  const out = normalizeChart(json, { ...cfg, prepost: prepost && !cfg.daily });
  noteYahoo(symbol, cfg, prepost && !cfg.daily, out, live);
  if (fromMinutes && !out.bars.length && out.meta.type === 'OPTION') return { ...out, bars: (await minutes()).bars };
  if (!live && !cfg.aggregate) return freshenTail(symbol, cfg, json, out, prepost);
  return out;
}

/**
 * Yahoo sometimes answers a long history with an old copy that ends weeks or months back, while the
 * market has traded since (issue #7: MSFT daily ending in 2025). The live refresh then glued this
 * week's bars straight onto it. When the last bar is well behind the latest trade, fetch the recent
 * part on its own (a different request, so a fresh copy) and put it in place of the old tail.
 */
async function freshenTail(symbol, cfg, json, out, prepost) {
  const marketTime = json?.chart?.result?.[0]?.meta?.regularMarketTime;
  const last = out.bars[out.bars.length - 1];
  if (!last) return out;
  const lastUtc = last.time - (out.meta.tzOffset || 0);
  if (!isStaleHistory(lastUtc, marketTime, cfg.spacing)) return out;
  try {
    const p = new URLSearchParams({
      interval: cfg.interval, includePrePost: prepost && !cfg.daily ? 'true' : 'false',
      period1: String(Math.floor(lastUtc - 10 * DAY)), period2: String(Math.floor(Date.now() / 60000) * 60),
    });
    const fresh = normalizeChart(await yahooGet(`/v8/finance/chart/${encodeURIComponent(symbol)}?${p}`, 60000), { ...cfg, prepost: prepost && !cfg.daily });
    if (!fresh.bars.length || fresh.bars[fresh.bars.length - 1].time <= last.time) return out;
    const stitched = stitchBarSeries(
      { provider: out.meta.provider || 'yahoo', adjustments: out.meta.adjustments || 'split', bars: out.bars },
      { provider: fresh.meta.provider || 'yahoo', adjustments: fresh.meta.adjustments || 'split', bars: fresh.bars },
    );
    return {
      ...out,
      meta: {
        ...out.meta,
        adjustments: stitched.adjustments,
        lastBarStatus: fresh.meta.lastBarStatus ?? out.meta.lastBarStatus,
        retrievedAt: fresh.meta.retrievedAt ?? out.meta.retrievedAt,
      },
      bars: stitched.bars,
    };
  } catch {
    return out; // the old copy is still better than nothing; the chart refuses to glue across the gap
  }
}
