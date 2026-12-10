export function createMarketListings({ MARKETS, shapeListings, yahooScreenerQuery, fxRates, getUsCountries, onExchanges }) {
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

  return { marketListings };
}
