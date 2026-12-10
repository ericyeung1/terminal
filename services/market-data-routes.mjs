export function createMarketDataRoutes({
  moomooChart,
  yahooChart,
  yahooQuotes,
  yahooReplayQuotes,
  sendJson,
}) {
  return async function handleMarketData(url, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/yahoo/chart') {
      const symbol = p.get('symbol');
      if (symbol && symbol.startsWith('MOOMOO:')) {
        return sendJson(res, 200, await moomooChart(symbol.slice(7), p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
      }
      if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
      return sendJson(res, 200, await yahooChart(symbol, p.get('tf') || '1D', p.get('live') === '1', p.get('prepost') === '1'));
    }

    if (url.pathname === '/api/yahoo/quotes') {
      const symbols = (p.get('symbols') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
      const asOf = Number(p.get('asOf') || 0);
      if (asOf > 0) {
        return sendJson(res, 200, await yahooReplayQuotes(symbols, asOf));
      }
      return sendJson(res, 200, await yahooQuotes(symbols));
    }

    return false;
  };
}
