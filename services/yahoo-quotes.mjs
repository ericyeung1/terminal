import MemoryCache from '../cache/memory-cache.mjs';

export function createYahooQuotes({ yahooGet }) {
  const _replayQuoteBarCache = new MemoryCache({ namespace: 'replayQuoteBar', defaultTtlMs: 600_000, limit: Infinity });
  async function yahooReplayQuotes(symbols, asOf) {
    const out = {};
    const now = Date.now();
    const toYahooSym = (raw) => {
      let s = String(raw || '').trim();
      if (s.includes(':')) s = s.split(':').pop();
      if (/^[A-Z0-9]+USDT$/i.test(s)) return s.replace(/USDT$/i, '-USD');
      if (/^[A-Z0-9]+USD$/i.test(s) && !s.includes('-') && s.length >= 6) return s.replace(/USD$/i, '-USD');
      return s;
    };
    await Promise.all(symbols.map(async (rawSym) => {
      const ySym = toYahooSym(rawSym);
      if (!ySym) return;
      let entry = _replayQuoteBarCache.get(ySym);
      if (!entry) {
        try {
          const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?range=5y&interval=1d`;
          const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } });
          if (r.ok) {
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
            _replayQuoteBarCache.set(ySym, entry);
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

  const _yqChartCache = new MemoryCache({ namespace: 'yqChart', defaultTtlMs: 15_000, limit: Infinity });
  async function yahooQuotes(symbols) {
    const now = Date.now();
    const out = [];
    await Promise.all(symbols.map(async (sym) => {
      let cached = _yqChartCache.get(sym);
      if (!cached) {
        try {
          const j = await yahooGet(`/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=5m&includePrePost=true`, 15000);
          const r = j?.chart?.result?.[0];
          if (!r) return;
          const m = r.meta || {};
          const price = m.regularMarketPrice;
          const prev = m.chartPreviousClose ?? m.previousClose ?? null;
          const changeAbs = (Number.isFinite(price) && Number.isFinite(prev)) ? (price - prev) : null;
          const change = (Number.isFinite(price) && prev) ? ((price - prev) / prev) * 100 : null;
          const ts = r.timestamp || [];
          const closes = r.indicators?.quote?.[0]?.close || [];
          const rthStart = m.currentTradingPeriod?.regular?.start || 0;
          const rthEnd = m.currentTradingPeriod?.regular?.end || 0;
          const nowSec = Math.floor(now / 1000);
          const inRthWindow = rthStart > 0 && rthEnd > 0 && nowSec >= rthStart && nowSec < rthEnd;
          const isEquityLike = !/^[\^]|[=](X|F)$/i.test(String(m.symbol || sym));
          let extPrice = null, extChange = null, extChangeAbs = null, extSession = null;
          if (isEquityLike && !inRthWindow) {
            for (let i = ts.length - 1; i >= 0; i--) {
              const c = closes[i];
              if (!Number.isFinite(c)) continue;
              const t = ts[i];
              if ((rthEnd && t >= rthEnd) || (rthStart && t < rthStart)) {
                if (Number.isFinite(price) && Math.abs(c - price) >= 1e-6) {
                  extPrice = c;
                  extSession = (rthEnd && t >= rthEnd) ? 'post' : 'pre';
                  if (price > 0) {
                    extChangeAbs = extPrice - price;
                    extChange = (extChangeAbs / price) * 100;
                  }
                }
                break;
              }
              break;
            }
          }
          const q = {
            symbol: m.symbol || sym,
            name: m.shortName || m.longName || sym,
            price,
            prevClose: prev,
            change,
            changeAbs,
            extPrice,
            extChange,
            extChangeAbs,
            extSession,
            volume: Number.isFinite(m.regularMarketVolume) ? m.regularMarketVolume : null,
            precision: Number.isInteger(m.priceHint) ? m.priceHint : 2,
            exchange: m.fullExchangeName || m.exchangeName || '',
          };
          if (Number.isFinite(q.price)) {
            cached = { ts: now, rthStart, rthEnd, q };
            _yqChartCache.set(sym, cached);
          }
        } catch {}
      }
      if (cached?.q) {
        const nowSec = Math.floor(now / 1000);
        const cachedInRth = cached.rthStart > 0 && cached.rthEnd > 0 && nowSec >= cached.rthStart && nowSec < cached.rthEnd;
        out.push(cachedInRth && cached.q.extPrice != null
          ? { ...cached.q, extPrice: null, extChange: null, extChangeAbs: null, extSession: null }
          : cached.q);
      }
    }));
    return out;
  }

  return { yahooQuotes, yahooReplayQuotes };
}
