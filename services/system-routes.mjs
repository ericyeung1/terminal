export function createSystemRoutes({
  VERSION,
  moomooOAuthStreamer,
  historyEnabled,
  sendJson,
}) {
  function handleHealth(res) {
    return sendJson(res, 200, {
      app: 'wickline',
      version: VERSION,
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
