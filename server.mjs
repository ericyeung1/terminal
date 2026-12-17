import crypto from 'node:crypto';
import { MoomooOAuth } from './moomoo-oauth.mjs';
// OPTIONAL Wickline server. The app in public/ is a static site that runs anywhere without it.
// Running this adds keyless stock data: it relays Yahoo Finance (which blocks direct browser
// requests from other sites), the live Yahoo price stream, Yahoo screeners and live Nasdaq lists.
// The app detects it automatically (GET /api/health).
// Needs Node.js 22+ (built-in fetch and WebSocket) and nothing else, unless it goes through a proxy:
// set WICKLINE_PROXY (or HTTPS_PROXY / ALL_PROXY), which uses the undici package (npm install).

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fetchUsList } from './lib/market-lists.mjs';
import { chartBucketUtc, yahooChart, DAY } from './services/yahoo-chart.mjs';
import { technicals, buildRow, insights } from './lib/screener.mjs';
import { createCalendar } from './services/calendar.mjs';
import { createScreener } from './services/screener.mjs';
import { MARKETS, MARKET_ORDER, FX_FALLBACK, usCountries, quoteCapUsd, shapeIntlEarnings, shapeListings, mergeMarkets } from './lib/markets.ts';
import { HEATMAP_MARKETS, heatmapMarket, marketStocks } from './lib/heatmap-markets.mjs';
import { metalFutures } from './lib/search-aliases.ts';
import { optionsQuery, optionsBody } from './lib/options.mjs';
import { envProxy, onServerProxyChange, setServerProxy } from './lib/proxy.ts';
import { parseTf, basePlan, aggregateSessions, sessionStart } from './public/js/timeframes.js';
import { offsetAt } from './lib/tz.ts';
import { History } from './lib/history.mjs';
import { CryptocapStore } from './lib/cryptocap.mjs';
import { monthOf } from './lib/history-store.ts';
import { alpacaSymbol, alpacaBars, inUsSession, isBinanceProvider } from './lib/history-sources.ts';
import os from 'node:os';
import { sendJson } from './http/respond.mjs';
import { createModuleRegistry } from './http/module-registry.ts';
import { createRouteRegistry } from './http/route-registry.ts';
import {
  SESSION_COOKIE_NAME,
  parseOriginAllowlist,
  parseTrustedProxies,
  normalizeApiPath,
  resolvePrivateCorsOrigin,
  getDeploymentProfile,
  validateStartupConfig,
  parseCookies,
  mintSession,
  clearSessionCookieHeader,
  deriveCsrfToken,
  verifySessionToken,
  verifyRequestSession,
  verifyBearerToken,
  timingSafeEqualStr,
  evaluateRequestAuth,
  authorizeScopedRequest,
  SMART_MONEY_SNAPSHOT_SCOPE,
} from './http/security.ts';
import { readJson } from './http/request-context.mjs';
import { logger } from './observability/logger.mjs';
import { metrics } from './observability/metrics.mjs';
import { requestContext, finishRequestLogging } from './observability/request-logging.mjs';
import { communityFile, isCommunityPath } from './lib/community.mjs';
import { MIME, SCRIPT_WORKER_CSP, PAGE_CONNECT_SRC, PAGE_CSP, YAHOO_HOSTS } from './config/constants.mjs';
import { ROOT, PUBLIC_DIR, PORT, HOST } from './config/runtime.mjs';

// The app's version (package.json), reported by /api/health for the desktop app's update notice.
const VERSION = (() => { try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version; } catch { return null; } })();



// MIME, worker/page CSP, and allowed browser connections now come from config/constants.mjs.

import { yahooGet } from './providers/yahoo.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

import { createFearAndGreed } from './services/fear-greed.mjs';
const { fetchFearAndGreed } = createFearAndGreed({ UA });

import { createNews } from './services/news.mjs';

import { createYahooQuotes } from './services/yahoo-quotes.mjs';

import { handleHistory, historyEnabled, ensureHistory, ensureCryptocap, cryptocapSeries } from './services/history.mjs';
import { createWebhookRoutes } from './services/webhook-routes.mjs';

const { yahooQuotes, yahooReplayQuotes } = createYahooQuotes({ yahooGet });

import { createYahooScreener } from './services/yahoo-screener.mjs';
const { yahooScreener } = createYahooScreener({ yahooGet, yahooQuotes });

import { createYahooSearch } from './services/yahoo-search.mjs';
const { yahooSearch } = createYahooSearch({ yahooGet, metalFutures });

// ---------------------------------------------------------------------------
// Full market lists: every US-listed stock and ETF (from Nasdaq's public screener)
// ---------------------------------------------------------------------------

import { createUniverse } from './services/universe.mjs';
const { loadUniverse, universe } = createUniverse({ fetchUsList, gzipSync, dataDir: path.join(PUBLIC_DIR, 'data'), logger });

// ---------------------------------------------------------------------------
// Stock screener (lib/screener.mjs): Yahoo quote data for the largest US stocks (or another
// market's, from the heatmap's lists), plus
// trend metrics (RSI, momentum, moving-average crosses) from a year of daily closes,
// computed in the background and kept for a few hours.
// ---------------------------------------------------------------------------

