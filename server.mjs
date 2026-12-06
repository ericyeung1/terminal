import crypto from 'node:crypto';
import { MoomooOAuth } from './moomoo-oauth.mjs';
// OPTIONAL Tapestry server. The app in public/ is a static site that runs anywhere without it.
// Running this adds keyless stock data: it relays Yahoo Finance (which blocks direct browser
// requests from other sites), the live Yahoo price stream, Yahoo screeners and live Nasdaq lists.
// The app detects it automatically (GET /api/health).
// Needs Node.js 22+ (built-in fetch and WebSocket) and nothing else, unless it goes through a proxy:
// set WICKLINE_PROXY (or HTTPS_PROXY / ALL_PROXY), which uses the undici package (npm install).

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fetchUsList } from './lib/market-lists.mjs';
import { cleanSpikes, fixFxDailyCloses, fixFxIntradayBars, isStaleHistory, spliceFreshTail } from './lib/clean-bars.mjs';
import { technicals, buildRow, insights } from './lib/screener.mjs';
import { parseFeed, buildNameIndex, buildStories, rankStories, CRYPTO } from './lib/news.mjs';
import { parseFomc, shapeEcon, shapeEarnings } from './lib/calendar.mjs';
import { MARKETS, MARKET_ORDER, FX_FALLBACK, usCountries, quoteCapUsd, shapeIntlEarnings, shapeListings, mergeMarkets } from './lib/markets.mjs';
import { HEATMAP_MARKETS, heatmapMarket, marketStocks } from './lib/heatmap-markets.mjs';
import { metalFutures } from './lib/search-aliases.mjs';
import { optionsQuery, optionsBody } from './lib/options.mjs';
import { communityFile, isCommunityPath } from './lib/community.mjs';
import { envProxy, onServerProxyChange, setServerProxy } from './lib/proxy.mjs';
import { parseTf, yahooPlan, basePlan, aggregateSessions, sessionStart } from './public/js/timeframes.js';
import { offsetAt } from './lib/tz.mjs';
import { History } from './lib/history.mjs';
import { CryptocapStore } from './lib/cryptocap.mjs';
import { monthOf } from './lib/history-store.mjs';
import { alpacaSymbol, alpacaBars, inUsSession, isBinanceProvider } from './lib/history-sources.mjs';
import { getAvailableProviders, chatWithProvider } from './lib/ai-assistant.mjs';
import os from 'node:os';

// The app's version (package.json), reported by /api/health for the desktop app's update notice.
const VERSION = (() => { try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version; } catch { return null; } })();

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export const SCRIPT_WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'";

// The sites the page itself calls (crypto exchanges, Twelve Data, Yahoo's live stream, the
// community library on GitHub and the desktop app's update check). The rest goes through this server.
export const PAGE_CONNECT_SRC = [
  'https://data-api.binance.vision', 'https://api.binance.com', 'https://fapi.binance.com',
  'wss://data-stream.binance.vision', 'wss://stream.binance.com:9443', 'wss://fstream.binance.com',
  'https://api.exchange.coinbase.com', 'wss://ws-feed.exchange.coinbase.com',
  'https://api.bybit.com', 'https://api.bytick.com', 'wss://stream.bybit.com', 'wss://stream.bytick.com',
  'https://www.okx.com', 'https://aws.okx.com', 'wss://ws.okx.com:8443',
  'https://api.twelvedata.com', 'wss://streamer.finance.yahoo.com',
  'https://raw.githubusercontent.com', 'https://api.github.com',
  'https://production.dataviz.cnn.io',
  'wss://webapi-quote.moomoo.com', 'wss://webapi-quote.moomoo.com/ws',
];

// The app page: scripts only from the app itself (no inline code, no eval), connections only to
// the sites above. public/index.html has the same policy in a <meta> tag for a static copy of the
// site, which also lets it reach any https: server (Settings ??Advanced: Server URL) or a local one.
// The page served from here gets both, and the stricter one wins.
export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'", // style="" attributes, and the chart library adds a <style>
  "img-src 'self' data:",
  `connect-src 'self' ${PAGE_CONNECT_SRC.join(' ')}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

// ---------------------------------------------------------------------------
// Yahoo Finance relay
// ---------------------------------------------------------------------------

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const cache = new Map();

async function yahooGet(pathAndQuery, ttlMs) {
  const hit = cache.get(pathAndQuery);
  if (hit && Date.now() - hit.t < ttlMs) return hit.data;

  let lastErr = new Error('Yahoo request failed');
  for (const host of YAHOO_HOSTS) {
    try {
      const r = await fetch(`https://${host}${pathAndQuery}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data) {
        const msg = data?.chart?.error?.description || data?.finance?.error?.description;
        lastErr = new Error(msg || `Yahoo HTTP ${r.status}`);
        lastErr.status = r.status === 404 ? 404 : 502;
        if (r.status === 404) break;
        continue;
      }
      if (cache.size > 400) cache.clear();
      cache.set(pathAndQuery, { t: Date.now(), data });
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  // Yahoo rate-limits bursts; serve the last good copy rather than failing.
  if (hit && lastErr.status !== 404) return hit.data;
  throw lastErr;
}

// Timeframe ??Yahoo request settings: yahooPlan() in public/js/timeframes.js. Any timeframe works:
// Yahoo's own interval when it has one, else bars grouped by session from a smaller one (2h from
// 60m, 45m from 15m). `spacing` is the base bar length, used to merge Yahoo's irregular "live" points.
const DAY = 86400;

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

function normalizeChart(json, tfCfg) {
  const res = json?.chart?.result?.[0];
  if (!res) throw Object.assign(new Error(json?.chart?.error?.description || 'No data'), { status: 404 });

  const m = res.meta || {};
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const off = m.gmtoffset || 0; // show times in the exchange's local time
  // ...each bar at its own day's offset, so a summer bar is still at 9:30 in winter (lib/tz.mjs).
  const tz = m.exchangeTimezoneName || null;

  let bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    let t = ts[i] + offsetAt(tz, ts[i], off);
    if (tfCfg.daily) t = Math.floor(t / DAY) * DAY;
    bars.push({ time: t, utcTime: ts[i], open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
  }
  bars.sort((a, b) => a.time - b.time);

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

  const out = {
    meta: {
      symbol: m.symbol,
      name: m.longName || m.shortName || m.symbol,
      currency: m.currency || '',
      exchange: m.fullExchangeName || m.exchangeName || '',
      type: m.instrumentType || '',
      precision: Number.isInteger(m.priceHint) ? m.priceHint : 2,
      price: m.regularMarketPrice,
      tzOffset: off,
      sessionOpen: sess?.open ?? null, // seconds after midnight, chart time
    },
    bars,
  };
  // For downloaded history, not sent to the page (not enumerable, so JSON leaves them out).
  Object.defineProperty(out, 'history', { value: { base, tz, off, type: m.instrumentType || '', currency: m.currency || '' } });
  return out;
}

async function yahooChart(symbol, tf, live, prepost = false) {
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
  const json = await yahooGet(`/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`, live ? 8000 : 60000);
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
    return { ...out, bars: spliceFreshTail(out.bars, fresh.bars) };
  } catch {
    return out; // the old copy is still better than nothing; the chart refuses to glue across the gap
  }
}

// ---------------------------------------------------------------------------
// Downloaded history (lib/history.mjs): older bars than a chart's first load, kept on this computer.
// Yahoo's intraday history is short (1-minute bars for 30 days, 5- to 30-minute ones for 60, hourly
// for two years), so what charts load is kept, and opening a 1-minute chart fetches all 30 days.
// US stocks with the user's Alpaca key: 1-minute bars since 2016. Crypto: Binance's archive.
// ---------------------------------------------------------------------------

let history = null;
// Crypto market cap and dominance (lib/cryptocap.mjs), kept next to the history when there is a data folder.
let cryptocap = new CryptocapStore();
const yahooInfo = new Map(); // symbol -> { tz, off, sessionOpen, type, currency } from its last chart
const recorded = new Map(); // series -> when a live answer was last kept

/** Keeps a Yahoo chart answer's bars (not the one still forming), in UTC, in the history store. */
function noteYahoo(symbol, cfg, prepost, out, live) {
  const h = out.history;
  if (!h) return;
  yahooInfo.set(symbol, { tz: h.tz, off: h.off, sessionOpen: out.meta.sessionOpen, type: h.type, currency: h.currency });
  if (yahooInfo.size > 5000) yahooInfo.clear();
  if (!history || cfg.daily || !h.base.length) return;
  const key = { provider: 'yahoo', symbol, interval: cfg.interval + (prepost ? '+ext' : '') };
  const id = `${symbol}|${key.interval}`;
  if (live && Date.now() - (recorded.get(id) || 0) < 10 * 60000) return; // the live refresh: now and then
  recorded.set(id, Date.now());
  if (recorded.size > 5000) recorded.clear();
  const now = Date.now() / 1000;
  const byMonth = new Map();
  for (const b of h.base) {
    const utc = b.time - offsetAt(h.tz, b.time - h.off, h.off);
    if (utc + cfg.spacing > now) continue;
    const ym = monthOf(utc);
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push({ ...b, time: utc });
  }
  for (const [ym, bars] of byMonth) history.store.writeMonth(key, ym, bars).catch(() => {});
}

/** All of Yahoo's 1-minute bars (the last 30 days, 7 days a request) into the store, every 6 hours at most. */
const backfilled = new Map();
async function yahooBackfill(symbol, prepost) {
  const id = `${symbol}|${prepost}`;
  if (Date.now() - (backfilled.get(id) || 0) < 6 * 3600e3) return;
  if (backfilled.size > 500) backfilled.clear(); backfilled.set(id, Date.now());
  const cfg = { interval: '1m', spacing: 60, prepost, daily: false };
  const now = Math.floor(Date.now() / 60000) * 60;
  for (let start = now - 29 * DAY; start < now - 7 * DAY + 60; start += 7 * DAY) { // the last week comes with the chart
    const p = new URLSearchParams({ interval: '1m', includePrePost: prepost ? 'true' : 'false', period1: String(start), period2: String(Math.min(now, start + 7 * DAY)) });
    try {
      noteYahoo(symbol, cfg, prepost, normalizeChart(await yahooGet(`/v8/finance/chart/${encodeURIComponent(symbol)}?${p}`, 3600e3), cfg), false);
    } catch { /* keep what came */ }
  }
}

/** The Alpaca series for a Yahoo symbol, when there's a key and it's a US stock or ETF; else null. */
function alpacaKeyFor(symbol, info) {
  const sym = history?.settings.alpaca && alpacaSymbol(symbol);
  return sym && info?.currency === 'USD' && /EQUITY|ETF/.test(info.type || '') ? { provider: 'alpaca', symbol: sym, interval: '1m' } : null;
}

/**
 * Older bars for a Yahoo chart, ready to show (exchange time, grouped like its first load): from the
 * user's Alpaca key for US stocks, else what earlier charts kept. before/from: chart time.
 */
async function yahooOlder({ symbol, tf, prepost, before, count, from, force, forward = false }) {
  const t = parseTf(tf);
  const cfg = t && yahooPlan(t);
  if (!cfg || cfg.daily) return { bars: [], done: true, ask: null };
  if (!yahooInfo.has(symbol)) await yahooChart(symbol, tf, true, prepost).catch(() => null);
  const info = yahooInfo.get(symbol);
  if (!info) return { bars: [], done: true, ask: null };
  const toUtc = (c) => c - offsetAt(info.tz, c - info.off, info.off);
  // Stored history's time is UTC, including caches created before utcTime existed.
  const toChart = (b) => ({ ...b, utcTime: b.time, time: b.time + offsetAt(info.tz, b.time, info.off) });
  const utcAt = chartBucketUtc(info.tz, info.off);
  const opts = { before: toUtc(before), from: from != null ? toUtc(from) : null, force };
  // forward: bars from `from` on (a replay far back plays through these), else the ones before `before`.
  const get = (key, n) => (forward ? history.window(key, { from: opts.from, count: n, force }) : history.older(key, { ...opts, count: n }));
  let bars, r, alpError = null;
  let alp = alpacaKeyFor(symbol, info);
  if (alp) {
    // Minutes of the session the chart shows, grouped from its open (9:30, or 4:00 with extended hours).
    r = await get(alp, Math.ceil(count * (t.sec / 60) * (prepost ? 1.3 : 2.6)));
    if (r.errorCode === 'alpaca-auth') { alpError = r; alp = null; } // the key is refused: what Yahoo kept still shows
  }
  if (alp) {
    const mins = r.bars.filter((b) => inUsSession(b.time, prepost)).map(toChart);
    const open = (prepost ? 4 : 9.5) * 3600;
    bars = t.sec > 60 ? aggregateSessions(mins, t.sec, { anchor: (x) => sessionStart(x, open), trimFirst: true, utcAt }) : mins;
  } else {
    const key = { provider: 'yahoo', symbol, interval: cfg.interval + (prepost ? '+ext' : '') };
    r = await get(key, count * (cfg.aggregate ? cfg.aggregate / cfg.spacing : 1));
    if (alpError) r = { ...r, error: alpError.error, errorCode: alpError.errorCode };
    const base = r.bars.map(toChart);
    bars = cfg.aggregate ? aggregateSessions(base, cfg.aggregate, { anchor: info.sessionOpen != null ? (x) => sessionStart(x, info.sessionOpen) : null, trimFirst: true, utcAt }) : base;
  }
  // A US stock or ETF read from what Yahoo keeps because no Alpaca key is set: a free key would give
  // it 1-minute history back to 2016 (the page says so where the history runs out).
  const hint = !alp && !history.settings.alpaca && info.currency === 'USD' && /EQUITY|ETF/.test(info.type || '') && alpacaSymbol(symbol) ? 'alpaca' : null;
  if (forward) {
    bars = bars.filter((b) => b.time >= from).slice(0, count);
    if (r.more && t.sec > 60 && bars.length > 1) bars.pop(); // the last group may be cut: it comes whole with the next window
    return { bars, more: r.more, ask: r.ask, source: alp ? 'alpaca' : 'yahoo', hint, ...(r.error && { error: r.error, errorCode: r.errorCode }) };
  }
  bars = bars.filter((b) => b.time < before);
  if (from == null && bars.length > count) bars = bars.slice(bars.length - count);
  return { bars, done: r.done, ask: r.ask, source: alp ? 'alpaca' : 'yahoo', hint, ...(r.error && { error: r.error, errorCode: r.errorCode }) };
}

