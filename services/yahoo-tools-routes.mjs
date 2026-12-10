export function createYahooToolsRoutes({ yahooScreener, yahooSearch, sendJson }) {
  return async function handleYahooTools(url, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/yahoo/screener') {
      sendJson(res, 200, await yahooScreener(p.get('id') || 'most_actives'));
      return true;
    }

    if (url.pathname === '/api/yahoo/search') {
      const q = (p.get('q') || '').trim();
      sendJson(res, 200, q ? await yahooSearch(q) : []);
      return true;
    }

    return false;
  };
}
