export function createTechnicals({ TECH_TTL, technicals, mapLimit, chunks, YAHOO_HOSTS, UA }) {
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

  return { techCache, refreshTechnicals };
}
