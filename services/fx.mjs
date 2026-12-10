export function createFxRates({ FX_FALLBACK, yahooQuoteBatch }) {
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

  return { fxRates };
}
