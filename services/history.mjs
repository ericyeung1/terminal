// ---------------------------------------------------------------------------
// Downloaded history (lib/history.mjs): older bars than a chart's first load, kept on this computer.
// Yahoo's intraday history is short (1-minute bars for 30 days, 5- to 30-minute ones for 60, hourly
// for two years), so what charts load is kept, and opening a 1-minute chart fetches all 30 days.
// US stocks with the user's Alpaca key: 1-minute bars since 2016. Crypto: Binance's archive.
// ---------------------------------------------------------------------------
import { parseTf, yahooPlan, basePlan, aggregateSessions, sessionStart } from '../public/js/timeframes.js';
import { chartBucketUtc, yahooChart, DAY, normalizeChart } from './yahoo-chart.mjs';
import { yahooGet } from '../providers/yahoo.mjs';
import { History } from '../lib/history.mjs';
import { CryptocapStore } from '../lib/cryptocap.mjs';
import { monthOf } from '../lib/history-store.mjs';
import { alpacaSymbol, alpacaBars, inUsSession, isBinanceProvider } from '../lib/history-sources.mjs';
import { offsetAt } from '../lib/tz.mjs';
import { trustedRequest, readJson, sendPrivate } from '../http/request-context.mjs';

let history = null;
// Crypto market cap and dominance (lib/cryptocap.mjs), kept next to the history when there is a data folder.
let cryptocap = new CryptocapStore();
const yahooInfo = new Map(); // symbol -> { tz, off, sessionOpen, type, currency } from its last chart
const recorded = new Map(); // series -> when a live answer was last kept

/** Keeps a Yahoo chart answer's bars (not the one still forming), in UTC, in the history store. */
export function noteYahoo(symbol, cfg, prepost, out, live) {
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
  backfilled.set(id, Date.now());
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
  const provenance = {
    source: alp ? 'alpaca' : 'yahoo',
    adjustments: 'split',
    ...(alpError ? { fallbackFrom: 'alpaca', fallbackUsed: true } : { fallbackUsed: false }),
  };
  if (forward) {
    bars = bars.filter((b) => b.time >= from).slice(0, count);
    if (r.more && t.sec > 60 && bars.length > 1) bars.pop(); // the last group may be cut: it comes whole with the next window
    return { bars, more: r.more, ask: r.ask, ...provenance, hint, ...(r.error && { error: r.error, errorCode: r.errorCode }) };
  }
  bars = bars.filter((b) => b.time < before);
  if (from == null && bars.length > count) bars = bars.slice(bars.length - count);
  return { bars, done: r.done, ask: r.ask, ...provenance, hint, ...(r.error && { error: r.error, errorCode: r.errorCode }) };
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
 * History requests come only from Wickline's own page: they carry X-Wickline (which a page on another
 * site can't send without a preflight this server refuses), any Origin is this server's, and the Host
 * is an address or localhost, never a name (a DNS-rebinding page can't pretend to be this server).
 */
export async function handleHistory(url, req, res) {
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

export async function cryptocapSeries(id) {
  return cryptocap.series(id);
}

export function historyEnabled() {
  return !!history;
}

export function ensureHistory(dataDir) {
  if (dataDir && !history) history = new History({ dir: dataDir, sources: { yahoo: { first: async () => null, month: null } } });
}

export function ensureCryptocap(dataDir) {
  if (dataDir && !cryptocap.file) cryptocap = new CryptocapStore({ dir: dataDir });
}
