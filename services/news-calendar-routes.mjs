export function createNewsCalendarRoutes({
  newsRegionsService,
  newsReplayService,
  newsService,
  calendarService,
  fetchFearAndGreed,
  sendJson,
}) {
  return async function handleNewsCalendar(url, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/news') {
      const symbol = (p.get('symbol') || '').trim().toUpperCase();
      const region = p.get('region') || 'us';
      if (symbol && !/^[A-Z0-9.\-^=]{1,12}$/.test(symbol)) return sendJson(res, 400, { error: 'bad symbol' });
      if (!Object.hasOwn(newsRegionsService, region)) return sendJson(res, 400, { error: 'bad region' });
      return sendJson(res, 200, await (Number(p.get('asOf')) > 0 ? newsReplayService(symbol, region, Number(p.get('asOf'))) : newsService(symbol, region)));
    }

    if (url.pathname === '/api/calendar') return sendJson(res, 200, await calendarService(Number(p.get('asOf')) || 0));
    if (url.pathname === '/api/fearandgreed') return sendJson(res, 200, await fetchFearAndGreed());
    return false;
  };
}
