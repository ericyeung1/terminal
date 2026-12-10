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
        sendJson(res, 200, await moomooChart(symbol.slice(7), p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
        return true;
      }
      if (!symbol) { sendJson(res, 400, { error: 'symbol required' }); return true; }
      sendJson(res, 200, await yahooChart(symbol, p.get('tf') || '1D', p.get('live') === '1', p.get('prepost') === '1'));
      return true;
    }

    if (url.pathname === '/api/yahoo/quotes') {
      const symbols = (p.get('symbols') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
      const asOf = Number(p.get('asOf') || 0);
      if (asOf > 0) {
        sendJson(res, 200, await yahooReplayQuotes(symbols, asOf));
        return true;
      }
      sendJson(res, 200, await yahooQuotes(symbols));
      return true;
    }

    return false;
  };
}