const TECH_TTL = 6 * 3600 * 1000;

import { getYahooSession, yahooQuoteBatch, chunks, mapLimit } from './providers/yahoo-session.mjs';

import { createScreenerQuotes } from './services/market-quotes.mjs';
const { quoteCaches, screenerQuotes } = createScreenerQuotes({ yahooQuoteBatch, chunks, mapLimit });

import { createTechnicals } from './services/technical.mjs';
const { techCache, refreshTechnicals } = createTechnicals({ TECH_TTL, technicals, mapLimit, chunks, YAHOO_HOSTS, UA });

// ---------------------------------------------------------------------------
// News and calendar (lib/news.mjs, lib/calendar.mjs, lib/markets.mjs): headlines from public RSS
// feeds ranked by how "hot" they are, for the US and other regions, plus economic releases for
// about 60 countries, Fed decisions and earnings in 18 stock markets. Nothing is fetched unless
// the News panel asks for it.
// ---------------------------------------------------------------------------





// Dollars per unit of each currency, for comparing company sizes across markets.
import { createFxRates } from './services/fx.mjs';
const { fxRates } = createFxRates({ FX_FALLBACK, yahooQuoteBatch });

// Company ??country of its US listings (Nasdaq's list), to spot foreign companies' lines abroad.
import { createUsListings } from './services/us-listings.mjs';
const { getUsCountries } = createUsListings({ usCountries, loadUniverse });

import { createReplayScreener } from './services/replay-screener.mjs';
const { screenerReplay } = createReplayScreener({
  YAHOO_HOSTS,
  UA,
  loadUniverse,
  marketStocks,
  getYahooSession,
  getUsCountries,
  fxRates,
  mapLimit,
  technicals,
  buildRow,
  insights,
});

// Yahoo's stock screener (POST form), largest companies first.
async function yahooScreenerQuery(query, retry = true) {
  const sess = await getYahooSession();
  const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/screener?lang=en-US&region=US&formatted=false&crumb=${encodeURIComponent(sess.crumb)}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, Cookie: sess.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ size: 250, offset: 0, sortField: 'intradaymarketcap', sortType: 'DESC', quoteType: 'EQUITY', query, userId: '', userIdType: 'guid' }),
    signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooScreenerQuery(query, false); }
  if (!r.ok) throw new Error(`Yahoo screener HTTP ${r.status}`);
  return (await r.json()).finance?.result?.[0]?.quotes || [];
}
const onExchanges = (ex) => (ex.length > 1
  ? { operator: 'or', operands: ex.map((e) => ({ operator: 'eq', operands: ['exchange', e] })) }
  : { operator: 'eq', operands: ['exchange', ex[0]] });

import { createMarketListings } from './services/market-listings.mjs';
const { marketListings } = createMarketListings({ MARKETS, shapeListings, yahooScreenerQuery, fxRates, getUsCountries, onExchanges });

/** The company-name matcher for a news region: US companies plus the region's own. Rebuilt every 10 minutes. */
const { news: newsService, newsReplay: newsReplayService, NEWS_REGIONS: newsRegionsService } = createNews({
  UA,
  yahooGet,
  getYahooSession,
  yahooQuoteBatch,
  chunks,
  mapLimit,
  loadUniverse,
  quoteCaches,
  marketListings,
  fxRates,
  getUsCountries,
});

// Yahoo's calendar data (the same that powers its earnings and economic calendars).
async function yahooCalendar(entityIdType, includeFields, operands, sortField, sortType, offset = 0, retry = true) {
  const sess = await getYahooSession();
  const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/visualization?lang=en-US&region=US&crumb=${encodeURIComponent(sess.crumb)}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, Cookie: sess.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entityIdType, includeFields, sortField, sortType, offset, size: 250, query: { operator: 'and', operands } }),
    signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooCalendar(entityIdType, includeFields, operands, sortField, sortType, offset, false); }
  if (!r.ok) throw new Error(`Yahoo calendar HTTP ${r.status}`);
  const doc = (await r.json()).finance?.result?.[0]?.documents?.[0];
  if (!doc) return [];
  const cols = doc.columns.map((c) => c.id);
  return doc.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

import { shapeEcon, shapeEarnings, parseFomc } from './lib/calendar.mjs';

const { calendar: calendarService } = createCalendar({
  UA,
  yahooCalendar,
  loadUniverse,
  fxRates,
  getUsCountries,
  mapLimit,
  MARKETS,
  MARKET_ORDER,
  onExchanges,
  shapeIntlEarnings,
  mergeMarkets,
  shapeEcon,
  shapeEarnings,
  parseFomc,
});

const { screener: screenerService, screenerReplay: screenerReplayService, isScreenerMarket: isScreenerMarketService } = createScreener({
  UA,
  YAHOO_HOSTS,
  yahooQuoteBatch,
  chunks,
  mapLimit,
  getYahooSession,
  getUsCountries,
  loadUniverse,
  fxRates,
  marketStocks,
  technicals,
  buildRow,
  insights,
  HEATMAP_MARKETS,
  quoteCaches,
  gzipSync,
});

