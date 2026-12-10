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
import { MARKETS, MARKET_ORDER, FX_FALLBACK, usCountries, quoteCapUsd, shapeIntlEarnings, shapeListings, mergeMarkets } from './lib/markets.mjs';
import { HEATMAP_MARKETS, heatmapMarket, marketStocks } from './lib/heatmap-markets.mjs';
import { metalFutures } from './lib/search-aliases.mjs';
import { optionsQuery, optionsBody } from './lib/options.mjs';
import { envProxy, onServerProxyChange, setServerProxy } from './lib/proxy.mjs';
import { parseTf, basePlan, aggregateSessions, sessionStart } from './public/js/timeframes.js';
import { offsetAt } from './lib/tz.mjs';
import { History } from './lib/history.mjs';
import { CryptocapStore } from './lib/cryptocap.mjs';
import { monthOf } from './lib/history-store.mjs';
import { alpacaSymbol, alpacaBars, inUsSession, isBinanceProvider } from './lib/history-sources.mjs';
import os from 'node:os';
import { sendJson } from './http/respond.mjs';
import { logger } from './observability/logger.mjs';
import { metrics } from './observability/metrics.mjs';
import { requestContext, finishRequestLogging } from './observability/request-logging.mjs';
import MemoryCache from './cache/memory-cache.mjs';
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

const { yahooQuotes, yahooReplayQuotes } = createYahooQuotes({ yahooGet });

import { createYahooScreener } from './services/yahoo-screener.mjs';
const { yahooScreener } = createYahooScreener({ yahooGet, yahooQuotes });

import { createYahooSearch } from './services/yahoo-search.mjs';
const { yahooSearch } = createYahooSearch({ yahooGet, metalFutures });

// ---------------------------------------------------------------------------
// Full market lists: every US-listed stock and ETF (from Nasdaq's public screener)
// ---------------------------------------------------------------------------

import { createUniverse } from './services/universe.mjs';
const { loadUniverse, universe } = createUniverse({ fetchUsList, gzipSync });

// ---------------------------------------------------------------------------
// Stock screener (lib/screener.mjs): Yahoo quote data for the largest US stocks (or another
// market's, from the heatmap's lists), plus
// trend metrics (RSI, momentum, moving-average crosses) from a year of daily closes,
// computed in the background and kept for a few hours.
// ---------------------------------------------------------------------------

const SCREENER_SIZE = 3000; // stocks covered, largest by market cap
const TECH_SIZE = 1500; // how many of them get the trend metrics
const TECH_TTL = 6 * 3600 * 1000;
const QUOTE_FIELDS = [
  'shortName', 'regularMarketPrice', 'regularMarketChangePercent', 'regularMarketVolume', 'regularMarketOpen',
  'regularMarketPreviousClose', 'averageDailyVolume10Day', 'averageDailyVolume3Month', 'marketCap', 'fiftyDayAverage',
  'twoHundredDayAverage', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow', 'fiftyTwoWeekChangePercent', 'trailingPE',
  'earningsTimestamp', 'earningsTimestampStart', 'averageAnalystRating', 'preMarketChangePercent', 'postMarketChangePercent', 'marketState',
].join(',');

import { getYahooSession, yahooQuoteBatch, chunks, mapLimit } from './providers/yahoo-session.mjs';

import { createScreenerQuotes } from './services/market-quotes.mjs';
const { quoteCaches, screenerQuotes } = createScreenerQuotes({ yahooQuoteBatch, chunks, mapLimit });

import { createTechnicals } from './services/technical.mjs';
const { techCache, refreshTechnicals } = createTechnicals({ TECH_TTL, technicals, mapLimit, chunks, YAHOO_HOSTS, UA });

/** The screener's markets: 'us' (Nasdaq's full list), or a stock market of the heatmap (its largest companies). */
const isScreenerMarket = (m) => m === 'us' || (Object.hasOwn(HEATMAP_MARKETS, m) && m !== 'crypto');


