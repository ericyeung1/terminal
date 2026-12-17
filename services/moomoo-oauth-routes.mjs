const DEFAULT_CALLBACK_PATH = '/api/moomoo/oauth/callback';
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

function parseOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function parseOriginList(raw) {
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const part of String(raw).split(',')) {
    const origin = parseOrigin(part);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  }
  return out;
}

function normalizeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function firstHeaderValue(val) {
  const raw = Array.isArray(val) ? val[0] : val;
  return String(raw || '').split(',')[0].trim();
}

function originFromHost(hostHeader, proto) {
  const host = firstHeaderValue(hostHeader);
  if (!host || !HOST_HEADER_RE.test(host)) return null;
  const scheme = proto === 'https' ? 'https' : 'http';
  return parseOrigin(`${scheme}://${host}`);
}

function isLoopbackOrigin(origin) {
  if (!origin) return false;
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Resolves the Moomoo OAuth callback URL so it follows the user's browser URL
 * (or configured APP_URL / PUBLIC_ORIGIN behind a reverse proxy) instead of hardcoded localhost.
 */
export function resolveMoomooRedirectUri(req, { env = process.env, callbackPath = DEFAULT_CALLBACK_PATH } = {}) {
  const explicit = normalizeHttpUrl(env?.MOOMOO_REDIRECT_URI);
  if (explicit) return explicit;

  const configuredPublicOrigins = parseOriginList([
    env?.APP_URL,
    env?.PUBLIC_ORIGIN,
    env?.SHARED_APP_URL,
  ].filter(Boolean).join(','));

  const allowlist = parseOriginList([
    env?.ALLOWED_ORIGINS,
    env?.PUBLIC_ORIGIN,
    env?.APP_URL,
    env?.SHARED_APP_URL,
  ].filter(Boolean).join(','));

  const headers = req?.headers || {};
  const fwdProtoRaw = firstHeaderValue(headers['x-forwarded-proto']).toLowerCase();
  const inferredProto =
    fwdProtoRaw === 'https' || fwdProtoRaw === 'http'
      ? fwdProtoRaw
      : (req?.socket?.encrypted ? 'https' : 'http');

  const originHeader = parseOrigin(firstHeaderValue(headers.origin));
  const refererOrigin = parseOrigin(firstHeaderValue(headers.referer));
  const forwardedOrigin = originFromHost(headers['x-forwarded-host'], inferredProto);
  const hostOrigin = originFromHost(headers.host, inferredProto);

  const isSameOriginBrowserReq =
    firstHeaderValue(headers['sec-fetch-site']).toLowerCase() === 'same-origin' ||
    firstHeaderValue(headers['x-wickline']) === '1';

  // When explicit public/allowed origins are configured (e.g., AI Studio APP_URL or production),
  // prefer whichever browser/request origin matches the allowlist, else use APP_URL/PUBLIC_ORIGIN.
  if (allowlist.length > 0) {
    for (const candidate of [originHeader, refererOrigin, forwardedOrigin, hostOrigin]) {
      if (candidate && allowlist.includes(candidate)) {
        return `${candidate}${callbackPath}`;
      }
    }
    const primary = configuredPublicOrigins[0] || allowlist[0];
    if (primary) return `${primary}${callbackPath}`;
  }

  // Self-hosted / Docker / LAN / custom domain without APP_URL: follow the active browser URL safely.
  if (forwardedOrigin) {
    return `${forwardedOrigin}${callbackPath}`;
  }

  const browserOrigin = originHeader || refererOrigin;
  if (hostOrigin && !isLoopbackOrigin(hostOrigin)) {
    if (browserOrigin) {
      try {
        if (new URL(browserOrigin).host.toLowerCase() === new URL(hostOrigin).host.toLowerCase()) {
          return `${browserOrigin}${callbackPath}`;
        }
      } catch { /* ignore */ }
    }
    return `${hostOrigin}${callbackPath}`;
  }

  // Behind a bare reverse proxy forwarding Host: localhost without X-Forwarded-Host,
  // honor Origin/Referer only for authenticated same-origin browser calls (prevents open-redirect spoofing).
  if (isSameOriginBrowserReq && browserOrigin) {
    return `${browserOrigin}${callbackPath}`;
  }

  if (hostOrigin) {
    return `${hostOrigin}${callbackPath}`;
  }

  return null;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function renderCallbackHtml({ ok, error }) {
  const payload = ok
    ? { type: 'moomoo-oauth-done' }
    : { type: 'moomoo-oauth-error', error: String(error || 'Moomoo OAuth failed') };
  const messageText = ok
    ? 'Moomoo OAuth connected. You can close this window.'
    : `Moomoo OAuth failed: ${escapeHtml(payload.error)}. You can close this window.`;
  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<title>Moomoo OAuth</title>',
    '<script>',
    '(function(){',
    `  var payload = ${safeJsonForScript(payload)};`,
    '  try {',
    '    if (window.opener) window.opener.postMessage(payload, window.location.origin);',
    '  } catch (_) {}',
    ok ? '  window.close();' : '',
    '})();',
    '</script>',
    `<p>${messageText}</p>`,
  ].filter(Boolean).join('\n');
}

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
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

    if (pathname === '/api/moomoo-oauth/search') {
      const q = (p.get('q') || '').trim();
      return sendJson(res, 200, q ? await moomooSearch(q) : []);
    }
    if (pathname === '/api/moomoo-oauth/chart') {
      const symbol = p.get('symbol');
      if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
      return sendJson(res, 200, await moomooChart(symbol, p.get('tf') || '1D', p.get('prepost') === '1', p.get('live') === '1'));
    }
    if (pathname === '/api/moomoo-oauth/older') {
      const symbol = p.get('symbol');
      const before = Number(p.get('before'));
      if (!symbol || !Number.isFinite(before)) return sendJson(res, 400, { error: 'symbol and before required' });
      return sendJson(res, 200, await moomooOlder(symbol, p.get('tf') || '1D', p.get('prepost') === '1', before, Number(p.get('count')) || 1500));
    }
    if (pathname === '/api/moomoo-oauth/stream') {
      return handleMoomooStream(url, req, res);
    }

    if (pathname === '/api/moomoo-oauth/status') {
      const redirectUri = resolveMoomooRedirectUri(req);
      return sendJson(res, 200, await moomooOAuth.getStatus({ redirectUri }));
    }
    if (pathname === '/api/moomoo-oauth/login') {
      const redirectUri = resolveMoomooRedirectUri(req);
      const authUrl = await moomooOAuth.createAuthorizeUrl({ redirectUri });
      const wantsJson =
        p.get('mode') === 'json' ||
        /\bapplication\/json\b/i.test(String(req?.headers?.accept || ''));
      if (wantsJson) {
        const resolved = typeof moomooOAuth.resolveRedirectUri === 'function'
          ? moomooOAuth.resolveRedirectUri(redirectUri)
          : redirectUri;
        return sendJson(res, 200, { url: authUrl, redirectUri: resolved });
      }
      res.writeHead(302, { Location: authUrl, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (pathname === '/api/moomoo-oauth/callback' || pathname === '/api/moomoo/oauth/callback') {
      const providerError = p.get('error_description') || p.get('error');
      if (providerError) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(renderCallbackHtml({ ok: false, error: providerError }));
      }
      try {
        await moomooOAuth.handleCallback(p.get('code'), p.get('state'));
        moomooOAuthStreamer.disconnect();
        moomooOAuthStreamer.connect();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(renderCallbackHtml({ ok: true }));
      } catch (err) {
        const msg = err?.message || 'OAuth callback failed';
        const status = /missing|invalid|expired/i.test(msg) ? 400 : 500;
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(renderCallbackHtml({ ok: false, error: msg }));
      }
    }
    if (pathname === '/api/moomoo-oauth/test') {
      return sendJson(res, 200, await moomooOAuthStreamer.testConnection());
    }
    if (pathname === '/api/moomoo-oauth/logout' && req.method === 'POST') {
      await moomooOAuth.logout();
      moomooOAuthStreamer.disconnect();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'Not found' });
  };
}
