export function createScreenerHeatmapRoutes({
  isScreenerMarketService,
  screenerReplayService,
  screenerService,
  HEATMAP_MARKETS,
  heatmapMarket,
  getYahooSession,
  getUsCountries,
  MIME,
  CORS,
  sendJson,
}) {
  return async function handleScreenerHeatmap(url, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/screener') {
      const market = p.get('market') || 'us';
      if (!isScreenerMarketService(market)) { sendJson(res, 400, { error: 'Unknown market' }); return true; }
      const asOf = Number(p.get('asOf')) || 0;
      const body = asOf > 0 ? await screenerReplayService(market, asOf) : await screenerService(market);
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
      res.end(body);
      return true;
    }

    // The heatmap's other markets (lib/heatmap-markets.mjs): crypto and stock markets outside the US.
    if (url.pathname === '/api/heatmap') {
      const market = p.get('market') || '';
      if (!Object.hasOwn(HEATMAP_MARKETS, market)) { sendJson(res, 400, { error: 'Unknown market' }); return true; }
      const body = await heatmapMarket(market, { getYahooSession, getUsCountries });
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
      res.end(body);
      return true;
    }

    return false;
  };
}
