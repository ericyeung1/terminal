export function createDebugRoutes({ logger, sendJson }) {
  const startedAt = new Date().toISOString();
  const services = [
    'moomoo-oauth-routes',
    'system-routes',
    'universe-routes',
    'market-data-routes',
    'screener-heatmap-routes',
    'options-routes',
    'news-calendar-routes',
    'cryptocap-routes',
    'yahoo-tools-routes',
  ];

  logger.info({ component: 'wickline', message: 'service modules loaded', services, startedAt });

  return function handleDebug(url, res) {
    if (url.pathname !== '/api/debug/routes') return false;
    sendJson(res, 200, {
      startedAt,
      services,
      routes: [
        '/api/health',
        '/api/test/connection',
        '/api/history/*',
        '/api/yahoo/stream',
        '/api/universe/us-stocks',
        '/api/universe/us-etfs',
        '/api/yahoo/chart',
        '/api/yahoo/quotes',
        '/api/screener',
        '/api/heatmap',
        '/api/options',
        '/api/news',
        '/api/calendar',
        '/api/fearandgreed',
        '/api/cryptocap',
        '/api/yahoo/screener',
        '/api/yahoo/search',
        '/api/moomoo-oauth/*',
        '/api/moomoo/oauth/callback',
      ],
    });
    return true;
  };
}
