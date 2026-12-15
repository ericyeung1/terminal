import MemoryCache from '../cache/memory-cache.mjs';

export function createScreener({
  UA,
  YAHOO_HOSTS,
  yahooQuoteBatch,
  chunks,
  mapLimit,
  getYahooSession,
  getUsCountries,
  loadUniverse,
  fxRates,
  marketStocks,
  technicals,
  buildRow,
  insights,
  HEATMAP_MARKETS,
  quoteCaches,
  gzipSync,
}) {
  const SCREENER_SIZE = 3000; // stocks covered, largest by market cap
  const TECH_SIZE = 1500; // how many of them get the trend metrics
  const TECH_TTL = 6 * 3600 * 1000;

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
            techCache.set(x.symbol, { t: Date.now(), tech: technicals(closes) });
          }
          return;
        } catch { /* try the other host */ }
      }
    }).finally(() => { techJobs.delete(market); }));
  }

  const isScreenerMarket = (m) => m === 'us' || (Object.hasOwn(HEATMAP_MARKETS, m) && m !== 'crypto');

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

  const screenerCache = new MemoryCache({ namespace: 'screener', defaultTtlMs: 30000, limit: Infinity }); // market -> { t, body }
  async function screener(market = 'us') {
    const hit = screenerCache.get(market);
    if (hit) return hit.body;
    let top, money = {}, usedSnapshotOrder = false;
    if (market === 'us') {
      const { rows: all } = await loadUniverse('us-stocks');
      const ranked = all.filter((r) => r.m > 0 && r.p > 0).sort((a, b) => b.m - a.m);
      usedSnapshotOrder = !ranked.length;
      top = (ranked.length ? ranked : all).slice(0, SCREENER_SIZE);
    } else {
      const list = await marketStocks(market, { getYahooSession, getUsCountries });
      top = list.rows;
      money = { cur: list.cur, capCur: list.capCur, fx: (await fxRates())[list.capCur] ?? null };
    }
    const symbols = top.map((r) => r.s);
    refreshTechnicals(market, symbols.slice(0, TECH_SIZE));
    const quotes = await screenerQuotes(market, symbols);
    const now = Date.now() / 1000;
    const rows = top.map((b) => {
      const row = buildRow(b, quotes.map.get(b.s), techCache.get(b.s)?.tech, now);
      if (market !== 'us' && b.n) row.n = b.n;
      return row;
    });
    if (usedSnapshotOrder) {
      rows.sort((a, b) => (b.m || 0) - (a.m || 0));
    }
    const info = insights(rows);
    for (const r of rows) { delete r.sma50; delete r.sma200; delete r.hi52; delete r.lo52; delete r.hi20; delete r.lo20; }
    const techTotal = Math.min(TECH_SIZE, symbols.length);
    const body = gzipSync(JSON.stringify({
      updated: Date.now(),
      market,
      ...money,
      limited: !quotes.ok,
      tech: { done: symbols.slice(0, techTotal).filter((sym) => techCache.has(sym)).length, total: techTotal },
      insights: info,
      rows,
    }));
    screenerCache.set(market, { t: Date.now(), body });
    return body;
  }

  return { screener, screenerReplay, isScreenerMarket };
}
