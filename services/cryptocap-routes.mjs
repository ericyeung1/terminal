export function createCryptocapRoutes({ cryptocapSeries, sendJson }) {
  return async function handleCryptocap(url, res) {
    if (url.pathname !== '/api/cryptocap') return false;
    const id = (url.searchParams.get('id') || '').toUpperCase();
    sendJson(res, 200, { id, bars: await cryptocapSeries(id) });
    return true;
  };
}