// ---------------------------------------------------------------------------
// Moomoo OAuth WebSocket Streamer (Real-time Quote API)
// ---------------------------------------------------------------------------

const CORS = { 'Access-Control-Allow-Origin': '*' };

import { createMoomooStream, MoomooOAuthStreamer } from './services/moomoo-stream.mjs';
const moomooOAuth = new MoomooOAuth();
const { moomooOAuthStreamer, handleMoomooStream } = createMoomooStream({ MoomooOAuthStreamer, moomooOAuth, CORS });

const MOOMOO_KTYPE = {
  '1m': 1, '3m': 10, '5m': 6, '10m': 26, '15m': 7, '30m': 8,
  '1h': 9, '2h': 14, '3h': 29, '4h': 15, '1D': 2, '1W': 3, '1M': 4,
};

import { createMoomooRest } from './services/moomoo-rest.mjs';
const { moomooRestGetRaw, moomooRestGet, moomooSearch } = createMoomooRest({ moomooOAuth });

import { createMoomooChart } from './services/moomoo-chart.mjs';
const { moomooChart, moomooOlder } = createMoomooChart({ MOOMOO_KTYPE, moomooRestGet, moomooRestGetRaw, offsetAt });

import { createYahooStream } from './services/yahoo-stream.mjs';
const { streamer, handleStream } = createYahooStream({ onServerProxyChange, CORS, moomooOAuthStreamer });

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// The API carries public market data only, so any site may use it (e.g. a static Wickline
// on GitHub Pages pointed at this server in its settings).



const moduleRegistry = createModuleRegistry();
const registerModule = (def) => moduleRegistry.registerModule(def);

// Ephemeral per-process signing secret unless TERMINAL_SESSION_SECRET is configured.
// Never exposed to browser HTML/JS.
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32);
const getSessionSecret = () => {
  const configured = String(process.env.TERMINAL_SESSION_SECRET || '').trim();
  return configured ? crypto.createHash('sha256').update(configured).digest() : EPHEMERAL_SESSION_SECRET;
};
const isSecureCookieMode = (req) => {
  if (process.env.TERMINAL_SECURE_INGRESS === '1' || process.env.TERMINAL_SECURE_INGRESS === 'true') return true;
  if (String(process.env.PUBLIC_ORIGIN || '').trim().toLowerCase().startsWith('https://')) return true;
  const fwdProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (fwdProto === 'https') return true;
  return Boolean(req?.socket?.encrypted);
};

const getAllowedOrigins = () => parseOriginAllowlist([
  process.env.ALLOWED_ORIGINS,
  process.env.PUBLIC_ORIGIN,
  process.env.APP_URL,
  process.env.SHARED_APP_URL,
].filter(Boolean).join(','));
const getEmbedAllowedOrigins = () => parseOriginAllowlist(process.env.EMBED_ALLOWED_ORIGINS);
const getTrustedProxies = () => parseTrustedProxies(process.env.TRUSTED_PROXIES);
const sendPrivateJson = (res, status, body) => sendJson(res, status, body, { origin: res._privateOrigin ?? null });

import { createMoomooOAuthRoutes } from './services/moomoo-oauth-routes.mjs';
const handleMoomooOAuth = createMoomooOAuthRoutes({
  moomooOAuth,
  moomooOAuthStreamer,
  moomooSearch,
  moomooChart,
  moomooOlder,
  handleMoomooStream,
  sendJson: sendPrivateJson,
});

import { createSystemRoutes } from './services/system-routes.mjs';
const { handleHealth, handleTestConnection } = createSystemRoutes({
  VERSION,
  moomooOAuthStreamer,
  historyEnabled,
  listModules: () => moduleRegistry.listModules(),
  getEmbedAllowedOrigins,
  sendJson,
});

import { createUniverseRoutes } from './services/universe-routes.mjs';
const handleUniverse = createUniverseRoutes({ universe, MIME, CORS });

import { createMarketDataRoutes } from './services/market-data-routes.mjs';
const handleMarketData = createMarketDataRoutes({
  moomooChart,
  yahooChart,
  yahooQuotes,
  yahooReplayQuotes,
  sendJson,
});

import { createScreenerHeatmapRoutes } from './services/screener-heatmap-routes.mjs';
const handleScreenerHeatmap = createScreenerHeatmapRoutes({
  isScreenerMarketService,
  screenerReplayService,
  screenerService,
  HEATMAP_MARKETS,
  heatmapMarket,
  getYahooSession,
  getUsCountries,
  MIME,
  CORS,
  sendJson,
});

import { createOptionsRoutes } from './services/options-routes.mjs';
const handleOptions = createOptionsRoutes({ optionsQuery, optionsBody, getYahooSession, MIME, CORS, sendJson });

import { createNewsCalendarRoutes } from './services/news-calendar-routes.mjs';
const handleNewsCalendar = createNewsCalendarRoutes({
  newsRegionsService,
  newsReplayService,
  newsService,
  calendarService,
  fetchFearAndGreed,
  sendJson,
});

