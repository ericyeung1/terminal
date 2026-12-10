export function createUniverseRoutes({ universe, MIME, CORS }) {
  return async function handleUniverse(url, res) {
    const u = /^\/api\/universe\/(us-stocks|us-etfs)$/.exec(url.pathname);
    if (!u) return false;
    const body = await universe(u[1]);
    res.writeHead(200, {
      'Content-Type': MIME['.json'], 'Content-Encoding': 'gzip', 'Cache-Control': 'public, max-age=300', Vary: 'Accept-Encoding', ...CORS,
    });
    res.end(body);
    return true;
  };
}
