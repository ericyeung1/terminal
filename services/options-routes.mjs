export function createOptionsRoutes({ optionsQuery, optionsBody, getYahooSession, MIME, CORS, sendJson }) {
  return async function handleOptions(url, res) {
    if (url.pathname !== '/api/options') return false;
    const p = url.searchParams;
    const q = optionsQuery(p.get('symbol'), p.get('expiry'));
    if (q.error) { sendJson(res, 400, { error: q.error }); return true; }
    const body = await optionsBody(q, { getYahooSession }); // gzipped JSON, cached per fetched chain
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store', ...CORS });
    res.end(body);
    return true;
  };
}
