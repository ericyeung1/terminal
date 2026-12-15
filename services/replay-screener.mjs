import MemoryCache from '../cache/memory-cache.mjs';
import { gzipSync } from 'node:zlib';

export function createReplayScreener({
  YAHOO_HOSTS,
  UA,
  loadUniverse,
  marketStocks,
  getYahooSession,
  getUsCountries,
  fxRates,
  mapLimit,
  technicals,
  buildRow,
  insights,
}) {
  const REPLAY_BARS_TTL = 2 * 3600 * 1000;
  const replayBarsCache = new MemoryCache({ namespace: 'replayBars', defaultTtlMs: REPLAY_BARS_TTL, limit: Infinity }); // symbol -> { t, bars: [{t,o,h,l,c,v}] }
  const REPLAY_SCREENER_SIZE = 250;

  async function fetchDailyBars5y(sym) {
    const hit = replayBarsCache.get(sym);
    if (hit) return hit.bars;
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
        replayBarsCache.set(sym, { t: Date.now(), bars });
        return bars;
      } catch { /* try next host */ }
    }
    return [];
  }

  const replayScreenerCache = new MemoryCache({ namespace: 'replayScreener', defaultTtlMs: 300000, limit: Infinity }); // "market:YYYY-MM-DD" -> { t, body }
  async function screenerReplay(market = 'us', asOf) {
    const dayKey = `${market}:${new Date(asOf * 1000).toISOString().slice(0, 10)}`;
    const hit = replayScreenerCache.get(dayKey);
    if (hit) return hit.body;

    let top, money = {};
    if (market === 'us') {
      const { rows: all } = await loadUniverse('us-stocks');
      const ranked = all.filter((r) => r.m > 0 && r.p > 0).sort((a, b) => b.m - a.m);
      top = (ranked.length ? ranked : all).slice(0, REPLAY_SCREENER_SIZE);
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
    replayScreenerCache.set(dayKey, { t: Date.now(), body });
    return body;
  }

  return { screenerReplay };
}