/** A crypto chart's series: Binance or Binance Futures, at the chart's base interval if it's under an hour (else null). */
function cryptoKey(symbol, tf) {
  const [src, ticker] = String(symbol || '').split(':');
  const provider = String(src || '').toLowerCase();
  const t = parseTf(tf);
  if (!isBinanceProvider(provider) || !t || t.daily || !/^[A-Z0-9]{2,30}$/.test(ticker || '')) return null;
  const { native, base } = basePlan(t, 'binance');
  return base.sec < 3600 ? { provider, symbol: ticker, interval: native } : null;
}

/** The series a chart downloads into: crypto, or a US stock with an Alpaca key. */
function downloadKey({ symbol, tf }) {
  const crypto = cryptoKey(symbol, tf);
  if (crypto) return crypto;
  const [src, ticker] = String(symbol || '').split(':');
  if (src !== 'YAHOO') return null;
  return alpacaKeyFor(ticker, yahooInfo.get(ticker));
}

/** Opening a chart: its last months, quietly (and all of Yahoo's 1-minute bars for a 1-minute chart). */
async function historyPrefetch({ symbol, tf, prepost }) {
  const key = downloadKey({ symbol, tf });
  if (key) await history.prefetch(key);
  const [src, ticker] = String(symbol || '').split(':');
  const t = parseTf(tf);
  if (src === 'YAHOO' && t && !t.daily && yahooPlan(t).interval === '1m' && history.settings.auto) yahooBackfill(ticker, !!prepost).catch(() => {});
}

/** Whether a key works: a week of AAPL. */
async function testAlpaca({ keyId, secret }) {
  if (!keyId || !secret) return { ok: false, error: 'missing' };
  try {
    const now = Date.now() / 1000;
    const bars = await alpacaBars('AAPL', now - 7 * DAY, now, { keyId: String(keyId).trim(), secret: String(secret).trim() });
    return { ok: bars.length > 0, error: bars.length ? null : 'empty' };
  } catch (e) {
    return { ok: false, error: e.code === 'alpaca-auth' ? 'auth' : e.message };
  }
}

/**
 * History requests come only from Tapestry's own page: they carry X-Tapestry (which a page on another
 * site can't send without a preflight this server refuses), any Origin is this server's, and the Host
 * is an address or localhost, never a name (a DNS-rebinding page can't pretend to be this server).
 */
function trustedRequest(req) {
  if (req.headers['x-wickline'] !== '1') return false;
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  if (!(hostname === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || /^\[[0-9a-f:.]+\]$/.test(hostname))) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
}

function readJson(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

/** Like sendJson, without the open CORS header: only Tapestry's own page reads these. */
function sendPrivate(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handleHistory(url, req, res) {
  if (!trustedRequest(req)) return sendPrivate(res, 403, { error: 'Forbidden' });
  if (!history) return sendPrivate(res, 404, { error: 'Downloaded history is off on this server' });
  const route = url.pathname.slice('/api/history/'.length);
  const p = url.searchParams;
  const num = (v) => (v == null || v === '' ? null : Number(v));
  try {
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (route === 'settings') {
        if (body.alpaca) {
          const test = await testAlpaca(body.alpaca);
          if (!test.ok) return sendPrivate(res, 200, { ...(await history.status()), alpacaError: test.error });
        }
        await history.updateSettings(body);
        return sendPrivate(res, 200, await history.status());
      }
      if (route === 'prefetch') { await historyPrefetch(body); return sendPrivate(res, 200, { ok: true }); }
      if (route === 'download') {
        const key = downloadKey(body);
        if (!key) return sendPrivate(res, 400, { error: 'This chart has no history to download' });
        const from = num(body.from), to = num(body.to); // UTC seconds; no `to`: up to now
        const job = await history.download(key, { from: Number.isFinite(from) ? from : 0, to: Number.isFinite(to) ? to : undefined });
        return sendPrivate(res, 200, { id: job.id });
      }
      if (route === 'cancel') return sendPrivate(res, 200, { ok: history.cancel(Number(body.id)) });
      if (route === 'delete') { await history.remove(body.symbol ? String(body.symbol) : null); return sendPrivate(res, 200, await history.status()); }
      return sendPrivate(res, 404, { error: 'Not found' });
    }
    if (route === 'status') return sendPrivate(res, 200, await history.status());
    const forward = p.get('forward') === '1';
    const before = forward ? (num(p.get('before')) ?? Date.now() / 1000 + 86400) : num(p.get('before'));
    if (!Number.isFinite(before)) return sendPrivate(res, 400, { error: 'before required' });
    if (forward && !Number.isFinite(num(p.get('from')))) return sendPrivate(res, 400, { error: 'from required' });
    const count = Math.min(Math.max(num(p.get('count')) || 1500, 1), 50000);
    const from = num(p.get('from'));
    if (route === 'bars') { // crypto: the chart's base-interval bars in UTC; the page groups them
      const key = cryptoKey(p.get('symbol'), p.get('tf'));
      if (!key) return sendPrivate(res, 400, { error: 'No downloaded history for this chart' });
      const r = forward ? await history.window(key, { from, count }) : await history.older(key, { before, count, from });
      return sendPrivate(res, 200, { bars: r.bars.map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]), done: r.done ?? false, more: r.more ?? false, ask: r.ask, ...(r.error && { error: r.error, errorCode: r.errorCode }) });
    }
    if (route === 'older') { // Yahoo charts: ready to show
      const [src, ticker] = String(p.get('symbol') || '').split(':');
      if (src !== 'YAHOO' || !ticker) return sendPrivate(res, 400, { error: 'symbol required' });
      return sendPrivate(res, 200, await yahooOlder({ symbol: ticker, tf: p.get('tf') || '1D', prepost: p.get('prepost') === '1', before, count, from, forward }));
    }
    return sendPrivate(res, 404, { error: 'Not found' });
  } catch (e) {
    return sendPrivate(res, e.status || 502, { error: e.message || String(e), code: e.code || null });
  }
}

/** Last price, previous close and name for many symbols (Yahoo's spark endpoint, 20 per request). */