const screenerCache = new MemoryCache({ namespace: 'screener', defaultTtlMs: 30000, limit: Infinity }); // market -> { t, body }
async function screener(market = 'us') {
  const hit = screenerCache.get(market);
  if (hit) return hit.body;
  let top, money = {};
  if (market === 'us') {
    const { rows: all } = await loadUniverse('us-stocks');
    top = all.filter((r) => r.m > 0 && r.p > 0).sort((a, b) => b.m - a.m).slice(0, SCREENER_SIZE);
  } else {
    const list = await marketStocks(market, { getYahooSession, getUsCountries });
    top = list.rows;
    // Prices and caps stay in the market's currency; fx (dollars per unit) lets the size filter work in dollars.
    money = { cur: list.cur, capCur: list.capCur, fx: (await fxRates())[list.capCur] ?? null };
  }
  const symbols = top.map((r) => r.s);
  refreshTechnicals(market, symbols.slice(0, TECH_SIZE));
  const quotes = await screenerQuotes(market, symbols);
  const now = Date.now() / 1000;
  const rows = top.map((b) => {
    const row = buildRow(b, quotes.map.get(b.s), techCache.get(b.s)?.tech, now);
    if (market !== 'us' && b.n) row.n = b.n; // the list's full names (Yahoo's short ones abroad are often cut or in capitals)
    return row;
  });
  const info = insights(rows);
  for (const r of rows) { delete r.sma50; delete r.sma200; delete r.hi52; delete r.lo52; delete r.hi20; delete r.lo20; }
  const techTotal = Math.min(TECH_SIZE, symbols.length);
  const body = gzipSync(JSON.stringify({
    updated: Date.now(),
    market,
    ...money,
    limited: !quotes.ok, // only the basic list data (Yahoo's quote data was unavailable)
    tech: { done: symbols.slice(0, techTotal).filter((sym) => techCache.has(sym)).length, total: techTotal },
    insights: info,
    rows,
  }));
  screenerCache.set(market, { t: Date.now(), body });
  return body;
}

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



import { createMoomooOAuthRoutes } from './services/moomoo-oauth-routes.mjs';
const handleMoomooOAuth = createMoomooOAuthRoutes({
  moomooOAuth,
  moomooOAuthStreamer,
  moomooSearch,
  moomooChart,
  moomooOlder,
  handleMoomooStream,
  sendJson,
});

import { createSystemRoutes } from './services/system-routes.mjs';
const { handleHealth, handleTestConnection } = createSystemRoutes({
  VERSION,
  moomooOAuthStreamer,
  historyEnabled,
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
const handleDebug = createDebugRoutes({ logger, sendJson });

import { createAiRoutes } from './services/ai-routes.mjs';
const handleAi = createAiRoutes({ sendJson });

import { createLogoRoutes } from './services/logo-routes.mjs';
const handleLogo = createLogoRoutes({ sendJson });

async function handleApi(url, req, res) {
  const p = url.searchParams;

  if (url.pathname.startsWith('/api/moomoo-oauth/') || url.pathname === '/api/moomoo/oauth/callback') {
    return handleMoomooOAuth(url, req, res);
  }

  if (url.pathname === '/api/health') return handleHealth(res);
  if (url.pathname === '/api/test/connection') return handleTestConnection(res);
  if (url.pathname === '/api/debug/routes') return handleDebug(url, res);
  if (url.pathname.startsWith('/api/history/')) return handleHistory(url, req, res);
  if (url.pathname.startsWith('/api/logo/')) return handleLogo(url, res);
  if (url.pathname.startsWith('/api/ai/')) {
    if (await handleAi(url, req, res)) return;
    return sendJson(res, 404, { error: 'Not found' });
  }
  if (url.pathname === '/api/yahoo/stream') return handleStream(url, req, res);
  try {
    if (await handleUniverse(url, res)) return;
    if (await handleMarketData(url, res)) return;
    if (await handleScreenerHeatmap(url, res)) return;
    if (await handleOptions(url, res)) return;
    if (await handleNewsCalendar(url, res)) return;
    if (await handleCryptocap(url, res)) return;
    if (await handleYahooTools(url, res)) return;
    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    logger.error({ component: 'wickline', message: 'request failed', path: url.pathname, error: e.message || String(e) });
    return sendJson(res, e.status || 502, { error: e.message || String(e) });
  }
}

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
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ETag: etag,
      Vary: 'Accept-Encoding',
      // The worker that runs user and community scripts may load only the app's own modules and
      // can't reach the network at all (no fetch, WebSocket or imports from other sites).
      ...(path.basename(filePath) === 'script-worker.js' ? { 'Content-Security-Policy': SCRIPT_WORKER_CSP } : {}),
      ...(extension === '.html' ? { 'Content-Security-Policy': PAGE_CSP } : {}),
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
  const historyPost = req.method === 'POST' && url.pathname.startsWith('/api/history/');
  const aiPost = (req.method === 'POST' && url.pathname === '/api/ai/chat')
    || ((req.method === 'PUT' || req.method === 'DELETE') && url.pathname === '/api/ai/key');
  if (req.method !== 'GET' && !historyPost && !aiPost) { res.writeHead(405); return res.end(); }
  if (url.pathname.startsWith('/api/')) return handleApi(url, req, res);

  let rel;
  try { rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); } catch { return sendJson(res, 400, { error: 'Bad path' }); }
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  return serveFile(filePath, res, req);
}

/**
 * Starts the server (also used by the desktop app). Resolves with the port it listens on.
 * dataDir: where downloaded history is kept (none: no downloaded history).
 */
export function startServer({ port = PORT, host = HOST, dataDir = null } = {}) {
  ensureCryptocap(dataDir);
  ensureHistory(dataDir);
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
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
  const { port } = await startServer({ dataDir: process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline') });
  console.log(`Wickline running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}`);
}
