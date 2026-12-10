export function createMoomooOAuthRoutes({
  moomooOAuth,
  moomooOAuthStreamer,
  moomooSearch,
  moomooChart,
  moomooOlder,
  handleMoomooStream,
  sendJson,
}) {
  return async function handleMoomooOAuth(url, req, res) {
    const p = url.searchParams;

    if (url.pathname === '/api/moomoo-oauth/search') {
      const q = (p.get('q') || '').trim();
      return sendJson(res, 200, q ? await moomooSearch(q) : []);
    }
    if (url.pathname === '/api/moomoo-oauth/chart') {
      const symbol = p.get('symbol');
      if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
      return sendJson(res, 200, await moomooChart(symbol, p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
    }
    if (url.pathname === '/api/moomoo-oauth/older') {
      const symbol = p.get('symbol');
      const before = Number(p.get('before'));
      if (!symbol || !Number.isFinite(before)) return sendJson(res, 400, { error: 'symbol and before required' });
      return sendJson(res, 200, await moomooOlder(symbol, p.get('tf') || '1D', p.get('prepost') === '1', before, Number(p.get('count')) || 1500));
    }
    if (url.pathname === '/api/moomoo-oauth/stream') {
      return handleMoomooStream(url, req, res);
    }

    if (url.pathname === '/api/moomoo-oauth/status') {
      return sendJson(res, 200, await moomooOAuth.getStatus());
    }
    if (url.pathname === '/api/moomoo-oauth/login') {
      const authUrl = await moomooOAuth.createAuthorizeUrl();
      res.writeHead(302, { Location: authUrl });
      return res.end();
    }
    if ((url.pathname === '/api/moomoo-oauth/callback' || url.pathname === '/api/moomoo/oauth/callback')) {
      await moomooOAuth.handleCallback(p.get('code'), p.get('state'));
      moomooOAuthStreamer.disconnect();
      moomooOAuthStreamer.connect();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<script>window.opener?.postMessage({type:"moomoo-oauth-done"},"*");window.close();</script><p>Moomoo OAuth connected. You can close this window.</p>');
    }
    if (url.pathname === '/api/moomoo-oauth/test') {
      return sendJson(res, 200, await moomooOAuthStreamer.testConnection());
    }
    if (url.pathname === '/api/moomoo-oauth/logout' && req.method === 'POST') {
      await moomooOAuth.logout();
      moomooOAuthStreamer.disconnect();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'Not found' });
  };
}