const _replayQuoteBarCache = new Map();
async function yahooReplayQuotes(symbols, asOf) {
  const out = {};
  const now = Date.now();
  const toYahooSym = (raw) => {
    let s = String(raw || '').trim();
    if (s.includes(':')) s = s.split(':').pop();
    s = s.replace(/^US\./i, '');
    if (/^[A-Z0-9]+USDT$/i.test(s)) return s.replace(/USDT$/i, '-USD');
    if (/^[A-Z0-9]+USD$/i.test(s) && !s.includes('-') && s.length >= 6) return s.replace(/USD$/i, '-USD');
    return s;
  };
  await Promise.all(symbols.map(async (rawSym) => {
    const ySym = toYahooSym(rawSym);
    if (!ySym) return;
    let entry = _replayQuoteBarCache.get(ySym);
    if (!entry || now - entry.ts > 600_000) {
      try {
        let r = null;
        for (const host of YAHOO_HOSTS) {
          try {
            const resp = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(ySym)}?range=5y&interval=1d`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
            if (resp.ok) { r = resp; break; }
          } catch {}
        }
        if (r) {
          const j = await r.json();
          const res0 = j?.chart?.result?.[0];
          const ts = res0?.timestamp || [];
          const closes = res0?.indicators?.quote?.[0]?.close || [];
          const vols = res0?.indicators?.quote?.[0]?.volume || [];
          const bars = [];
          for (let i = 0; i < ts.length; i++) {
            if (Number.isFinite(closes[i])) bars.push({ t: ts[i], c: closes[i], v: Number.isFinite(vols[i]) ? vols[i] : null });
          }
          entry = { ts: now, bars };
          if (_replayQuoteBarCache.size > 500) _replayQuoteBarCache.clear(); _replayQuoteBarCache.set(ySym, entry);
        }
      } catch {}
    }
    const bars = entry?.bars || [];
    if (!bars.length) return;
    let lo = 0, hi = bars.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t <= asOf) { idx = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (idx < 0) return;
    const price = bars[idx].c;
    const prev = idx > 0 ? bars[idx - 1].c : price;
    const change = prev ? ((price - prev) / prev) * 100 : 0;
    out[rawSym] = { price, change, volume: bars[idx].v ?? null, extPrice: null, extChange: null, time: bars[idx].t };
  }));
  return out;
}

const _yqChartCache = new Map();
async function yahooQuotes(symbols) {
  const now = Date.now();
  const out = [];
  await Promise.all(symbols.map(async (sym) => {
    let cached = _yqChartCache.get(sym);
    if (!cached || now - cached.ts > 15_000) {
      try {
        const j = await yahooGet(`/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=5m&includePrePost=true`, 15000);
        const r = j?.chart?.result?.[0];
        if (!r) return;
        const m = r.meta || {};
        const price = m.regularMarketPrice;
        const prev = m.chartPreviousClose ?? m.previousClose ?? null;
        const change = (Number.isFinite(price) && prev) ? ((price - prev) / prev) * 100 : null;
        const ts = r.timestamp || [];
        const closes = r.indicators?.quote?.[0]?.close || [];
        const rthStart = m.currentTradingPeriod?.regular?.start || 0;
        const rthEnd = m.currentTradingPeriod?.regular?.end || 0;
        let extPrice = null, extChange = null;
        for (let i = ts.length - 1; i >= 0; i--) {
          const c = closes[i];
          if (!Number.isFinite(c)) continue;
          const t = ts[i];
          if ((rthEnd && t >= rthEnd) || (rthStart && t < rthStart)) {
            extPrice = c;
            if (Number.isFinite(price) && price > 0) extChange = ((extPrice - price) / price) * 100;
            break;
          }
          break;
        }
        const q = {
          symbol: m.symbol || sym,
          name: m.shortName || m.longName || sym,
          price,
          prevClose: prev,
          change,
          extPrice,
          extChange,
          volume: Number.isFinite(m.regularMarketVolume) ? m.regularMarketVolume : null,
          precision: Number.isInteger(m.priceHint) ? m.priceHint : 2,
          exchange: m.fullExchangeName || m.exchangeName || '',
        };
        if (Number.isFinite(q.price)) {
          cached = { ts: now, q };
          if (_yqChartCache.size > 500) _yqChartCache.clear(); _yqChartCache.set(sym, cached);
        }
      } catch {}
    }
    if (cached?.q) out.push(cached.q);
  }));
  return out;
}

const SCREENERS = new Set([
  'day_gainers', 'day_losers', 'most_actives', 'small_cap_gainers', 'undervalued_growth_stocks',
  'growth_technology_stocks', 'undervalued_large_caps', 'aggressive_small_caps', 'most_shorted_stocks',
  'top_mutual_funds', 'portfolio_anchors', 'solid_large_growth_funds', 'conservative_foreign_funds', 'high_yield_bond',
]);

/** Yahoo's predefined stock screens, plus 'trending'. */
async function yahooScreener(id) {
  if (id === 'trending') {
    const json = await yahooGet('/v1/finance/trending/US?count=25', 120000);
    const symbols = (json.finance?.result?.[0]?.quotes || []).map((q) => q.symbol).filter(Boolean);
    return yahooQuotes(symbols);
  }
  if (!SCREENERS.has(id)) throw Object.assign(new Error('Unknown screener'), { status: 400 });
  const json = await yahooGet(`/v1/finance/screener/predefined/saved?scrIds=${id}&count=50`, 120000);
  return (json.finance?.result?.[0]?.quotes || []).map((q) => ({
    symbol: q.symbol,
    name: q.shortName || q.longName || q.symbol,
    price: q.regularMarketPrice,
    change: q.regularMarketChangePercent,
    precision: Number.isInteger(q.priceHint) ? q.priceHint : 2,
    exchange: q.fullExchangeName || '',
  })).filter((q) => q.symbol && Number.isFinite(q.price));
}

async function yahooSearch(q) {
  const params = new URLSearchParams({ q, quotesCount: '25', newsCount: '0', listsCount: '0', enableFuzzyQuery: 'false' });
  const json = await yahooGet(`/v1/finance/search?${params}`, 300000);
  const rows = (json.quotes || [])
    .filter((x) => x.symbol && x.quoteType !== 'OPTION')
    .map((x) => ({
      symbol: x.symbol,
      name: x.shortname || x.longname || x.symbol,
      exchange: x.exchDisp || x.exchange || '',
      type: x.typeDisp || x.quoteType || '',
      quoteType: x.quoteType || '',
    }));
  // XAUUSD and the like: Yahoo's gold / silver futures first.
  const extra = metalFutures(q);
  return [...extra, ...rows.filter((r) => !extra.some((e) => e.symbol === r.symbol))];
}

// ---------------------------------------------------------------------------
// Full market lists: every US-listed stock and ETF (from Nasdaq's public screener)
// ---------------------------------------------------------------------------

const UNIVERSE_TTL = 10 * 60 * 1000;
const universeCache = new Map();

async function loadUniverse(id) {
  const hit = universeCache.get(id);
  if (hit && Date.now() - hit.t < UNIVERSE_TTL) return hit;
  try {
    const rows = await fetchUsList(id);
    const entry = { t: Date.now(), rows, body: gzipSync(JSON.stringify(rows)) };
    universeCache.set(id, entry);
    return entry;
  } catch (e) {
    if (hit) return hit; // serve the last good copy
    throw Object.assign(new Error(`Couldn't load the market list: ${e.message}`), { status: 502 });
  }
}
const universe = async (id) => (await loadUniverse(id)).body;

// ---------------------------------------------------------------------------
// Stock screener (lib/screener.mjs): Yahoo quote data for the largest US stocks (or another
// market's, from the heatmap's lists), plus
// trend metrics (RSI, momentum, moving-average crosses) from a year of daily closes,
// computed in the background and kept for a few hours.
// ---------------------------------------------------------------------------

const SCREENER_SIZE = 3000; // stocks covered, largest by market cap
const TECH_SIZE = 1500; // how many of them get the trend metrics
const TECH_TTL = 6 * 3600 * 1000;
const QUOTE_FIELDS = [
  'shortName', 'regularMarketPrice', 'regularMarketChangePercent', 'regularMarketVolume', 'regularMarketOpen',
  'regularMarketPreviousClose', 'averageDailyVolume10Day', 'averageDailyVolume3Month', 'marketCap', 'fiftyDayAverage',
  'twoHundredDayAverage', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow', 'fiftyTwoWeekChangePercent', 'trailingPE',
  'earningsTimestamp', 'earningsTimestampStart', 'averageAnalystRating', 'preMarketChangePercent', 'postMarketChangePercent', 'marketState',
].join(',');

// Yahoo's quote endpoint needs a session cookie and a "crumb" token, fetched the way a browser does.
let yahooSession = null;
async function getYahooSession(force = false) {
  if (!force && yahooSession && Date.now() - yahooSession.t < 6 * 3600 * 1000) return yahooSession;
  const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('No Yahoo session');
  const c = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(10000),
  });
  const crumb = (await c.text()).trim();
  if (!c.ok || !crumb || crumb.length > 40 || /[<{\s]/.test(crumb)) throw new Error('No Yahoo crumb');
  yahooSession = { cookie, crumb, t: Date.now() };
  return yahooSession;
}

async function yahooQuoteBatch(symbols, retry = true) {
  const sess = await getYahooSession();
  const q = new URLSearchParams({ symbols: symbols.join(','), fields: QUOTE_FIELDS, crumb: sess.crumb });
  const r = await fetch(`https://query1.finance.yahoo.com/v7/finance/quote?${q}`, {
    headers: { 'User-Agent': UA, Cookie: sess.cookie }, signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooQuoteBatch(symbols, false); }
  if (!r.ok) throw new Error(`Yahoo quotes HTTP ${r.status}`);
  return (await r.json()).quoteResponse?.result || [];
}

const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

const quoteCaches = new Map(); // market -> { t, map, ok }
async function screenerQuotes(market, symbols) {
  const hit = quoteCaches.get(market);
  if (hit && Date.now() - hit.t < 60000) return hit;
  const map = new Map();
  await mapLimit(chunks(symbols, 200), 3, async (batch) => {
    try { for (const q of await yahooQuoteBatch(batch)) map.set(q.symbol, q); } catch { /* leave these out */ }
  });
  if (!map.size && hit?.map.size) return hit; // keep the last good data
  const entry = { t: Date.now(), map, ok: map.size > 0 };
  quoteCaches.set(market, entry);
  return entry;
}

const techCache = new Map(); // symbol -> { t, tech }
const techJobs = new Map(); // market -> its running job (each market's metrics fill in on their own)
function refreshTechnicals(market, symbols) {
  if (techJobs.has(market)) return;
  const stale = symbols.filter((sym) => !(techCache.get(sym)?.t > Date.now() - TECH_TTL));
  if (!stale.length) return;
  techJobs.set(market, mapLimit(chunks(stale, 20), 2, async (batch) => {
    for (const host of YAHOO_HOSTS) {
      try {
        const r = await fetch(`https://${host}/v7/finance/spark?symbols=${encodeURIComponent(batch.join(','))}&range=1y&interval=1d`, {
          headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) continue;
        for (const x of (await r.json()).spark?.result || []) {
          const closes = x.response?.[0]?.indicators?.quote?.[0]?.close || [];
          if (techCache.size > 3000) techCache.clear(); techCache.set(x.symbol, { t: Date.now(), tech: technicals(closes) });
        }
        return;
      } catch { /* try the other host */ }
    }
  }).finally(() => { techJobs.delete(market); }));
}

/** The screener's markets: 'us' (Nasdaq's full list), or a stock market of the heatmap (its largest companies). */
const isScreenerMarket = (m) => m === 'us' || (Object.hasOwn(HEATMAP_MARKETS, m) && m !== 'crypto');


const replayBarsCache = new Map(); // symbol -> { t, bars: [{t,o,h,l,c,v}] }
const REPLAY_BARS_TTL = 2 * 3600 * 1000;
const REPLAY_SCREENER_SIZE = 250;

async function fetchDailyBars5y(sym) {
  const hit = replayBarsCache.get(sym);
  if (hit && Date.now() - hit.t < REPLAY_BARS_TTL) return hit.bars;
  for (const host of YAHOO_HOSTS) {
    try {
      const r = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1d`, {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) continue;
      const res = (await r.json())?.chart?.result?.[0];
      const ts = res?.timestamp || [];
      const q = res?.indicators?.quote?.[0] || {};
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        const c = q.close?.[i];
        if (!Number.isFinite(c)) continue;
        bars.push({
          t: ts[i],
          o: Number.isFinite(q.open?.[i]) ? q.open[i] : c,
          h: Number.isFinite(q.high?.[i]) ? q.high[i] : c,
          l: Number.isFinite(q.low?.[i]) ? q.low[i] : c,
          c,
          v: Number.isFinite(q.volume?.[i]) ? q.volume[i] : 0,
        });
      }
      if (replayBarsCache.size > 500) replayBarsCache.clear(); replayBarsCache.set(sym, { t: Date.now(), bars });
      return bars;
    } catch { /* try next host */ }
  }
  return [];
}

const replayScreenerCache = new Map(); // "market:YYYY-MM-DD" -> { t, body }
async function screenerReplay(market = 'us', asOf) {
  const dayKey = `${market}:${new Date(asOf * 1000).toISOString().slice(0, 10)}`;
  const hit = replayScreenerCache.get(dayKey);
  if (hit && Date.now() - hit.t < 300000) return hit.body;

  let top, money = {};
  if (market === 'us') {
    const { rows: all } = await loadUniverse('us-stocks');
    top = all.filter((r) => r.m > 0 && r.p > 0).sort((a, b) => b.m - a.m).slice(0, REPLAY_SCREENER_SIZE);
  } else {
    const list = await marketStocks(market, { getYahooSession, getUsCountries });
    top = list.rows.slice(0, REPLAY_SCREENER_SIZE);
    money = { cur: list.cur, capCur: list.capCur, fx: (await fxRates())[list.capCur] ?? null };
  }

  const barMap = new Map();
  await mapLimit(top, 12, async (b) => {
    const bars = await fetchDailyBars5y(b.s);
    if (bars.length) barMap.set(b.s, bars);
  });

  const avg = (arr) => (arr.length ? arr.reduce((a, x) => a + x, 0) / arr.length : null);
  const rows = [];
  for (const b of top) {
    const allBars = barMap.get(b.s);
    if (!allBars) continue;
    // Zero look-ahead: strictly bars on or before asOf
    const bars = allBars.filter((x) => x.t <= asOf);
    if (bars.length < 2) continue;

    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    const closes = bars.map((x) => x.c);
    const tail252 = bars.slice(-252);
    const tailVol = bars.slice(-64, -1).map((x) => x.v).filter((v) => v > 0);
    const chgPct = prev.c ? ((last.c - prev.c) / prev.c) * 100 : 0;
    const scale = b.p > 0 ? last.c / b.p : 1;

    const synthQuote = {
      symbol: b.s,
      regularMarketPrice: last.c,
      regularMarketPreviousClose: prev.c,
      regularMarketChangePercent: chgPct,
      regularMarketOpen: last.o,
      regularMarketVolume: last.v,
      averageDailyVolume3Month: avg(tailVol),
      fiftyDayAverage: closes.length >= 50 ? avg(closes.slice(-50)) : null,
      twoHundredDayAverage: closes.length >= 200 ? avg(closes.slice(-200)) : null,
      fiftyTwoWeekHigh: Math.max(...tail252.map((x) => x.h)),
      fiftyTwoWeekLow: Math.min(...tail252.map((x) => x.l)),
      marketCap: b.m ? b.m * scale : null,
    };

    const tech = technicals(closes.slice(-260));
    const row = buildRow(b, synthQuote, tech, asOf);
    if (market !== 'us' && b.n) row.n = b.n;
    rows.push(row);
  }

  const info = insights(rows);
  for (const r of rows) { delete r.sma50; delete r.sma200; delete r.hi52; delete r.lo52; delete r.hi20; delete r.lo20; }
  const body = gzipSync(JSON.stringify({
    updated: Date.now(),
    market,
    simulated: true,
    asOf,
    ...money,
    limited: false,
    tech: { done: rows.length, total: rows.length },
    insights: info,
    rows,
  }));
  if (replayScreenerCache.size > 30) replayScreenerCache.clear(); replayScreenerCache.set(dayKey, { t: Date.now(), body });
  return body;
}

const screenerCache = new Map(); // market -> { t, body }
async function screener(market = 'us') {
  const hit = screenerCache.get(market);
  if (hit && Date.now() - hit.t < 30000) return hit.body;
  let top, money = {};
  if (market === 'us') {
    const { rows: all } = await loadUniverse('us-stocks');
    top = all.filter((r) => r.m > 0 && r.p > 0).sort((a, b) => b.m - a.m).slice(0, SCREENER_SIZE);
  } else {
    const list = await marketStocks(market, { getYahooSession, getUsCountries });
    top = list.rows;
    // Prices and caps stay in the market's currency; fx (dollars per unit) lets the size filter work in dollars.
    money = { cur: list.cur, capCur: list.capCur, fx: (await fxRates())[list.capCur] ?? null };
  }
  const symbols = top.map((r) => r.s);
  refreshTechnicals(market, symbols.slice(0, TECH_SIZE));
  const quotes = await screenerQuotes(market, symbols);
  const now = Date.now() / 1000;
  const rows = top.map((b) => {
    const row = buildRow(b, quotes.map.get(b.s), techCache.get(b.s)?.tech, now);
    if (market !== 'us' && b.n) row.n = b.n; // the list's full names (Yahoo's short ones abroad are often cut or in capitals)
    return row;
  });
  const info = insights(rows);
  for (const r of rows) { delete r.sma50; delete r.sma200; delete r.hi52; delete r.lo52; delete r.hi20; delete r.lo20; }
  const techTotal = Math.min(TECH_SIZE, symbols.length);
  const body = gzipSync(JSON.stringify({
    updated: Date.now(),
    market,
    ...money,
    limited: !quotes.ok, // only the basic list data (Yahoo's quote data was unavailable)
    tech: { done: symbols.slice(0, techTotal).filter((sym) => techCache.has(sym)).length, total: techTotal },
    insights: info,
    rows,
  }));
  screenerCache.set(market, { t: Date.now(), body });
  return body;
}

// ---------------------------------------------------------------------------
// News and calendar (lib/news.mjs, lib/calendar.mjs, lib/markets.mjs): headlines from public RSS
// feeds ranked by how "hot" they are, for the US and other regions, plus economic releases for
// about 60 countries, Fed decisions and earnings in 18 stock markets. Nothing is fetched unless
// the News panel asks for it.
// ---------------------------------------------------------------------------

const NEWS_FEEDS = [
  { id: 'cnbc-top', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', weight: 1.1 },
  { id: 'cnbc-markets', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', weight: 1.1 },
  { id: 'cnbc-earnings', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/15839135/device/rss/rss.html', weight: 1.1, topic: 'earnings' },
  { id: 'marketwatch', region: 'us', source: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', weight: 1 },
  { id: 'nasdaq', region: 'us', source: 'Nasdaq', url: 'https://www.nasdaq.com/feed/rssoutbound?category=Markets', weight: 0.8 },
  { id: 'investing', region: 'us', source: 'Investing.com', url: 'https://www.investing.com/rss/news.rss', weight: 1 },
  { id: 'investing-stocks', region: 'us', source: 'Investing.com', url: 'https://www.investing.com/rss/news_25.rss', weight: 1 },
  { id: 'seekingalpha', region: 'us', source: 'Seeking Alpha', url: 'https://seekingalpha.com/market_currents.xml', weight: 0.9, tickerCategories: true },
  { id: 'benzinga', region: 'us', source: 'Benzinga', url: 'https://www.benzinga.com/feed', weight: 0.9 },
  { id: 'coindesk', region: 'us', source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', weight: 0.9, topic: 'crypto' },
  { id: 'cointelegraph', region: 'us', source: 'Cointelegraph', url: 'https://cointelegraph.com/rss', weight: 0.8, topic: 'crypto' },
  { id: 'fed', region: 'us', source: 'Federal Reserve', url: 'https://www.federalreserve.gov/feeds/press_all.xml', weight: 1.4, topic: 'economy' },
  // United Kingdom
  { id: 'ft-markets', region: 'gb', source: 'Financial Times', url: 'https://www.ft.com/markets?format=rss', weight: 1.1 },
  { id: 'guardian-business', region: 'gb', source: 'The Guardian', url: 'https://www.theguardian.com/uk/business/rss', weight: 1 },
  { id: 'bbc-business', region: 'gb', source: 'BBC', url: 'https://feeds.bbci.co.uk/news/business/rss.xml', weight: 1 },
  { id: 'cityam', region: 'gb', source: 'City A.M.', url: 'https://www.cityam.com/feed/', weight: 0.9 },
  { id: 'sky-business', region: 'gb', source: 'Sky News', url: 'https://feeds.skynews.com/feeds/rss/business.xml', weight: 0.9 },
  { id: 'thisismoney', region: 'gb', source: 'This is Money', url: 'https://www.thisismoney.co.uk/money/markets/index.rss', weight: 0.8 },
  { id: 'boe', region: 'gb', source: 'Bank of England', url: 'https://www.bankofengland.co.uk/rss/news', weight: 1.2, topic: 'economy' },
  // Europe
  { id: 'ft-europe', region: 'eu', source: 'Financial Times', url: 'https://www.ft.com/europe?format=rss', weight: 1.1 },
  { id: 'cnbc-europe', region: 'eu', source: 'CNBC', url: 'https://www.cnbc.com/id/19794221/device/rss/rss.html', weight: 1.1 },
  { id: 'irishtimes-business', region: 'eu', source: 'The Irish Times', url: 'https://www.irishtimes.com/arc/outboundfeeds/feed-business/?outputType=xml', weight: 0.8 },
  { id: 'euronews-business', region: 'eu', source: 'Euronews', url: 'https://www.euronews.com/rss?level=vertical&name=business', weight: 0.9 },
  { id: 'dw-business', region: 'eu', source: 'DW', url: 'https://rss.dw.com/rdf/rss-en-bus', weight: 0.9 },
  { id: 'ecb', region: 'eu', source: 'European Central Bank', url: 'https://www.ecb.europa.eu/rss/press.html', weight: 1.2, topic: 'economy' },
  // Asia
  { id: 'cnbc-asia', region: 'asia', source: 'CNBC', url: 'https://www.cnbc.com/id/19832390/device/rss/rss.html', weight: 1.1 },
  { id: 'scmp-business', region: 'asia', source: 'SCMP', url: 'https://www.scmp.com/rss/92/feed', weight: 1 },
  { id: 'scmp-markets', region: 'asia', source: 'SCMP', url: 'https://www.scmp.com/rss/12/feed', weight: 1 },
  { id: 'straitstimes-business', region: 'asia', source: 'The Straits Times', url: 'https://www.straitstimes.com/news/business/rss.xml', weight: 0.9 },
  { id: 'japantoday-business', region: 'asia', source: 'Japan Today', url: 'https://japantoday.com/category/business/feed', weight: 0.8 },
  { id: 'boj', region: 'asia', source: 'Bank of Japan', url: 'https://www.boj.or.jp/en/rss/whatsnew.xml', weight: 1, topic: 'economy' },
  // India
  { id: 'et-markets', region: 'in', source: 'The Economic Times', url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', weight: 1 },
  { id: 'mint-markets', region: 'in', source: 'Mint', url: 'https://www.livemint.com/rss/markets', weight: 1 },
  { id: 'bs-markets', region: 'in', source: 'Business Standard', url: 'https://www.business-standard.com/rss/markets-106.rss', weight: 1 },
  // Canada
  { id: 'globe-business', region: 'ca', source: 'The Globe and Mail', url: 'https://www.theglobeandmail.com/arc/outboundfeeds/rss/category/business/', weight: 1 },
  { id: 'cbc-business', region: 'ca', source: 'CBC', url: 'https://www.cbc.ca/webfeed/rss/rss-business', weight: 1 },
  { id: 'boc', region: 'ca', source: 'Bank of Canada', url: 'https://www.bankofcanada.ca/content_type/press-releases/feed/', weight: 1.2, topic: 'economy' },
  // Australia
  { id: 'abc-business', region: 'au', source: 'ABC News', url: 'https://www.abc.net.au/news/feed/51892/rss.xml', weight: 1 },
  { id: 'smh-business', region: 'au', source: 'The Sydney Morning Herald', url: 'https://www.smh.com.au/rss/business.xml', weight: 1 },
  { id: 'rba', region: 'au', source: 'Reserve Bank of Australia', url: 'https://www.rba.gov.au/rss/rss-cb-media-releases.xml', weight: 1.2, topic: 'economy' },
  // Worldwide (in "World", next to every region's feeds)
  { id: 'bloomberg-markets', region: 'world', source: 'Bloomberg', url: 'https://feeds.bloomberg.com/markets/news.rss', weight: 1.2 },
  { id: 'bloomberg-economics', region: 'world', source: 'Bloomberg', url: 'https://feeds.bloomberg.com/economics/news.rss', weight: 1.2, topic: 'economy' },
  { id: 'cnbc-world', region: 'world', source: 'CNBC', url: 'https://www.cnbc.com/id/100727362/device/rss/rss.html', weight: 1.1 },
  { id: 'investing-world', region: 'world', source: 'Investing.com', url: 'https://www.investing.com/rss/news_287.rss', weight: 1 },
  { id: 'investing-economy', region: 'world', source: 'Investing.com', url: 'https://www.investing.com/rss/news_14.rss', weight: 1, topic: 'economy' },
  { id: 'fxstreet', region: 'world', source: 'FXStreet', url: 'https://www.fxstreet.com/rss/news', weight: 0.8 },
];

/**
 * News regions: their feeds (above), the stock markets whose companies their headlines are
 * tagged with (lib/markets.mjs), and the country of Yahoo's "trending" list to show.
 */
const NEWS_REGIONS = {
  world: { markets: MARKET_ORDER, trending: 'US' },
  us: { markets: [], trending: 'US' },
  gb: { markets: ['GB'], trending: 'GB' },
  eu: { markets: ['DE', 'FR', 'NL', 'IT', 'ES', 'CH', 'SE'], trending: 'DE' },
  asia: { markets: ['JP', 'HK', 'CN', 'KR', 'TW'], trending: 'HK' },
  in: { markets: ['IN'], trending: 'IN' },
  ca: { markets: ['CA'], trending: 'CA' },
  au: { markets: ['AU'], trending: 'AU' },
};

/** The news region a chart symbol trades in: "HSBA.L" ??'gb', "NVDA" ??'us'. */
const SUFFIX_REGION = { L: 'gb', DE: 'eu', F: 'eu', PA: 'eu', AS: 'eu', MI: 'eu', MC: 'eu', SW: 'eu', ST: 'eu', T: 'asia', HK: 'asia', SS: 'asia',
  SZ: 'asia', KS: 'asia', KQ: 'asia', TW: 'asia', TWO: 'asia', NS: 'in', BO: 'in', TO: 'ca', V: 'ca', AX: 'au' };
const symbolRegion = (symbol) => SUFFIX_REGION[/\.([A-Z]+)$/.exec(symbol)?.[1]] || 'us';
const FEEDS_BY_ID = Object.fromEntries(NEWS_FEEDS.map((f) => [f.id, f]));
const FEED_TTL = 60 * 1000;
const feedCache = new Map(); // id -> { t, items, etag, modified, error }

async function fetchFeed(feed) {
  const hit = feedCache.get(feed.id);
  if (hit && Date.now() - hit.t < FEED_TTL) return hit;
  const headers = { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' };
  if (hit?.etag) headers['If-None-Match'] = hit.etag;
  if (hit?.modified) headers['If-Modified-Since'] = hit.modified;
  try {
    const r = await fetch(feed.url, { headers, signal: AbortSignal.timeout(8000) });
    if (r.status === 304 && hit) { hit.t = Date.now(); delete hit.error; return hit; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const entry = { t: Date.now(), items: parseFeed(await r.text(), feed), etag: r.headers.get('etag'), modified: r.headers.get('last-modified') };
    feedCache.set(feed.id, entry);
    return entry;
  } catch (e) {
    // Keep the last good headlines; try again after FEED_TTL.
    const entry = { items: [], ...hit, t: Date.now(), error: e.message };
    feedCache.set(feed.id, entry);
    return entry;
  }
}

// Dollars per unit of each currency, for comparing company sizes across markets.
let fxCache = { t: 0, rates: { ...FX_FALLBACK } };
async function fxRates() {
  if (Date.now() - fxCache.t < 3600 * 1000) return fxCache.rates;
  try {
    const rates = { ...fxCache.rates };
    for (const q of await yahooQuoteBatch(Object.keys(FX_FALLBACK).map((c) => `${c}USD=X`))) {
      if (q.regularMarketPrice > 0) rates[q.symbol.slice(0, 3)] = q.regularMarketPrice;
    }
    fxCache = { t: Date.now(), rates };
  } catch { fxCache.t = Date.now() - 55 * 60 * 1000; } // try again in 5 minutes
  return fxCache.rates;
}

// Company ??country of its US listings (Nasdaq's list), to spot foreign companies' lines abroad.
let usCo = { t: 0, map: null };
async function getUsCountries() {
  try {
    const u = await loadUniverse('us-stocks');
    if (usCo.t !== u.t) usCo = { t: u.t, map: usCountries(u.rows) };
  } catch { /* can't tell; keep every listing */ }
  return usCo.map;
}

// Yahoo's stock screener (POST form), largest companies first.
async function yahooScreenerQuery(query, retry = true) {
  const sess = await getYahooSession();
  const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/screener?lang=en-US&region=US&formatted=false&crumb=${encodeURIComponent(sess.crumb)}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, Cookie: sess.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ size: 250, offset: 0, sortField: 'intradaymarketcap', sortType: 'DESC', quoteType: 'EQUITY', query, userId: '', userIdType: 'guid' }),
    signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooScreenerQuery(query, false); }
  if (!r.ok) throw new Error(`Yahoo screener HTTP ${r.status}`);
  return (await r.json()).finance?.result?.[0]?.quotes || [];
}
const onExchanges = (ex) => (ex.length > 1
  ? { operator: 'or', operands: ex.map((e) => ({ operator: 'eq', operands: ['exchange', e] })) }
  : { operator: 'eq', operands: ['exchange', ex[0]] });

/** A market's largest companies (its own, not foreign companies' lines there), kept for 12 hours. */
const listingCache = new Map(); // market code -> { t, rows }
async function marketListings(code) {
  const hit = listingCache.get(code);
  if (hit && Date.now() - hit.t < 12 * 3600 * 1000) return hit.rows;
  try {
    const [quotes, fx, us] = await Promise.all([yahooScreenerQuery(onExchanges(MARKETS[code].ex)), fxRates(), getUsCountries()]);
    const rows = shapeListings(quotes, code, { fx, us }).slice(0, 200);
    listingCache.set(code, { t: Date.now(), rows });
    return rows;
  } catch {
    const rows = hit?.rows || [];
    listingCache.set(code, { t: Date.now() - 11 * 3600 * 1000, rows }); // try again in an hour
    return rows;
  }
}

/** The company-name matcher for a news region: US companies plus the region's own. Rebuilt every 10 minutes. */
const nameIndexes = new Map(); // region -> { t, index }
async function getNameIndex(region = 'us') {
  const hit = nameIndexes.get(region);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.index;
  let rows = null;
  try { rows = (await loadUniverse('us-stocks')).rows; } catch { /* tag tickers without US company names */ }
  const markets = NEWS_REGIONS[region]?.markets || [];
  const byCode = {};
  await mapLimit(markets, 4, async (code) => { byCode[code] = await marketListings(code); });
  const local = markets.length ? mergeMarkets(byCode, await getUsCountries()) : [];
  const index = rows || local.length ? buildNameIndex(rows || [], { local }) : hit?.index || null;
  nameIndexes.set(region, { t: rows ? Date.now() : Date.now() - 9 * 60 * 1000, index });
  return index;
}

async function yahooTrending(country = 'US') {
  try {
    const j = await yahooGet(`/v1/finance/trending/${country}?count=25`, 5 * 60 * 1000);
    return (j.finance?.result?.[0]?.quotes || []).map((q) => q.symbol).filter(Boolean);
  } catch { return []; }
}

const cryptoBySymbol = Object.fromEntries(Object.entries(CRYPTO).map(([k, v]) => [v.quote, k]));
const sessionChange = (q, fx) => {
  if (!q) return { c: null, session: null, m: null };
  const m = quoteCapUsd(q, fx) || null;
  if (q.marketState === 'PRE' && Number.isFinite(q.preMarketChangePercent)) return { c: q.preMarketChangePercent, session: 'pre', m };
  return { c: Number.isFinite(q.regularMarketChangePercent) ? q.regularMarketChangePercent : null, session: null, m };
};

// The day's move for each ticker (stocks: Yahoo symbols; crypto: "BTC" etc.), reusing the
// screener's quotes when they're fresh. Returns { TICKER: { full, c, session, m (market cap in dollars) } }.
const moveCache = new Map(); // yahoo symbol -> { t, q }
async function tickerMoves(tickers) {
  const fx = await fxRates();
  const yahoo = (s) => CRYPTO[s]?.quote || s;
  const now = Date.now();
  // A fresh screener quote from any market it has scanned, else a recent one of our own.
  const screened = (s) => { for (const c of quoteCaches.values()) if (now - c.t < 120000 && c.map.has(s)) return c.map.get(s); return null; };
  const fresh = (s) => screened(s) || (now - (moveCache.get(s)?.t || 0) < 60000 && moveCache.get(s).q);
  const missing = [...new Set(tickers.map(yahoo))].filter((s) => !fresh(s));
  await mapLimit(chunks(missing, 150), 2, async (batch) => {
    try { for (const q of await yahooQuoteBatch(batch)) { if (moveCache.size > 2000) moveCache.clear(); moveCache.set(q.symbol, { t: Date.now(), q }); } } catch { /* no move data for these */ }
  });
  const out = {};
  for (const s of tickers) out[s] = { full: CRYPTO[s]?.full || `YAHOO:${s}`, ...sessionChange(fresh(yahoo(s)) || moveCache.get(yahoo(s))?.q, fx) };
  return out;
}

async function yahooSymbolNews(symbol) {
  const q = CRYPTO[symbol]?.quote || symbol;
  const params = new URLSearchParams({ q, quotesCount: '0', newsCount: '25', listsCount: '0' });
  const j = await yahooGet(`/v1/finance/search?${params}`, 60000);
  return (j.news || []).filter((n) => n.title && /^https?:\/\//.test(n.link || '') && n.providerPublishTime).map((n) => ({
    title: n.title, link: n.link, t: n.providerPublishTime, source: n.publisher || 'Yahoo Finance', feed: 'yahoo', cats: [],
    tickers: [...new Set([symbol, ...(n.relatedTickers || []).map((s) => cryptoBySymbol[s] || s)])],
  }));
}

/**
 * Ranked stories from a region's feeds ('world': all of them), or (symbol) the latest news about
 * one stock or coin from every feed.
 * { updated, region, symbol, stories, trending, quotes: { TICKER: { full, c, session } }, feeds: { ok, total } }
 */
const newsCache = new Map(); // region -> { t, body }

const replayNewsCache = new Map(); // key -> { t, body }
async function newsReplay(symbol = '', region = 'us', asOf) {
  const asOfMs = asOf * 1000;
  const endD = new Date(asOfMs + 86400 * 1000).toISOString().slice(0, 10);
  const lookbackDays = symbol ? 21 : 7;
  const startD = new Date(asOfMs - lookbackDays * 86400 * 1000).toISOString().slice(0, 10);
  const hourBucket = Math.floor(asOf / 3600);
  const cacheKey = `${symbol}|${region}|${hourBucket}`;
  const hit = replayNewsCache.get(cacheKey);
  if (hit && Date.now() - hit.t < 600000) return hit.body;

  const cleanSym = symbol ? symbol.replace(/^[A-Z]+:/, '').replace(/^US\./, '') : '';
  const q = cleanSym
    ? `${cleanSym} stock after:${startD} before:${endD}`
    : `(stock market OR wall street OR earnings OR fed) after:${startD} before:${endD}`;
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

  const stories = [];
  try {
    const r = await fetch(rssUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (r.ok) {
      const xml = await r.text();
      const itemRe = /<item>([\s\S]*?)<\/item>/gi;
      const pick = (block, tag) => {
        const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\/${tag}>`, 'i').exec(block);
        if (!m) return '';
        return m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
      };
      let m;
      while ((m = itemRe.exec(xml)) !== null) {
        const b = m[1];
        const title = pick(b, 'title');
        const link = pick(b, 'link');
        const pub = pick(b, 'pubDate');
        const src = pick(b, 'source') || 'Google News';
        const t = pub ? Math.floor(Date.parse(pub) / 1000) : 0;
        // Strict zero look-ahead: only headlines published at or before replay date/time
        if (!title || !t || t > asOf) continue;
        stories.push({
          title,
          link,
          source: src,
          feed: 'google-replay',
          t,
          tickers: cleanSym ? [cleanSym] : [],
          summary: '',
        });
      }
    }
  } catch (e) {
    console.warn('newsReplay fetch error:', e.message);
  }

  const index = await getNameIndex(symbol ? symbolRegion(symbol) : region).catch(() => null);
  const replayFeeds = { ...FEEDS_BY_ID, 'google-replay': { id: 'google-replay', name: 'Google News', weight: 1 } };
  let built = buildStories(stories, { now: asOf, index, feeds: replayFeeds, maxAgeH: 24 * 30 });
  built.sort((a, b) => b.t - a.t);
  const body = {
    updated: Date.now(),
    region: symbol ? null : region,
    symbol: symbol || null,
    simulated: true,
    asOf,
    stories: built.slice(0, 120),
    trending: [],
    quotes: {},
    feeds: { ok: 1, total: 1 },
  };
  if (replayNewsCache.size > 60) replayNewsCache.clear(); replayNewsCache.set(cacheKey, { t: Date.now(), body });
  return body;
}

async function news(symbol = '', region = 'us') {
  const hit = !symbol && newsCache.get(region);
  if (hit && Date.now() - hit.t < 20000) return hit.body;
  const feeds = symbol || region === 'world' ? NEWS_FEEDS : NEWS_FEEDS.filter((f) => f.region === region);
  const [entries, index, trendingRaw, own] = await Promise.all([
    Promise.all(feeds.map(fetchFeed)), getNameIndex(symbol ? symbolRegion(symbol) : region),
    symbol ? [] : yahooTrending(NEWS_REGIONS[region].trending), symbol ? yahooSymbolNews(symbol).catch(() => []) : [],
  ]);
  const now = Math.floor(Date.now() / 1000);
  const known = (s) => !!CRYPTO[s] || !!index?.tickers.has(s);
  const trending = trendingRaw.map((s) => cryptoBySymbol[s] || s).filter(known).slice(0, 12);
  const items = [...entries.flatMap((e) => e.items), ...own.map((x) => ({ ...x, tickers: x.tickers.filter((s) => s === symbol || known(s)) }))];
  let stories = buildStories(items, { now, index, feeds: FEEDS_BY_ID, maxAgeH: symbol ? 24 * 7 : 36 });
  if (symbol) stories = stories.filter((s) => s.tickers.includes(symbol));
  stories = stories.slice(0, 400);
  const tickers = [...new Set([...stories.flatMap((s) => s.tickers), ...trending])];
  const quotes = await tickerMoves(tickers);
  const moves = Object.fromEntries(Object.entries(quotes).map(([s, q]) => [s, q.c]));
  const caps = Object.fromEntries(Object.entries(quotes).map(([s, q]) => [s, q.m]));
  stories = rankStories(stories, { now, moves, caps, trending: new Set(trending) });
  if (symbol) stories.sort((a, b) => b.t - a.t);
  stories = stories.slice(0, 200);
  const used = new Set([...stories.flatMap((s) => s.tickers), ...trending]);
  const body = {
    updated: Date.now(),
    region: symbol ? null : region,
    symbol: symbol || null,
    stories,
    trending,
    quotes: Object.fromEntries(Object.entries(quotes).filter(([s]) => used.has(s)).map(([s, { m, ...q }]) => [s, q])),
    feeds: { ok: entries.filter((e) => !e.error).length, total: feeds.length },
  };
  if (!symbol) newsCache.set(region, { t: Date.now(), body });
  return body;
}

// Yahoo's calendar data (the same that powers its earnings and economic calendars).
async function yahooCalendar(entityIdType, includeFields, operands, sortField, sortType, offset = 0, retry = true) {
  const sess = await getYahooSession();
  const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/visualization?lang=en-US&region=US&crumb=${encodeURIComponent(sess.crumb)}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, Cookie: sess.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entityIdType, includeFields, sortField, sortType, offset, size: 250, query: { operator: 'and', operands } }),
    signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooCalendar(entityIdType, includeFields, operands, sortField, sortType, offset, false); }
  if (!r.ok) throw new Error(`Yahoo calendar HTTP ${r.status}`);
  const doc = (await r.json()).finance?.result?.[0]?.documents?.[0];
  if (!doc) return [];
  const cols = doc.columns.map((c) => c.id);
  return doc.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

let fomcCache = { t: 0, events: [] };
async function fomcDecisions() {
  if (Date.now() - fomcCache.t < 24 * 3600 * 1000) return fomcCache.events;
  try {
    const r = await fetch('https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const events = parseFomc(await r.text());
    if (events.length) fomcCache = { t: Date.now(), events };
  } catch { fomcCache.t = Date.now() - 23 * 3600 * 1000; } // try again in an hour
  return fomcCache.events;
}

const ECON_FIELDS = ['econ_release', 'country_code', 'startdatetime', 'period', 'after_release_actual', 'consensus_estimate', 'prior_release_actual', 'originally_reported_actual'];
const EARN_FIELDS = ['ticker', 'companyshortname', 'startdatetime', 'startdatetimetype', 'epsestimate', 'epsactual', 'epssurprisepct', 'intradaymarketcap'];

/** Economic releases for every country Yahoo covers (a few hundred a week), page by page. */
async function econReleases(range) {
  const rows = [];
  for (let offset = 0; offset < 1500; offset += 250) {
    const page = await yahooCalendar('economic_event', ECON_FIELDS, range, 'startdatetime', 'ASC', offset);
    rows.push(...page);
    if (page.length < 250) break;
  }
  return rows;
}

/** Earnings in the stock markets outside the US (lib/markets.mjs), $1B+ companies, kept 15 minutes. */
let intlEarnCache = { t: 0, rows: [], byCode: {} };
async function intlEarnings(range) {
  if (Date.now() - intlEarnCache.t < 15 * 60 * 1000) return intlEarnCache.rows;
  const [fx, us] = await Promise.all([fxRates(), getUsCountries()]);
  const byCode = {};
  let ok = 0;
  await mapLimit(MARKET_ORDER, 4, async (code) => {
    try {
      const rows = await yahooCalendar('sp_earnings', EARN_FIELDS, [...range, onExchanges(MARKETS[code].ex)], 'intradaymarketcap', 'DESC');
      byCode[code] = shapeIntlEarnings(rows, code, { fx, us });
      ok++;
    } catch { byCode[code] = intlEarnCache.byCode[code] || []; }
  });
  const rows = mergeMarkets(byCode, us).map(({ k, ...r }) => r);
  intlEarnCache = { t: ok ? Date.now() : Date.now() - 14 * 60 * 1000, rows, byCode };
  return rows;
}

/**
 * { updated, econ: [...releases for every country and Fed decisions], earnings: [...$1B+ companies
 * in the US and 17 other markets, m in dollars] } for the past two days and the next nine. Each
 * item has c: its country ("EU": the euro area).
 */
let calendarCache = null;

async function tvEconReplay(fromDay, toDay) {
  const url = `https://economic-calendar.tradingview.com/events?from=${fromDay}T00:00:00.000Z&to=${toDay}T23:59:59.000Z&countries=US,CA,EU,GB,JP,CN,AU,DE,FR`;
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Origin: 'https://www.tradingview.com',
        Referer: 'https://www.tradingview.com/',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.result || []).map((ev) => ({
      t: Math.floor(Date.parse(ev.date) / 1000),
      c: String(ev.country || 'US').toUpperCase(),
      name: String(ev.title || '').trim(),
      period: String(ev.period || '').trim(),
      actual: typeof ev.actual === 'number' ? ev.actual : null,
      forecast: typeof ev.forecast === 'number' ? ev.forecast : null,
      prior: typeof ev.previous === 'number' ? ev.previous : null,
      tier: ev.importance === 1 ? 3 : (ev.importance === 0 ? 2 : 1),
    })).filter((e) => Number.isFinite(e.t) && e.name);
  } catch (e) {
    console.warn('tvEconReplay error:', e.message);
    return [];
  }
}

const replayCalendarCache = new Map();
async function calendar(asOf = 0) {
  const isReplay = asOf > 0;
  const nowMs = isReplay ? asOf * 1000 : Date.now();
  const cacheKey = isReplay ? Math.floor(asOf / 3600) : null;
  if (!isReplay && calendarCache && Date.now() - calendarCache.t < 60000) return calendarCache.body;
  if (isReplay) {
    const hit = replayCalendarCache.get(cacheKey);
    if (hit && Date.now() - hit.t < 600000) return hit.body;
  }
  const day = (d) => new Date(nowMs + d * 86400e3).toISOString().slice(0, 10);
  const range = [{ operator: 'gte', operands: ['startdatetime', day(-2)] }, { operator: 'lte', operands: ['startdatetime', day(9)] }];
  const [econ, earn, fomc, list, intl] = await Promise.allSettled([
    econReleases(range),
    yahooCalendar('sp_earnings', EARN_FIELDS, [...range, { operator: 'eq', operands: ['region', 'us'] }], 'intradaymarketcap', 'DESC'),
    fomcDecisions(),
    loadUniverse('us-stocks'),
    intlEarnings(range),
  ]);
  if (econ.status === 'rejected' && earn.status === 'rejected') throw Object.assign(new Error(`Couldn't load the calendar: ${econ.reason?.message}`), { status: 502 });
  const from = nowMs / 1000 - 2 * 86400, to = nowMs / 1000 + 9 * 86400;
  const listed = list.status === 'fulfilled' ? new Set(list.value.rows.map((r) => r.s)) : null;
  const fed = (fomc.value || []).filter((e) => e.t >= from && e.t <= to).map((e) => ({ ...e, c: 'US' }));
  // The Fed's own schedule (with projections and the press conference) replaces Yahoo's line for it.
  const yahooFed = (e) => fomc.value?.length && e.c === 'US' && /fomc|fed funds/i.test(e.name);
  let econRows = [...(econ.value ? shapeEcon(econ.value).filter((e) => !yahooFed(e)) : []), ...fed].sort((a, b) => a.t - b.t);
  if (isReplay && econRows.length < 3) {
    const tvRows = await tvEconReplay(day(-2), day(9));
    if (tvRows.length) econRows = [...tvRows, ...fed].sort((a, b) => a.t - b.t);
  }
  let earnRows = [
    ...(earn.value ? shapeEarnings(earn.value, listed, { minCap: 1e9 }).slice(0, 250).map((e) => ({ ...e, c: 'US' })) : []),
    ...(intl.value || []),
  ].sort((a, b) => a.t - b.t || (b.m || 0) - (a.m || 0));

  // Zero look-ahead: hide Actual / Surprise values for events scheduled after replay timestamp
  if (isReplay) {
    econRows = econRows.map((e) => e.t > asOf ? { ...e, actual: null, act: null, revised: null, rev: null } : e);
    earnRows = earnRows.map((e) => e.t > asOf ? { ...e, actual: null, act: null, epsActual: null, surprise: null, surp: null, pct: null } : e);
  }

  const body = {
    updated: Date.now(),
    simulated: isReplay,
    asOf: isReplay ? asOf : undefined,
    econ: econRows,
    earnings: earnRows,
  };
  if (isReplay) { if (replayCalendarCache.size > 60) replayCalendarCache.clear(); replayCalendarCache.set(cacheKey, { t: Date.now(), body }); }
  else calendarCache = { t: Date.now(), body };
  return body;
}

// ---------------------------------------------------------------------------
// Yahoo live prices: one upstream WebSocket, fanned out to browsers over SSE
// ---------------------------------------------------------------------------

const YAHOO_STREAM_URL = 'wss://streamer.finance.yahoo.com/?version=2';

/** Decodes the protobuf "PricingData" message Yahoo sends (only the fields we use). */
function decodePricing(buf) {
  const f = {};
  let i = 0;
  const varint = () => {
    let r = 0n, shift = 0n, b;
    do { b = buf[i++]; r |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80 && i < buf.length);
    return r;
  };
  const zigzag = (v) => Number((v >> 1n) ^ -(v & 1n));
  while (i < buf.length) {
    const key = Number(varint());
    const field = key >>> 3, wire = key & 7;
    if (wire === 0) f[field] = varint();
    else if (wire === 1) { f[field] = buf.readDoubleLE(i); i += 8; }
    else if (wire === 2) { const len = Number(varint()); f[field] = buf.toString('utf8', i, i + len); i += len; }
    else if (wire === 5) { f[field] = buf.readFloatLE(i); i += 4; }
    else break;
  }
  return {
    s: f[1],                                         // symbol
    p: typeof f[2] === 'number' ? Number(f[2].toPrecision(7)) : NaN, // price (sent as float32)
    t: f[3] != null ? zigzag(f[3]) : Date.now(),     // time, ms
    m: f[7] != null ? Number(f[7]) : 0,              // session: 0 pre, 1 regular, 2 post, 3 extended
    v: f[9] != null ? zigzag(f[9]) : undefined,      // day volume
  };
}

// ---------------------------------------------------------------------------
// Moomoo Cloud WebSocket Streamer (Real-time Quote API)
// ---------------------------------------------------------------------------

class MoomooStreamer {
  constructor() {
    this.ws = null;
    this.refs = new Map();
    this.clients = new Set();
    this.authenticated = false;
    this.retry = 0;
    this.idleTimer = null;
    this.lastError = null;
    this.key = process.env.MOOMOO_API_KEY;
    this.secret = process.env.MOOMOO_API_SECRET;
    this.wsUrl = process.env.MOOMOO_WS_URL || 'wss://webapi-quote.moomoo.com/ws';
  }

  isConfigured() {
    return Boolean(this.key);
  }

  getStatus() {
    return {
      configured: this.isConfigured(),
      connected: this.ws !== null && this.ws.readyState === 1,
      authenticated: this.authenticated,
      readyState: this.ws ? this.ws.readyState : 3,
      wsUrl: this.wsUrl,
      subscribedCount: this.refs.size,
      lastError: this.lastError,
    };
  }

  signPayload(timestampMs, nonce) {
    const raw = `${timestampMs}\n${nonce}\nWEBSOCKET\nws/auth`;
    if (!this.secret) return this.key;

    if (this.secret.includes('BEGIN PRIVATE KEY') || this.secret.includes('BEGIN RSA PRIVATE KEY')) {
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(raw);
      signer.end();
      return signer.sign(this.secret, 'base64');
    }
    return crypto.createHmac('sha256', this.secret).update(raw).digest('base64');
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
    }
    clearTimeout(this.idleTimer);
    if (!this.ws || this.ws.readyState > 1) this.connect();
    else if (fresh.length && this.ws.readyState === 1 && this.authenticated) {
      this.subscribeSymbols(fresh);
    }
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    const gone = [];
    for (const s of client.symbols) {
      const n = (this.refs.get(s) || 1) - 1;
      if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
    }
    if (gone.length && this.ws?.readyState === 1 && this.authenticated) {
      this.unsubscribeSymbols(gone);
    }
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (this.refs.size) return;
        const ws = this.ws;
        this.ws = null;
        this.authenticated = false;
        ws?.close();
      }, 30000);
    }
  }

  formatSymbol(symbol) {
    const s = symbol.trim().toUpperCase();
    return s.includes('.') ? s : `US.${s}`;
  }

  subscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    const codes = symbols.map(s => this.formatSymbol(s));
    this.ws.send(JSON.stringify({
      id: `sub-${Date.now()}`,
      action: 'subscribe',
      quote: codes,
    }));
  }

  unsubscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    const codes = symbols.map(s => this.formatSymbol(s));
    this.ws.send(JSON.stringify({
      id: `unsub-${Date.now()}`,
      action: 'unsubscribe',
      quote: codes,
    }));
  }

  connect() {
    if (!this.isConfigured() || typeof WebSocket === 'undefined') return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      const timestampMs = Date.now();
      const nonce = crypto.randomBytes(16).toString('hex');
      const signature = this.signPayload(timestampMs, nonce);

      // Official Moomoo auth schema
      ws.send(JSON.stringify({
        action: 'auth',
        data: {
          auth_type: 'appkey',
          credential_id: this.key,
          authorization: signature,
          timestamp_ms: timestampMs,
          nonce: nonce,
        },
      }));
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());

        // Handshake ACK: Moomoo returns session_id on success
        if (msg.session_id) {
          this.authenticated = true;
          this.lastError = null;
          console.log(`[Moomoo WS] Authenticated successfully. Session ID: ${msg.session_id}`);
          if (this.refs.size) this.subscribeSymbols([...this.refs.keys()]);
          return;
        }

        // Handle error responses from Moomoo
        if (msg.code !== undefined && msg.code !== 0) {
          this.lastError = msg.message || `Moomoo error code ${msg.code}`;
          console.error('[Moomoo WS] Authentication error:', this.lastError);
          return;
        }

        // Ticker / quote push
        const d = msg.data || msg;
        const rawSymbol = msg.symbol || d.symbol || d.code || '';
        if (rawSymbol) {
          const symbol = rawSymbol.replace(/^US\./, '').toUpperCase();
          const price = Number(d.last_price || d.price || d.cur_price || 0);
          if (price) {
            const tick = {
              s: symbol,
              p: price,
              t: Number(d.data_time_ms || msg.timestamp || d.timestamp || Date.now()),
              m: 1,
              v: Number(d.volume || 0),
            };
            for (const c of this.clients) {
              if (c.symbols.has(symbol)) c.send(tick);
            }
          }
        }
      } catch (err) {
        console.error('[Moomoo WS] Stream parse error:', err.message);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.authenticated = false;
      if (!this.refs.size) return;
      setTimeout(() => {
        if (!this.ws && this.refs.size) this.connect();
      }, Math.min(1000 * 2 ** this.retry++, 30000));
    };

    ws.onerror = (err) => {
      this.lastError = err?.message || 'WebSocket connection error';
    };
  }

  async testConnection(timeoutMs = 4000) {
    if (!this.isConfigured()) {
      return { ok: false, error: 'MOOMOO_API_KEY not configured in .env' };
    }
    if (this.authenticated) {
      return { ok: true, status: 'connected' };
    }
    this.connect();

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.authenticated) return { ok: true, status: 'connected' };
      if (this.lastError) return { ok: false, error: this.lastError };
      await new Promise(r => setTimeout(r, 200));
    }
    return { ok: false, error: this.lastError || 'Gateway connection timed out' };
  }
}