import { createCryptocapRoutes } from './services/cryptocap-routes.mjs';
const handleCryptocap = createCryptocapRoutes({ cryptocapSeries, sendJson });

import { createYahooToolsRoutes } from './services/yahoo-tools-routes.mjs';
const handleYahooTools = createYahooToolsRoutes({ yahooScreener, yahooSearch, sendJson });

import { createDebugRoutes } from './services/debug-routes.mjs';
const handleDebug = createDebugRoutes({ logger, sendJson: sendPrivateJson });

import { createAiRoutes } from './services/ai-routes.mjs';
const handleAi = createAiRoutes({ logger, sendJson: sendPrivateJson });

import { createEcosystemRoutes, getShellOrigin } from './services/ecosystem-routes.mjs';
const { handleEcoSummary, handleExportBars, handleSignalsOverlay } = createEcosystemRoutes({ yahooChart });

import { createSmartMoneyRoutes } from './services/smart-money-adapter.mjs';
import { getEcoSsoMode, getOwnerSub, verifyEcoSessionToken } from './lib/eco-sso.mjs';
function terminalPrincipal(req) {
  const configuredToken = String(process.env.TERMINAL_API_TOKEN || '').trim();
  if (verifyBearerToken(req, configuredToken)) return getOwnerSub(process.env);
  const cookies = parseCookies(req.headers.cookie);
  const ssoMode = getEcoSsoMode(process.env);
  if (ssoMode !== 'off' && cookies.eco_session) {
    const eco = verifyEcoSessionToken(cookies.eco_session);
    if (eco.ok) return getOwnerSub(process.env);
  }
  if (ssoMode !== 'required') {
    const sess = verifyRequestSession(req, getSessionSecret());
    if (sess.ok && sess.sessionId) {
      return getOwnerSub(process.env);
    }
  }
  return null;
}
const handleSmartMoney = createSmartMoneyRoutes({
  env: process.env,
  logger,
  sendJson: sendPrivateJson,
  principalFor: terminalPrincipal,
});

import { createSmartMoneyModule } from './modules/smart-money/index.ts';
import { MultiChainLiveSignalProvider } from './modules/smart-money/adapters/live-multichain-provider.ts';
const parseExportScopes = () => {
  const configured = process.env.SMART_MONEY_EXPORT_SCOPES;
  const base = configured === undefined
    ? [SMART_MONEY_SNAPSHOT_SCOPE]
    : String(configured).split(',').map((scope) => scope.trim()).filter(Boolean);
  const serviceScopes = String(process.env.TERMINAL_SERVICE_SCOPES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const combined = new Set([...base, ...serviceScopes]);
  if (combined.has('smart-money.snapshot.read')) {
    combined.add(SMART_MONEY_SNAPSHOT_SCOPE);
  }
  return [...combined];
};
const rawLiveSmartMoney = process.env.SMART_MONEY_LIVE_PROVIDER;
const isNodeTestRunner = Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes('--test');
const liveSmartMoneyEnabled = rawLiveSmartMoney === undefined
  ? !isNodeTestRunner
  : !/^(0|false|no|off)$/i.test(String(rawLiveSmartMoney).trim());
let smartMoneyStoreRef = null;
const smartMoneyProvider = liveSmartMoneyEnabled
  ? new MultiChainLiveSignalProvider({
      env: process.env,
      logger,
      getCustomWallets: () => (smartMoneyStoreRef ? smartMoneyStoreRef.listTrackedWallets() : []),
    })
  : undefined;
const smartMoneyModule = createSmartMoneyModule({
  env: {
    ...process.env,
    ...(liveSmartMoneyEnabled && !process.env.SMART_MONEY_COLLECTOR_INTERVAL_MS
      ? { SMART_MONEY_COLLECTOR_INTERVAL_MS: '60000' }
      : {}),
    ...(liveSmartMoneyEnabled && !process.env.SMART_MONEY_LEASE_TTL_MS
      ? { SMART_MONEY_LEASE_TTL_MS: '180000' }
      : {}),
  },
  logger,
  provider: smartMoneyProvider,
  sendJson: sendPrivateJson,
  principalFor: terminalPrincipal,
  authorizeExport: (req) => authorizeScopedRequest(req, {
    requiredScope: SMART_MONEY_SNAPSHOT_SCOPE,
    configuredToken: process.env.TERMINAL_API_TOKEN,
    sessionSecret: getSessionSecret(),
    allowedOrigins: getAllowedOrigins(),
    serviceScopes: parseExportScopes(),
    userScopes: [SMART_MONEY_SNAPSHOT_SCOPE],
  }),
});
registerModule(smartMoneyModule.definition);

import { createLogoRoutes } from './services/logo-routes.mjs';
const handleLogo = createLogoRoutes({ sendJson });

async function handleSession(_url, req, res) {
  const secret = getSessionSecret();
  const configuredToken = String(process.env.TERMINAL_API_TOKEN || '').trim();
  const profile = getDeploymentProfile(process.env);
  const secure = isSecureCookieMode(req);

  if (req.method === 'GET') {
    if (verifyBearerToken(req, configuredToken)) {
      return sendPrivateJson(res, 200, { authenticated: true, authType: 'bearer', profile });
    }
    const cookies = parseCookies(req.headers.cookie);
    const sess = verifyRequestSession(req, secret);
    if (sess.ok && sess.sessionId) {
      return sendPrivateJson(res, 200, {
        authenticated: true,
        authType: 'session',
        profile,
        csrfToken: deriveCsrfToken(sess.sessionId, secret),
        sessionToken: sess.rawToken,
      });
    }
    if (getEcoSsoMode(process.env) !== 'off' && cookies.eco_session) {
      const eco = verifyEcoSessionToken(cookies.eco_session, { audience: 'terminal' });
      if (eco.ok) {
        return sendPrivateJson(res, 200, {
          authenticated: true,
          authType: 'eco_session',
          profile,
          sub: eco.claims.sub,
        });
      }
    }
    return sendPrivateJson(res, 200, { authenticated: false, profile });
  }

  if (req.method === 'POST') {
    if (configuredToken || profile === 'remote') {
      let authorized = verifyBearerToken(req, configuredToken);
      if (!authorized && String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        try {
          const body = await readJson(req, 4096);
          if (typeof body?.token === 'string' && configuredToken && timingSafeEqualStr(body.token.trim(), configuredToken)) {
            authorized = true;
          }
        } catch (e) {
          return sendPrivateJson(res, e.status || 400, { error: e.message || 'Invalid session payload' });
        }
      }
      if (!authorized) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="wickline"');
        return sendPrivateJson(res, 401, { error: 'Valid API token required to create session.' });
      }
    } else {
      // Local profile without API token: require same-origin Origin or explicit X-Wickline header.
      const allowedOrigin = resolvePrivateCorsOrigin(req, getAllowedOrigins());
      if (!allowedOrigin && req.headers['x-wickline'] !== '1') {
        return sendPrivateJson(res, 403, { error: 'Same-origin request required to start a local session.' });
      }
    }

    const created = mintSession(secret, { secure });
    res.setHeader('Set-Cookie', created.cookieHeader);
    return sendPrivateJson(res, 200, {
      authenticated: true,
      authType: 'session',
      profile,
      csrfToken: created.csrfToken,
      sessionToken: created.token,
    });
  }

  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', clearSessionCookieHeader({ secure }));
    return sendPrivateJson(res, 200, { authenticated: false });
  }

  return false;
}

