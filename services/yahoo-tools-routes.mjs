export function createYahooToolsRoutes({ yahooScreener, yahooSearch, sendJson }) {
  return async function handleYahooTools(url, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/yahoo/screener') {
      return sendJson(res, 200, await yahooScreener(p.get('id') || 'most_actives'));
    }

    if (url.pathname === '/api/yahoo/search') {
      const q = (p.get('q') || '').trim();
      return sendJson(res, 200, q ? await yahooSearch(q) : []);
    }

    return false;
  };
}