class YahooStreamer {
  constructor() {
    this.ws = null;
    this.refs = new Map();   // symbol -> number of subscribed browsers
    this.clients = new Set();
    this.retry = 0;
    this.idleTimer = null;
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
    }
    clearTimeout(this.idleTimer);
    if (!this.ws) this.connect();
    else if (fresh.length && this.ws.readyState === 1) this.ws.send(JSON.stringify({ subscribe: fresh }));
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    const gone = [];
    for (const s of client.symbols) {
      const n = (this.refs.get(s) || 1) - 1;
      if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
    }
    if (gone.length && this.ws?.readyState === 1) this.ws.send(JSON.stringify({ unsubscribe: gone }));
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (this.refs.size) return;
        const ws = this.ws;
        this.ws = null;
        ws?.close();
      }, 30000);
    }
  }

  /** Opens the stream again (through a newly set proxy); nothing to do if it isn't open. */
  restart() {
    if (!this.ws) return;
    this.retry = 0;
    this.ws.close(); // onclose reconnects while anyone is watching
  }

  connect() {
    if (typeof WebSocket === 'undefined') return; // Node < 22: fall back to polling only
    const ws = new WebSocket(YAHOO_STREAM_URL);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      if (this.refs.size) ws.send(JSON.stringify({ subscribe: [...this.refs.keys()] }));
    };
    ws.onmessage = (ev) => {
      let tick;
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
        if (!msg.message) return;
        tick = decodePricing(Buffer.from(msg.message, 'base64'));
      } catch {
        return;
      }
      if (!tick.s || !Number.isFinite(tick.p)) return;
      for (const c of this.clients) if (c.symbols.has(tick.s)) c.send(tick);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.refs.size) return;
      setTimeout(() => { if (!this.ws && this.refs.size) this.connect(); }, Math.min(1000 * 2 ** this.retry++, 30000));
    };
    ws.onerror = (err) => { this.lastError = err?.message || "WebSocket error"; }; // a close event follows
  }
}