async function handleCommunity(url, _req, res) {
  const rel = url.pathname.slice('/api/community/'.length);
  if (!isCommunityPath(rel)) return sendJson(res, 404, { error: 'Not found' });
  const { body } = await communityFile(rel);
  res.writeHead(200, {
    // Script code is served as plain text: the app runs it only in its sandboxed worker.
    'Content-Type': rel.endsWith('.json') ? MIME['.json'] : 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...CORS,
  });
  res.end(body);
  return true;
}

const { handleWebhook } = createWebhookRoutes({ sendJson: sendPrivateJson });

// Single source of truth for API dispatch, allowed HTTP methods, 405+Allow, and security classes.
const routeRegistry = createRouteRegistry([
  // Ecosystem v1.0.0 routes
  { id: 'eco-summary', pattern: '/api/eco/summary', methods: ['GET'], securityClass: 'public-market', handler: handleEcoSummary },
  { id: 'eco-export-bars', pattern: '/api/export/bars', methods: ['GET'], securityClass: 'public-market', handler: handleExportBars },
  { id: 'eco-signals-overlay', pattern: '/api/signals/overlay', methods: ['GET'], securityClass: 'private-read', handler: handleSignalsOverlay },

  // System & session
  { id: 'health', pattern: '/api/health', methods: ['GET'], securityClass: 'public-market', handler: (_u, _req, res) => handleHealth(res) },
  { id: 'test-connection', pattern: '/api/test/connection', methods: ['GET'], securityClass: 'public-market', handler: (_u, _req, res) => handleTestConnection(res) },
  { id: 'session', pattern: '/api/session', methods: ['GET', 'POST', 'DELETE'], securityClass: 'session', handler: handleSession },
  {
    id: 'debug-routes',
    pattern: '/api/debug/routes',
    methods: ['GET'],
    securityClass: 'debug',
    enabled: () => process.env.ENABLE_DEBUG_ROUTES === '1',
    handler: (url, _req, res) => handleDebug(url, res),
  },

  // Moomoo OAuth (preserve OAuth callback, stream, and routing behavior)
  { id: 'moomoo-callback-legacy', pattern: '/api/moomoo/oauth/callback', methods: ['GET'], securityClass: 'oauth-callback', handler: handleMoomooOAuth },
  { id: 'moomoo-callback', pattern: '/api/moomoo-oauth/callback', methods: ['GET'], securityClass: 'oauth-callback', handler: handleMoomooOAuth },
  { id: 'moomoo-login', pattern: '/api/moomoo-oauth/login', methods: ['GET'], securityClass: 'oauth-callback', handler: handleMoomooOAuth },
  { id: 'moomoo-status', pattern: '/api/moomoo-oauth/status', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-test', pattern: '/api/moomoo-oauth/test', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-search', pattern: '/api/moomoo-oauth/search', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-chart', pattern: '/api/moomoo-oauth/chart', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-older', pattern: '/api/moomoo-oauth/older', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-stream', pattern: '/api/moomoo-oauth/stream', methods: ['GET'], securityClass: 'private-read', handler: handleMoomooOAuth },
  { id: 'moomoo-logout', pattern: '/api/moomoo-oauth/logout', methods: ['POST'], securityClass: 'private-mutation', handler: handleMoomooOAuth },

  // AI routes (all private; no wildcard CORS)
  { id: 'ai-providers', pattern: '/api/ai/providers', methods: ['GET'], securityClass: 'private-read', handler: handleAi },
  { id: 'ai-chat', pattern: '/api/ai/chat', methods: ['POST'], securityClass: 'private-mutation', handler: handleAi },
  { id: 'ai-key', pattern: '/api/ai/key', methods: ['PUT', 'DELETE'], securityClass: 'private-mutation', handler: handleAi },
  // Alert webhook relay (SSRF-hardened private mutation)
  { id: 'alerts-webhook', pattern: '/api/alerts/webhook', methods: ['POST'], securityClass: 'private-mutation', handler: (u, rq, rs) => handleWebhook(u, rq, rs) },

  // Downloaded history routes (private)
  { id: 'history-read', pattern: '/api/history/status', methods: ['GET'], securityClass: 'private-read', handler: handleHistory },
  { id: 'history-bars', pattern: '/api/history/bars', methods: ['GET'], securityClass: 'private-read', handler: handleHistory },
  { id: 'history-older', pattern: '/api/history/older', methods: ['GET'], securityClass: 'private-read', handler: handleHistory },
  { id: 'history-settings', pattern: '/api/history/settings', methods: ['POST'], securityClass: 'private-mutation', handler: handleHistory },
  { id: 'history-prefetch', pattern: '/api/history/prefetch', methods: ['POST'], securityClass: 'private-mutation', handler: handleHistory },
  { id: 'history-download', pattern: '/api/history/download', methods: ['POST'], securityClass: 'private-mutation', handler: handleHistory },
  { id: 'history-cancel', pattern: '/api/history/cancel', methods: ['POST'], securityClass: 'private-mutation', handler: handleHistory },
  { id: 'history-delete', pattern: '/api/history/delete', methods: ['POST'], securityClass: 'private-mutation', handler: handleHistory },

  // Smart Money (temporary read-only StratLab adapter; all private, no wildcard CORS)
  { id: 'smart-money-wallets', pattern: '/api/smart-money/wallets', methods: ['GET'], securityClass: 'private-read', handler: handleSmartMoney },
  { id: 'smart-money-signals', pattern: '/api/smart-money/signals', methods: ['GET'], securityClass: 'private-read', handler: handleSmartMoney },
  { id: 'smart-money-flow', pattern: '/api/smart-money/flow', methods: ['GET'], securityClass: 'private-read', handler: handleSmartMoney },
  { id: 'smart-money-ranking', pattern: '/api/smart-money/rankings', methods: ['GET'], securityClass: 'private-read', handler: handleSmartMoney },

  // Public market data, streams, logos & community library
  { id: 'logo', pattern: '/api/logo/*', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleLogo(url, res) },
  { id: 'yahoo-stream', pattern: '/api/yahoo/stream', methods: ['GET'], securityClass: 'public-market', handler: handleStream },
  { id: 'universe-stocks', pattern: '/api/universe/us-stocks', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleUniverse(url, res) },
  { id: 'universe-etfs', pattern: '/api/universe/us-etfs', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleUniverse(url, res) },
  { id: 'yahoo-chart', pattern: '/api/yahoo/chart', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleMarketData(url, res) },
  { id: 'yahoo-quotes', pattern: '/api/yahoo/quotes', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleMarketData(url, res) },
  { id: 'screener', pattern: '/api/screener', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleScreenerHeatmap(url, res) },
  { id: 'heatmap', pattern: '/api/heatmap', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleScreenerHeatmap(url, res) },
  { id: 'options', pattern: '/api/options', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleOptions(url, res) },
  { id: 'news', pattern: '/api/news', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleNewsCalendar(url, res) },
  { id: 'calendar', pattern: '/api/calendar', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleNewsCalendar(url, res) },
  { id: 'fearandgreed', pattern: '/api/fearandgreed', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleNewsCalendar(url, res) },
  { id: 'cryptocap', pattern: '/api/cryptocap', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleCryptocap(url, res) },
  { id: 'community', pattern: '/api/community/*', methods: ['GET'], securityClass: 'public-market', handler: handleCommunity },
  { id: 'yahoo-screener', pattern: '/api/yahoo/screener', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleYahooTools(url, res) },
  { id: 'yahoo-search', pattern: '/api/yahoo/search', methods: ['GET'], securityClass: 'public-market', handler: (url, _req, res) => handleYahooTools(url, res) },
], moduleRegistry);

const COMPRESSIBLE_TYPES = new Set([
  'text/html', 'text/css', 'text/javascript', 'application/javascript',
  'application/json', 'image/svg+xml', 'text/plain',
]);

function staticEtag(stat) {
  return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

async function serveFile(filePath, res, req) {
  try {
    const s = await stat(filePath);
    if (!s.isFile()) throw new Error('not a file');
    const extension = path.extname(filePath).toLowerCase();
    const contentType = MIME[extension] || 'application/octet-stream';
    const etag = staticEtag(s);

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': 'no-cache',
        Vary: 'Accept-Encoding',
      });
      return res.end();
    }

    let body = await readFile(filePath);
    let effectiveCsp = PAGE_CSP;
    if (extension === '.html') {
      const shellOrigin = getShellOrigin();
      if (shellOrigin) {
        effectiveCsp = PAGE_CSP
          .replace("script-src 'self'", `script-src 'self' ${shellOrigin}`)
          .replace("connect-src 'self'", `connect-src 'self' ${shellOrigin}`);
        let html = body.toString('utf8');
        if (!html.includes('eco-app-switcher')) {
          html = html
            .replace('</head>', `  <script type="module" src="${shellOrigin}/eco/app-switcher.js"></script>\n</head>`)
            .replace('</header>', `  <eco-app-switcher current="terminal"></eco-app-switcher>\n  </header>`);
          body = Buffer.from(html, 'utf8');
        }
      }
    }
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ETag: etag,
      Vary: 'Accept-Encoding',
      // The worker that runs user and community scripts may load only the app's own modules and
      // can't reach the network at all (no fetch, WebSocket or imports from other sites).
      ...(path.basename(filePath) === 'script-worker.js' ? { 'Content-Security-Policy': SCRIPT_WORKER_CSP } : {}),
      ...(extension === '.html' ? { 'Content-Security-Policy': effectiveCsp } : {}),
    };

    const acceptsGzip = /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
    if (acceptsGzip && COMPRESSIBLE_TYPES.has(contentType) && body.length > 1024) {
      body = gzipSync(body, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
    }

    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

// Nothing a request does may stop the server: in the desktop app it runs inside the app itself.
async function handleRequest(req, res) {
  const context = requestContext(req);
  req._requestId = context.requestId;
  try {
    await routeRequest(req, res);
    finishRequestLogging(context, res);
  } catch (error) {
    try {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.destroy();
    } catch { /* the connection is already gone */ }
    finishRequestLogging(context, res, error);
  }
}

async function routeRequest(req, res) {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return sendJson(res, 400, { error: 'Bad request' }); }

  // Support both /api/* (unversioned) and /api/v1/* (versioned aliases) via single routeRegistry.
  if (url.pathname.startsWith('/api/')) {
    const normalized = normalizeApiPath(url.pathname);
    if (normalized.versioned) url.pathname = normalized.pathname;
    if (url.pathname === '/api/moomoo/oauth/callback/' || url.pathname === '/api/moomoo-oauth/callback/') {
      url.pathname = url.pathname.slice(0, -1);
    }

    const method = (req.method || 'GET').toUpperCase();
    const resolved = routeRegistry.resolve(url.pathname, method);
    const allowedOrigins = getAllowedOrigins();

    if (resolved.status === 'not_found') {
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Wickline, X-CSRF-Token, X-Wickline-Session-Token',
          'Access-Control-Max-Age': '600',
        });
        return res.end();
      }
      return sendJson(res, 404, { error: 'Not found' }, { origin: null });
    }

    const isEcoSummary = url.pathname === '/api/eco/summary';
    const isPublic = resolved.securityClass === 'public-market' && !isEcoSummary;
    const shellOriginForSummary = isEcoSummary ? getShellOrigin() : null;
    const corsOrigin = isEcoSummary
      ? (shellOriginForSummary && req.headers.origin === shellOriginForSummary ? shellOriginForSummary : null)
      : (isPublic ? '*' : resolvePrivateCorsOrigin(req, allowedOrigins));
    res._privateOrigin = isPublic ? null : corsOrigin;
    const allowList = [...new Set([...resolved.allowedMethods, 'OPTIONS'])].join(', ');

    if (method === 'OPTIONS') {
      const headers = {
        Allow: allowList,
        'Access-Control-Allow-Methods': allowList,
        'Access-Control-Allow-Headers': isEcoSummary ? 'Accept, X-Request-Id' : 'Content-Type, Authorization, X-Wickline, X-CSRF-Token, X-Wickline-Session-Token',
        'Access-Control-Max-Age': '600',
      };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        if (isEcoSummary) headers['Access-Control-Allow-Credentials'] = 'true';
        if (!isPublic) headers.Vary = 'Origin';
      }
      res.writeHead(204, headers);
      return res.end();
    }

    if (resolved.status === 'method_not_allowed') {
      const headers = {
        Allow: allowList,
        'Content-Type': MIME['.json'],
        'Cache-Control': 'no-store',
      };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        if (!isPublic) headers.Vary = 'Origin';
      }
      res.writeHead(405, headers);
      return res.end(JSON.stringify({ error: 'Method not allowed', allowed: resolved.allowedMethods }));
    }

    // Unified authentication & Origin/CSRF enforcement (CORS is never the sole access control).
    const auth = evaluateRequestAuth(req, {
      securityClass: resolved.securityClass,
      configuredToken: process.env.TERMINAL_API_TOKEN,
      sessionSecret: getSessionSecret(),
      allowedOrigins,
      trustedProxies: getTrustedProxies(),
      profile: getDeploymentProfile(process.env),
    });

    if (!auth.ok) {
      const status = auth.status || 401;
      const headers = {
        'Content-Type': MIME['.json'],
        'Cache-Control': 'no-store',
      };
      if (status === 401) headers['WWW-Authenticate'] = 'Bearer realm="wickline"';
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        if (!isPublic) headers.Vary = 'Origin';
      }
      res.writeHead(status, headers);
      return res.end(JSON.stringify({ error: auth.reason || 'Unauthorized' }));
    }

    // Ensure private/module handlers inherit explicit allowlisted CORS origin (never wildcard `*`).
    if (!isPublic && corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Vary', 'Origin');
    }

    try {
      const handled = await resolved.handler(url, req, res);
      if (handled === false && !res.headersSent) {
        return sendJson(res, 404, { error: 'Not found' }, { origin: isPublic ? '*' : corsOrigin });
      }
      return;
    } catch (e) {
      logger.error('request failed', { path: url.pathname, error: e.message || String(e) });
      return sendJson(res, e.status || 502, { error: e.message || String(e) }, { origin: isPublic ? '*' : corsOrigin });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }

  // Canonical HTML entry points ('/' and '/workspace') serve index.html.
  // In local profile without TERMINAL_API_TOKEN, issue an HttpOnly signed session cookie
  // so browser UI calls authenticate without embedding any permanent token in HTML/JS.
  const isAppEntry = url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/workspace';
  if (isAppEntry && getDeploymentProfile(process.env) === 'local' && !String(process.env.TERMINAL_API_TOKEN || '').trim()) {
    const secret = getSessionSecret();
    const cookies = parseCookies(req.headers.cookie);
    if (!verifySessionToken(cookies[SESSION_COOKIE_NAME], secret).ok) {
      const created = mintSession(secret, { secure: isSecureCookieMode(req) });
      res.setHeader('Set-Cookie', created.cookieHeader);
    }
  }

  let rel;
  try {
    rel = decodeURIComponent(url.pathname === '/' || url.pathname === '/workspace' ? '/index.html' : url.pathname);
  } catch {
    return sendJson(res, 400, { error: 'Bad path' });
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  return serveFile(filePath, res, req);
}

