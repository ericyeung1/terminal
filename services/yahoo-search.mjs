export function createYahooSearch({ yahooGet, metalFutures }) {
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

  return { yahooSearch };
}