const streamer = new YahooStreamer();
const moomooStreamer = new MoomooStreamer();

class MoomooOAuthStreamer {
  constructor(oauth) {
    this.oauth = oauth;
    this.ws = null;
    this.refs = new Map();
    this.clients = new Set();
    this.authenticated = false;
    this.retry = 0;
    this.idleTimer = null;
    this.refreshTimer = null;
    this.lastError = null;
    this.wsUrl = process.env.MOOMOO_WS_URL || 'wss://webapi-quote.moomoo.com/ws';
  }

  async isConfigured() { return this.oauth.isConfigured(); }

  formatSymbol(symbol) {
    const s = symbol.trim().replace(/^MOOMOO:/i, '').toUpperCase();
    return s.includes('.') ? s : `US.${s}`;
  }

  subscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: `sub-${Date.now()}`, action: 'subscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  unsubscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: `unsub-${Date.now()}`, action: 'unsubscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
    }
    clearTimeout(this.idleTimer);
    if (!this.ws || this.ws.readyState > 1) this.connect();
    else if (fresh.length && this.ws.readyState === 1 && this.authenticated) this.subscribeSymbols(fresh);
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    const gone = [];
    for (const s of client.symbols) {
      const n = (this.refs.get(s) || 1) - 1;
      if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
    }
    if (gone.length && this.ws?.readyState === 1 && this.authenticated) this.unsubscribeSymbols(gone);
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => { if (!this.refs.size) this.disconnect(); }, 30000);
    }
  }

  async connect() {
    if (typeof WebSocket === 'undefined') return;
    if (this._connecting || (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1))) return;
    this._connecting = true;
    let token;
    try {
      token = await this.oauth.getValidAccessToken().catch((e) => { this.lastError = e.message; return null; });
    } finally {
      this._connecting = false;
    }
    if (!token || (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1))) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ action: 'auth', data: { auth_type: 'oauth2', authorization: `Bearer ${token}` } }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
        if (msg.session_id) {
          this.authenticated = true;
          this.lastError = null;
          clearInterval(this.refreshTimer);
          this.refreshTimer = setInterval(async () => {
            if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
            try {
              const t = await this.oauth.getValidAccessToken();
              if (t) this.ws.send(JSON.stringify({ action: 'refresh', data: { auth_type: 'oauth2', authorization: `Bearer ${t}` } }));
            } catch (e) { this.lastError = e.message; }
          }, 5 * 60 * 1000);
          if (this.refs.size) this.subscribeSymbols([...this.refs.keys()]);
          return;
        }
        if (msg.code !== undefined && msg.code !== 0) {
          this.lastError = msg.message || `Moomoo OAuth error ${msg.code}`;
          return;
        }
        const d = msg.data || msg;
        const rawSymbol = msg.symbol || d.symbol || d.code || '';
        if (rawSymbol) {
          const symbol = rawSymbol.replace(/^US\./, '').toUpperCase();
          const fullCode = rawSymbol.toUpperCase();
        /* moomoo-ext-sessions */
              for (const [key, sess] of [['pre_market', 0], ['after_market', 2], ['overnight', 3]]) {
                const x = d[key];
                const xp = Number(x?.price);
                if (!Number.isFinite(xp) || xp <= 0) continue;
                const xt = Number(x.data_time_ms) || Date.now();
                if (Date.now() - xt > 15 * 60 * 1000) continue;
                for (const c of this.clients) {
                  for (const sub of c.symbols) {
                    const norm = sub.replace(/^MOOMOO:/i, '').replace(/^US\./i, '').toUpperCase();
                    if (norm === symbol || sub.toUpperCase() === fullCode) c.send({ p: xp, t: xt, m: sess, v: Number(x.volume || 0), s: sub });
                  }
                }
              }
            const price = Number(d.last_price || d.price || d.cur_price || 0);
        if (price) {
          const baseTick = { p: price, t: Number(d.data_time_ms || msg.timestamp || d.timestamp || Date.now()), m: 1, v: Number(d.volume || 0) };
          for (const c of this.clients) {
            for (const sub of c.symbols) {
              const norm = sub.replace(/^MOOMOO:/i, '').replace(/^US\./i, '').toUpperCase();
              if (norm === symbol || sub.toUpperCase() === fullCode) c.send({ ...baseTick, s: sub });
            }
          }
        }
        }
      } catch (err) { console.error('[Moomoo OAuth WS] parse error:', err.message); }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.refreshTimer);
      this.ws = null;
      this.authenticated = false;
      if (!this.refs.size) return;
      setTimeout(() => { if (!this.ws && this.refs.size) this.connect(); }, Math.min(1000 * 2 ** this.retry++, 30000));
    };
    ws.onerror = (err) => { this.lastError = err?.message || 'WebSocket connection error'; };
  }

  disconnect() {
    clearInterval(this.refreshTimer);
    clearTimeout(this.idleTimer);
    this.authenticated = false;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  async testConnection(timeoutMs = 5000) {
    if (!(await this.isConfigured())) return { ok: false, error: 'Moomoo OAuth not connected' };
    if (this.authenticated) return { ok: true, status: 'connected' };
    await this.connect();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.authenticated) return { ok: true, status: 'connected' };
      if (this.lastError) return { ok: false, error: this.lastError };
      await new Promise(r => setTimeout(r, 200));
    }
    return { ok: false, error: this.lastError || 'OAuth gateway connection timed out' };
  }
}

