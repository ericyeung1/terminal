export function createYahooScreener({ yahooGet, yahooQuotes }) {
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

  return { yahooScreener };
}