/**
 * Starts the server (also used by the desktop app). Resolves with the port it listens on.
 * dataDir: where downloaded history is kept (none: no downloaded history).
 */
export { PAGE_CSP, chartBucketUtc, moduleRegistry, registerModule, routeRegistry, smartMoneyModule };

export function startServer({ port = PORT, host = HOST, dataDir = null, smartMoney = false } = {}) {
  validateStartupConfig(process.env, host);
  ensureCryptocap(dataDir);
  ensureHistory(dataDir);
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    server.once('error', reject);
    server.listen(port, host, async () => {
      let retryTimer = null;
      let loggedLeaseWait = false;
      const tryStartSmartMoney = async () => {
        try {
          await smartMoneyModule.start({ dataDir });
          smartMoneyStoreRef = smartMoneyModule.store;
          loggedLeaseWait = false;
        } catch (error) {
          const isLeaseBusy = error && typeof error === 'object' && error.code === 'collector_lease_unavailable';
          if (isLeaseBusy) {
            if (!loggedLeaseWait) {
              loggedLeaseWait = true;
              logger.warn('smart money collector waiting for active lease', { error: error.message });
            }
          } else {
            logger.error('smart money module failed to start', { error: error instanceof Error ? error.message : String(error) });
          }
          retryTimer = setTimeout(() => { void tryStartSmartMoney(); }, isLeaseBusy ? 5000 : 2000);
          retryTimer.unref?.();
        }
      };
      if (smartMoney) {
        await tryStartSmartMoney();
        server.once('close', () => {
          if (retryTimer) clearTimeout(retryTimer);
          try { smartMoneyModule.stop(); } catch { /* already stopped */ }
        });
      }
      resolve({ server, port: server.address().port });
    });
  });
}

// `npm start` / `node server.mjs`
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const proxy = envProxy();
  if (proxy.error) console.warn(`Ignoring the proxy "${proxy.text}": ${proxy.error}`);
  if (proxy.url) {
    await setServerProxy(proxy.url);
    console.log(`Connecting through the proxy ${proxy.url.replace(/\/\/[^@/]*@/, '//')}`);
  }
  const { port } = await startServer({ dataDir: process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline'), smartMoney: true });
  console.log(`Wickline running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}`);
  const shutdown = () => {
    try { smartMoneyModule.stop(); } catch { /* already stopped */ }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