const moomooOAuth = new MoomooOAuth({ dataDir: process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline') });
const moomooOAuthStreamer = new MoomooOAuthStreamer(moomooOAuth);

const MOOMOO_KTYPE = {
  '1m': 1, '3m': 10, '5m': 6, '10m': 26, '15m': 7, '30m': 8,
  '1h': 9, '2h': 14, '3h': 29, '4h': 15, '1D': 2, '1W': 3, '1M': 4,
};

async function moomooRestGetRaw(pathAndQuery, retries = 3) {
  const token = await moomooOAuth.getValidAccessToken();
  if (!token) throw Object.assign(new Error('Moomoo OAuth not connected'), { status: 401 });
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = await fetch(`https://webapi.moomoo.com${pathAndQuery}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    const json = await r.json().catch(() => null);
    const rateLimited = r.status === 429 || json?.ret_code === -11;
    if (rateLimited && attempt < retries) {
      const retryAfter = Number(r.headers.get('retry-after')) || 1.2;
      await new Promise((res) => setTimeout(res, Math.min(retryAfter * 1000, 4000)));
      continue;
    }
    if (!r.ok || !json || (json.ret_code !== undefined && json.ret_code !== 0)) {
      throw Object.assign(new Error(json?.ret_msg || json?.message || `Moomoo HTTP ${r.status}`), {
        status: r.status === 401 ? 401 : (rateLimited ? 429 : 502),
        retCode: json?.ret_code,
      });
    }
    return json;
  }
}

async function moomooRestGet(pathAndQuery) {
  const json = await moomooRestGetRaw(pathAndQuery);
  return json.data || json;
}

async function moomooSearch(q) {
  const data = await moomooRestGet(`/api/v1.0/quote/search-quote?keyword=${encodeURIComponent(q)}&page_size=15`);
  return (data.items || []).map((x) => ({
    symbol: x.code,
    name: x.name || x.code,
    exchange: x.market || 'US',
    type: x.sec_type || 'Stock',
  }));
}

const moomooHistCache = new Map(); // "code|ktype|ext" -> { t, bars, nextTime, pageToken, hasMore, name }
const MOOMOO_HIST_TTL = 10 * 60 * 1000;
const MOOMOO_TARGET_BARS = 1000;

function moomooParseBars(list, isDaily, tz, nowOff, volPrec = 0) {
  const volDiv = volPrec > 0 ? 10 ** volPrec : 1;
  return (list || []).map((k) => {
    const t = Math.floor(Number(k.time_key) / 1000);
    const shifted = isDaily ? Math.floor((t + offsetAt(tz, t, nowOff)) / DAY) * DAY : t + offsetAt(tz, t, nowOff);
    return {
      time: shifted,
      utcTime: t,
      open: Number(k.open_price ?? k.open),
      high: Number(k.high_price ?? k.high),
      low: Number(k.low_price ?? k.low),
      close: Number(k.close_price ?? k.close),
      volume: Number(k.volume || 0) / volDiv,
    };
  }).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close));
}

function moomooMergeBars(older, newer) {
  const map = new Map();
  for (const b of older) map.set(b.utcTime, b);
  for (const b of newer) map.set(b.utcTime, b);
  return [...map.values()].sort((a, b) => a.time - b.time);
}

async function moomooFetchHistoryPages({ code, ktype, ext, isDaily, tz, nowOff, startNextTime, startPageToken, targetCount, maxPages = 55 }) {
  let collected = [];
  let nextTime = startNextTime || 0;
  let pageToken = startPageToken || '';
  let hasMore = true;

  for (let page = 0; page < maxPages && collected.length < targetCount && hasMore; page++) {
    const qs = new URLSearchParams({ ktype: String(ktype), autype: '1', num: '370', extended_time: String(ext) });
    if (pageToken) qs.set('page_token', pageToken);
    else if (nextTime > 0) qs.set('next_time', String(nextTime));
    else break;

    let json;
    try {
      json = await moomooRestGetRaw(`/api/v1.0/quote/${encodeURIComponent(code)}/history-kline?${qs}`);
    } catch (e) {
      if (collected.length) break;
      throw e;
    }

    const d = json.data || {};
    const list = d.kline_list || [];
    if (!list.length) { hasMore = false; break; }

    const parsed = moomooParseBars(list, isDaily, tz, nowOff, Number(d.volume_precision || 0));
    const prevLen = collected.length;
    collected = moomooMergeBars(parsed, collected);
    if (collected.length === prevLen) { hasMore = false; break; }

    hasMore = json.pagination?.has_more !== false;
    pageToken = json.pagination?.next_page_token || '';
    const earliestMs = Number(list[0]?.time_key || 0);
    nextTime = Number(d.next_time || (earliestMs > 0 ? earliestMs - 1000 : 0));
    if (!pageToken && !nextTime) hasMore = false;
  }

  return { bars: collected, nextTime, pageToken, hasMore };
}

async function moomooChart(symbol, tf = '1D', prepost = false, live = false, targetBars = MOOMOO_TARGET_BARS) {
  const code = symbol.includes('.') ? symbol.toUpperCase() : `US.${symbol.toUpperCase()}`;
  const ktype = MOOMOO_KTYPE[tf] || 2;
  const isDaily = ktype === 2 || ktype === 3 || ktype === 4;
  const ext = prepost && !isDaily ? 1 : 0;
  const tz = code.startsWith('HK.') ? 'Asia/Hong_Kong' : 'America/New_York';
  const nowOff = offsetAt(tz, Math.floor(Date.now() / 1000), code.startsWith('HK.') ? 28800 : -18000);

  const curData = await moomooRestGet(`/api/v1.0/quote/${encodeURIComponent(code)}/cur-kline?num=370&ktype=${ktype}&autype=1&extended_time=${ext}`);
  const curList = curData.kline_list || [];
  let bars = moomooParseBars(curList, isDaily, tz, nowOff, Number(curData.volume_precision || 0));
  /* moomoo-overnight-kline */
if (ext === 1 && code.startsWith('US.')) {
    try {
      const on = await moomooRestGet(`/api/v1.0/quote/${encodeURIComponent(code)}/cur-kline?num=370&ktype=${ktype}&autype=1&extended_time=2`);
      const onBars = moomooParseBars(on.kline_list || [], isDaily, tz, nowOff, Number(on.volume_precision || 0));
      if (onBars.length) bars = moomooMergeBars(bars, onBars);
    } catch (e) {
      console.error("[Moomoo] overnight cur-kline failed:", e.message, e.retCode ?? "");
    }
  }
  const name = curList[0]?.name || code;

  if (!live && bars.length > 0 && bars.length < targetBars) {
    const cacheKey = `${code}|${ktype}|${ext}`;
    const cached = moomooHistCache.get(cacheKey);
    if (cached && Date.now() - cached.t < MOOMOO_HIST_TTL && (cached.bars.length >= targetBars || !cached.hasMore)) {
      bars = moomooMergeBars(cached.bars, bars);
    } else {
      let base = cached && Date.now() - cached.t < MOOMOO_HIST_TTL ? moomooMergeBars(cached.bars, bars) : bars;
      const need = targetBars - base.length;
      if (need > 0 && (!cached || cached.hasMore)) {
        const earliestUtc = base[0]?.utcTime || 0;
        const startNext = (cached && Date.now() - cached.t < MOOMOO_HIST_TTL && cached.nextTime)
          ? cached.nextTime
          : (earliestUtc > 0 ? earliestUtc * 1000 - 1000 : 0);
        const startTok = (cached && Date.now() - cached.t < MOOMOO_HIST_TTL) ? cached.pageToken : '';
        const hist = await moomooFetchHistoryPages({
          code, ktype, ext, isDaily, tz, nowOff,
          startNextTime: startNext,
          startPageToken: startTok,
          targetCount: need,
          maxPages: Math.ceil(need / 300) + 5,
        }).catch(() => ({ bars: [], nextTime: 0, pageToken: '', hasMore: false }));
        base = moomooMergeBars(hist.bars, base);
        if (moomooHistCache.size > 60) moomooHistCache.clear();
        moomooHistCache.set(cacheKey, { t: Date.now(), bars: base, nextTime: hist.nextTime, pageToken: hist.pageToken, hasMore: hist.hasMore, name });
      }
      bars = base;
    }
  }

  const last = bars[bars.length - 1];
  return {
    meta: {
      symbol: code,
      name,
      currency: code.startsWith('HK.') ? 'HKD' : 'USD',
      exchange: code.split('.')[0] || 'US',
      type: 'EQUITY',
      precision: 2,
      price: last?.close ?? null,
      tzOffset: isDaily ? 0 : nowOff,
      sessionOpen: null,
    },
    bars,
  };
}

async function moomooOlder(symbol, tf = '1D', prepost = false, beforeChartSec, count = 1500) {
  const code = symbol.includes('.') ? symbol.toUpperCase() : `US.${symbol.toUpperCase()}`;
  const ktype = MOOMOO_KTYPE[tf] || 2;
  const isDaily = ktype === 2 || ktype === 3 || ktype === 4;
  const ext = prepost && !isDaily ? 1 : 0;
  const tz = code.startsWith('HK.') ? 'Asia/Hong_Kong' : 'America/New_York';
  const nowOff = offsetAt(tz, Math.floor(Date.now() / 1000), code.startsWith('HK.') ? 28800 : -18000);
  const beforeUtc = isDaily ? beforeChartSec : beforeChartSec - offsetAt(tz, beforeChartSec - nowOff, nowOff);
  const hist = await moomooFetchHistoryPages({
    code, ktype, ext, isDaily, tz, nowOff,
    startNextTime: Math.floor(beforeUtc) * 1000 - 1000,
    startPageToken: '',
    targetCount: Math.min(Math.max(count, 370), 5000),
    maxPages: Math.ceil(Math.min(Math.max(count, 370), 5000) / 300) + 2,
  });
  return {
    bars: hist.bars.filter((b) => b.time < beforeChartSec),
    done: !hist.hasMore,
  };
}

function handleMoomooStream(url, req, res) {
  const symbols = new Set((url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().replace(/^US\./i, '').toUpperCase()).filter(Boolean).slice(0, 100));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...CORS });
  res.write('retry: 3000\n\n');
  const client = { symbols, send: (tick) => res.write(`data: ${JSON.stringify(tick)}\n\n`) };
  moomooOAuthStreamer.attach(client);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); moomooOAuthStreamer.detach(client); });
}


onServerProxyChange(() => streamer.restart());

function handleStream(url, req, res) {
  const symbols = new Set((url.searchParams.get('symbols') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100));
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    ...CORS,
  });
  res.write('retry: 3000\n\n');
  let closed = false;
  const safeWrite = (chunk) => { if (!closed && !res.writableEnded) { try { res.write(chunk); } catch {} } };
  const client = { symbols, send: (tick) => safeWrite(`data: ${JSON.stringify(tick)}\n\n`) };
  if (moomooStreamer.isConfigured()) moomooStreamer.attach(client);
  moomooOAuthStreamer.isConfigured().then((ok) => { if (ok && !closed) moomooOAuthStreamer.attach(client); });
  streamer.attach(client);
  const ping = setInterval(() => safeWrite(': ping\n\n'), 20000);
  req.on('close', () => {
    closed = true;
    clearInterval(ping);
    if (moomooStreamer.isConfigured()) moomooStreamer.detach(client);
    moomooOAuthStreamer.detach(client);
    streamer.detach(client);
  });
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// The API carries public market data only, so any site may use it (e.g. a static Tapestry
// on GitHub Pages pointed at this server in its settings).
const CORS = { 'Access-Control-Allow-Origin': '*' };

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store', ...CORS });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// CNN Fear and Greed Index relay & history cache
// ---------------------------------------------------------------------------

let fearGreedCache = null;

function fgRatingOf(score) {
  if (score <= 24) return 'extreme-fear';
  if (score <= 44) return 'fear';
  if (score <= 55) return 'neutral';
  if (score <= 75) return 'greed';
  return 'extreme-greed';
}

async function fetchFearAndGreed() {
  if (fearGreedCache && Date.now() - fearGreedCache.t < 10 * 60 * 1000) return fearGreedCache.data;
  
  const cnnUrls = [
    'https://production.dataviz.cnn.io/index/fearandgreed/graphdata/2020-01-01',
    'https://production.dataviz.cnn.io/index/fearandgreed/graphdata',
  ];
  
  for (const url of cnnUrls) {
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json',
          'Referer': 'https://www.cnn.com/markets/fear-and-greed',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) continue;
      const json = await r.json();
      const fg = json.fear_and_greed || {};
      const hist = json.fear_and_greed_historical?.data || [];
      
      const points = hist
        .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
        .map((p) => {
          const score = Math.round(p.y * 10) / 10;
          return {
            t: Math.floor(p.x / 1000),
            score,
            rating: p.rating ? String(p.rating).toLowerCase().replace(/\s+/g, '-') : fgRatingOf(score),
          };
        })
        .sort((a, b) => a.t - b.t);

      const latestScore = fg.score != null ? Math.round(fg.score * 10) / 10 : (points.length ? points[points.length - 1].score : 50);
      const latestRating = fg.rating ? String(fg.rating).toLowerCase().replace(/\s+/g, '-') : fgRatingOf(latestScore);

      const data = {
        score: latestScore,
        rating: latestRating,
        timestamp: fg.timestamp ? Math.floor(new Date(fg.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000),
        previousClose: fg.previous_close != null ? Math.round(fg.previous_close * 10) / 10 : null,
        previous1Week: fg.previous_1_week != null ? Math.round(fg.previous_1_week * 10) / 10 : null,
        previous1Month: fg.previous_1_month != null ? Math.round(fg.previous_1_month * 10) / 10 : null,
        previous1Year: fg.previous_1_year != null ? Math.round(fg.previous_1_year * 10) / 10 : null,
        historical: points,
      };
      fearGreedCache = { t: Date.now(), data };
      return data;
    } catch {}
  }

  try {
    const r = await fetch('https://raw.githubusercontent.com/whit3rabbit/fear-greed-data/main/fear-greed.csv', {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(12000),
    });
    if (r.ok) {
      const csv = await r.text();
      const lines = csv.trim().split(/\r?\n/).slice(1);
      const points = [];
      for (const line of lines) {
        const [dateStr, scoreStr, ratingStr] = line.split(',');
        const score = parseFloat(scoreStr);
        if (!dateStr || isNaN(score)) continue;
        const t = Math.floor(Date.parse(`${dateStr}T16:00:00Z`) / 1000);
        const rating = ratingStr ? ratingStr.trim().toLowerCase().replace(/\s+/g, '-') : fgRatingOf(score);
        points.push({ t, score: Math.round(score * 10) / 10, rating });
      }
      points.sort((a, b) => a.t - b.t);
      if (points.length) {
        const last = points[points.length - 1];
        const data = {
          score: last.score,
          rating: last.rating,
          timestamp: last.t,
          previousClose: points.length > 1 ? points[points.length - 2].score : null,
          previous1Week: points.length > 5 ? points[points.length - 6].score : null,
          previous1Month: points.length > 21 ? points[points.length - 22].score : null,
          previous1Year: points.length > 250 ? points[points.length - 251].score : null,
          historical: points,
        };
        fearGreedCache = { t: Date.now(), data };
        return data;
      }
    }
  } catch {}

  if (fearGreedCache) return fearGreedCache.data;
  throw new Error('Could not fetch Fear and Greed Index');
}

async function handleApi(url, req, res) {
  const p = url.searchParams;
  try {
  
  
  if (url.pathname === '/api/moomoo-oauth/search') {
    const q = (p.get('q') || '').trim();
    return sendJson(res, 200, q ? await moomooSearch(q) : []);
  }
  if (url.pathname === '/api/moomoo-oauth/chart') {
    const symbol = p.get('symbol');
    if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
    return sendJson(res, 200, await moomooChart(symbol, p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
  }
  if (url.pathname === '/api/moomoo-oauth/older') {
    const symbol = p.get('symbol');
    const before = Number(p.get('before'));
    if (!symbol || !Number.isFinite(before)) return sendJson(res, 400, { error: 'symbol and before required' });
    return sendJson(res, 200, await moomooOlder(symbol, p.get('tf') || '1D', p.get('prepost') === '1', before, Number(p.get('count')) || 1500));
  }
  if (url.pathname === '/api/moomoo-oauth/stream') {
    return handleMoomooStream(url, req, res);
  }

  if (url.pathname === '/api/moomoo-oauth/status') {
    return sendJson(res, 200, await moomooOAuth.getStatus());
  }
  if (url.pathname === '/api/moomoo-oauth/login') {
    const authUrl = await moomooOAuth.createAuthorizeUrl();
    res.writeHead(302, { Location: authUrl });
    return res.end();
  }
  if ((url.pathname === '/api/moomoo-oauth/callback' || url.pathname === '/api/moomoo/oauth/callback')) {
    await moomooOAuth.handleCallback(p.get('code'), p.get('state'));
    moomooOAuthStreamer.disconnect();
    moomooOAuthStreamer.connect();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<script>window.opener?.postMessage({type:"moomoo-oauth-done"},"*");window.close();</script><p>Moomoo OAuth connected. You can close this window.</p>');
  }
  if (url.pathname === '/api/moomoo-oauth/test') {
    return sendJson(res, 200, await moomooOAuthStreamer.testConnection());
  }
  if (url.pathname === '/api/moomoo-oauth/logout' && req.method === 'POST') {
    await moomooOAuth.logout();
    moomooOAuthStreamer.disconnect();
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/ai/providers') {
    return sendPrivate(res, 200, getAvailableProviders());
  }
  if (url.pathname === '/api/ai/chat' && req.method === 'POST') {
    const origin = req.headers.origin;
    const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (origin && expectedHost) {
      let okOrigin = false;
      try { okOrigin = new URL(origin).host.toLowerCase() === expectedHost; } catch {}
      if (!okOrigin) return sendPrivate(res, 403, { error: 'Forbidden origin' });
    }
    try {
      const body = await readJson(req, 131072);
      const out = await chatWithProvider(body);
      return sendPrivate(res, 200, out);
    } catch (e) {
      const status = Number(e?.status) >= 400 && Number(e?.status) < 600 ? Number(e.status) : 500;
      return sendPrivate(res, status, { error: e?.message || 'AI request failed' });
    }
  }

  if (url.pathname === '/api/health') return sendJson(res, 200, { app: 'wickline', version: VERSION, features: ['yahoo', 'stream', 'ai', ...(moomooStreamer.isConfigured() ? ['moomoo-ws'] : []), 'universe', 'screener', 'stock-screener', 'news', 'calendar', 'cryptocap', ...(history ? ['history'] : [])] });
  if (url.pathname === '/api/test/connection') {
    const testResult = await moomooStreamer.testConnection();
    return sendJson(res, 200, {
      ok: true,
      app: 'wickline',
      version: VERSION,
      timestamp: Date.now(),
      moomoo: {
        configured: moomooStreamer.isConfigured(),
        connected: moomooStreamer.ws !== null && moomooStreamer.ws.readyState === 1,
        authenticated: moomooStreamer.authenticated,
        status: testResult.ok ? 'connected' : 'error',
        message: testResult.ok
          ? 'Connected and authenticated with Moomoo Quote Gateway'
          : testResult.error,
      },
      fallback: {
        provider: 'yahoo',
        status: 'ready',
      },
    });
  }
  if (url.pathname.startsWith('/api/history/')) return handleHistory(url, req, res);
  if (url.pathname === '/api/yahoo/stream') return handleStream(url, req, res);
    const u = /^\/api\/universe\/(us-stocks|us-etfs)$/.exec(url.pathname);
    if (u) {
      const body = await universe(u[1]);
      res.writeHead(200, {
        'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'public, max-age=300', Vary: 'Accept-Encoding', ...CORS,
      });
      return res.end(body);
    }
    if (url.pathname === '/api/yahoo/chart') {
    const symbol = p.get('symbol');
    if (symbol && symbol.startsWith('MOOMOO:')) return sendJson(res, 200, await moomooChart(symbol.slice(7), p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
      if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
      return sendJson(res, 200, await yahooChart(symbol, p.get('tf') || '1D', p.get('live') === '1', p.get('prepost') === '1'));
    }
    if (url.pathname === '/api/yahoo/quotes') {
      const symbols = (p.get('symbols') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
      const asOf = Number(p.get('asOf') || 0);
      if (asOf > 0) {
        return sendJson(res, 200, await yahooReplayQuotes(symbols, asOf));
      }
      return sendJson(res, 200, await yahooQuotes(symbols));
    }
    if (url.pathname === '/api/screener') {
      const market = p.get('market') || 'us';
      if (!isScreenerMarket(market)) return sendJson(res, 400, { error: 'Unknown market' });
      const asOf = Number(p.get('asOf')) || 0;
      const body = asOf > 0 ? await screenerReplay(market, asOf) : await screener(market);
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
      return res.end(body);
    }
    // The heatmap's other markets (lib/heatmap-markets.mjs): crypto and stock markets outside the US.
    if (url.pathname === '/api/heatmap') {
      const market = p.get('market') || '';
      if (!Object.hasOwn(HEATMAP_MARKETS, market)) return sendJson(res, 400, { error: 'Unknown market' });
      const body = await heatmapMarket(market, { getYahooSession, getUsCountries });
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
      return res.end(body);
    }
    // Option chains (lib/options.mjs): Yahoo for US stocks and ETFs, Deribit for BTC and ETH.
    if (url.pathname === '/api/options') {
      const q = optionsQuery(p.get('symbol'), p.get('expiry'));
      if (q.error) return sendJson(res, 400, { error: q.error });
      const body = await optionsBody(q, { getYahooSession }); // gzipped JSON, cached per fetched chain
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
      return res.end(body);
    }
    if (url.pathname === '/api/news') {
      const symbol = (p.get('symbol') || '').trim().toUpperCase();
      const region = p.get('region') || 'us';
      if (symbol && !/^[A-Z0-9.\-^=]{1,12}$/.test(symbol)) return sendJson(res, 400, { error: 'bad symbol' });
      if (!Object.hasOwn(NEWS_REGIONS, region)) return sendJson(res, 400, { error: 'bad region' });
      return sendJson(res, 200, await (Number(p.get('asOf')) > 0 ? newsReplay(symbol, region, Number(p.get('asOf'))) : news(symbol, region)));
    }
    if (url.pathname === '/api/calendar') return sendJson(res, 200, await calendar(Number(p.get('asOf')) || 0));
    if (url.pathname === '/api/fearandgreed') return sendJson(res, 200, await fetchFearAndGreed());
    if (url.pathname === '/api/cryptocap') {
      const id = (p.get('id') || '').toUpperCase();
      return sendJson(res, 200, { id, bars: await cryptocap.series(id) });
    }
    if (url.pathname.startsWith('/api/community/')) {
      const rel = url.pathname.slice('/api/community/'.length);
      if (!isCommunityPath(rel)) return sendJson(res, 404, { error: 'Not found' });
      const { body } = await communityFile(rel);
      res.writeHead(200, {
        // Script code is served as plain text: the app runs it only in its sandboxed worker.
        'Content-Type': rel.endsWith('.json') ? MIME['.json'] : 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...CORS,
      });
      return res.end(body);
    }
    if (url.pathname === '/api/yahoo/screener') {
      return sendJson(res, 200, await yahooScreener(p.get('id') || 'most_actives'));
    }
    if (url.pathname === '/api/yahoo/search') {
      const q = (p.get('q') || '').trim();
      return sendJson(res, 200, q ? await yahooSearch(q) : []);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) return sendJson(res, e.status || 502, { error: e.message || String(e) });
  }
}

async function serveFile(filePath, res, headOnly = false) {
  try {
    const s = await stat(filePath);
    if (!s.isFile()) throw new Error('not a file');
    const body = headOnly ? null : await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      // The worker that runs user and community scripts may load only the app's own modules and
      // can't reach the network at all (no fetch, WebSocket or imports from other sites).
      ...(path.basename(filePath) === 'script-worker.js' ? { 'Content-Security-Policy': SCRIPT_WORKER_CSP } : {}),
      ...(path.extname(filePath).toLowerCase() === '.html' ? { 'Content-Security-Policy': PAGE_CSP } : {}),
    });
    res.end(headOnly ? undefined : body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end(headOnly ? undefined : 'Not found');
  }
}

// Nothing a request does may stop the server: in the desktop app it runs inside the app itself.
async function handleRequest(req, res) {
  try {
    await routeRequest(req, res);
  } catch {
    try {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.destroy();
    } catch { /* the connection is already gone */ }
  }
}

async function routeRequest(req, res) {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return sendJson(res, 400, { error: 'Bad request' }); }
  const allowedPost = req.method === 'POST' && (url.pathname.startsWith('/api/history/') || url.pathname === '/api/moomoo-oauth/logout' || url.pathname === '/api/ai/chat');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !allowedPost) { res.writeHead(405); return res.end(); }
  if (url.pathname.startsWith('/api/')) return handleApi(url, req, res);

  let rel;
  try { rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); } catch { return sendJson(res, 400, { error: 'Bad path' }); }
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  return serveFile(filePath, res, req.method === 'HEAD');
}

/**
 * Starts the server (also used by the desktop app). Resolves with the port it listens on.
 * dataDir: where downloaded history is kept (none: no downloaded history).
 */
export function startServer({ port = PORT, host = HOST, dataDir = null } = {}) {
  if (dataDir && !cryptocap.file) cryptocap = new CryptocapStore({ dir: dataDir });
  if (dataDir && !history) history = new History({ dir: dataDir, sources: { yahoo: { first: async () => null, month: null } } });
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}

// `npm start` / `node server.mjs`
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const proxy = envProxy();
  if (proxy.error) console.warn(`Ignoring the proxy "${proxy.text}": ${proxy.error}`);
  if (proxy.url) {
    await setServerProxy(proxy.url);
    console.log(`Connecting through the proxy ${proxy.url.replace(/\/\/[^@/]*@/, '//')}`);
  }
  const { port } = await startServer({ dataDir: process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline') });
  console.log(`Tapestry running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}`);
}
