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
      if (symbol && !/^[A-Z0-9.\-^=]{1,12}$/.test(symbol)) { sendJson(res, 400, { error: 'bad symbol' }); return true; }
      if (!Object.hasOwn(newsRegionsService, region)) { sendJson(res, 400, { error: 'bad region' }); return true; }
      sendJson(res, 200, await (Number(p.get('asOf')) > 0 ? newsReplayService(symbol, region, Number(p.get('asOf'))) : newsService(symbol, region)));
      return true;
    }

    if (url.pathname === '/api/calendar') { sendJson(res, 200, await calendarService(Number(p.get('asOf')) || 0)); return true; }
    if (url.pathname === '/api/fearandgreed') { sendJson(res, 200, await fetchFearAndGreed()); return true; }
    return false;
  };
}
