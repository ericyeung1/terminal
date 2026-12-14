export function createSystemRoutes({
  VERSION,
  moomooOAuthStreamer,
  historyEnabled,
  listModules = () => [],
  getEmbedAllowedOrigins = () => [],
  sendJson,
}) {
  function resolveStratLabBaseUrl() {
    const raw = String(process.env.STRATLAB_BASE_URL || '').trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin + u.pathname.replace(/\/+$/, '') : null;
    } catch {
      return null;
    }
  }

  function resolveShellUrl() {
    const raw = String(process.env.ECOSYSTEM_SHELL_URL || '').trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : null;
    } catch {
      return null;
    }
  }

  function handleHealth(res) {
    const embedAllowedOrigins = getEmbedAllowedOrigins();
    const stratLabBaseUrl = resolveStratLabBaseUrl();
    const ecosystemShellUrl = resolveShellUrl();
    return sendJson(res, 200, {
      service: 'terminal',
      app: 'wickline',
      version: VERSION,
      contractVersion: '1.0.0',
      apiVersion: 'v1',
      features: [
        'yahoo',
        'stream',
        ...(moomooOAuthStreamer.isConfigured() ? ['moomoo-oauth'] : []),
        'universe',
        'screener',
        'stock-screener',
        'news',
        'calendar',
        'cryptocap',
        ...(historyEnabled() ? ['history'] : []),
      ],
      modules: listModules(),
      ...(embedAllowedOrigins.length ? { embedAllowedOrigins } : {}),
      ...(stratLabBaseUrl ? { stratLabBaseUrl } : {}),
      ...(ecosystemShellUrl ? { ecosystemShellUrl } : {}),
    });
  }

  async function handleTestConnection(res) {
    const testResult = await moomooOAuthStreamer.testConnection();
    return sendJson(res, 200, {
      ok: true,
      app: 'wickline',
      version: VERSION,
      timestamp: Date.now(),
      moomoo: {
        configured: await moomooOAuthStreamer.isConfigured(),
        connected: moomooOAuthStreamer.ws !== null && moomooOAuthStreamer.ws.readyState === 1,
        authenticated: moomooOAuthStreamer.authenticated,
        status: testResult.ok ? 'connected' : 'error',
        message: testResult.ok
          ? 'Connected and authenticated with Moomoo OAuth gateway'
          : testResult.error,
      },
      fallback: {
        provider: 'yahoo',
        status: 'ready',
      },
    });
  }

  return { handleHealth, handleTestConnection };
}
