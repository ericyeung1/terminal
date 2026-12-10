export function createScreenerQuotes({ yahooQuoteBatch, chunks, mapLimit }) {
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

  return { quoteCaches, screenerQuotes };
}
