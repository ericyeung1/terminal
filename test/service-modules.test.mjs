import assert from 'node:assert/strict';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createUniverse } from '../services/universe.mjs';
import { createUniverseRoutes } from '../services/universe-routes.mjs';
import { createMarketDataRoutes } from '../services/market-data-routes.mjs';
import { createScreenerHeatmapRoutes } from '../services/screener-heatmap-routes.mjs';
import { createOptionsRoutes } from '../services/options-routes.mjs';
import { createNewsCalendarRoutes } from '../services/news-calendar-routes.mjs';
import { createCryptocapRoutes } from '../services/cryptocap-routes.mjs';
import { createYahooToolsRoutes } from '../services/yahoo-tools-routes.mjs';
import { createDebugRoutes } from '../services/debug-routes.mjs';

const MIME = { '.json': 'application/json' };
const CORS = {};
const logger = { info() {} };

function jsonResponse() {
  const chunks = [];
  return {
    chunks,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { chunks.push(body); },
  };
}

function url(path, query = '') {
  return new URL(`http://localhost${path}${query}`);
}

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': MIME['.json'], ...CORS });
  res.end(JSON.stringify(body));
};

{
  const res = jsonResponse();
  const handled = await createUniverseRoutes({
    universe: async (kind) => JSON.stringify({ kind }),
    MIME,
    CORS,
  })(url('/api/universe/us-stocks'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(res.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(JSON.parse(res.chunks.join('')), { kind: 'us-stocks' });
}

{
  const res = jsonResponse();
  const handled = await createMarketDataRoutes({
    moomooChart: async () => ({ source: 'moomoo' }),
    yahooChart: async () => ({ source: 'yahoo' }),
    yahooQuotes: async (symbols) => ({ symbols }),
    yahooReplayQuotes: async (symbols, asOf) => ({ symbols, asOf }),
    sendJson,
  })(url('/api/yahoo/chart', '?symbol=MOOMOO:AAPL'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { source: 'moomoo' });
}

{
  const res = jsonResponse();
  const handled = await createMarketDataRoutes({
    moomooChart: async () => ({}),
    yahooChart: async () => ({}),
    yahooQuotes: async (symbols) => ({ symbols }),
    yahooReplayQuotes: async (symbols, asOf) => ({ symbols, asOf }),
    sendJson,
  })(url('/api/yahoo/quotes', '?symbols=AAPL,MSFT&asOf=123'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { symbols: ['AAPL', 'MSFT'], asOf: 123 });
}

{
  const res = jsonResponse();
  const handled = await createScreenerHeatmapRoutes({
    isScreenerMarketService: (market) => market === 'us',
    screenerReplayService: async () => 'replay',
    screenerService: async () => 'live',
    HEATMAP_MARKETS: { crypto: 'Crypto' },
    heatmapMarket: async () => 'heatmap',
    getYahooSession: () => ({}),
    getUsCountries: () => new Map(),
    MIME,
    CORS,
    sendJson,
  })(url('/api/screener', '?market=us&asOf=42'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.chunks.join(''), 'replay');
}

{
  const res = jsonResponse();
  const handled = await createOptionsRoutes({
    optionsQuery: () => ({ symbol: 'AAPL' }),
    optionsBody: async () => 'options',
    getYahooSession: () => ({}),
    MIME,
    CORS,
    sendJson,
  })(url('/api/options', '?symbol=AAPL'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.chunks.join(''), 'options');
}

{
  const res = jsonResponse();
  const handled = await createNewsCalendarRoutes({
    newsRegionsService: { us: true },
    newsReplayService: async () => ({ replay: true }),
    newsService: async () => ({}),
    calendarService: async () => ({}),
    fetchFearAndGreed: async () => ({}),
    sendJson,
  })(url('/api/news', '?symbol=aapl&region=us&asOf=7'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { replay: true });
}

{
  const res = jsonResponse();
  const handled = await createCryptocapRoutes({
    cryptocapSeries: async (id) => [[1, id]],
    sendJson,
  })(url('/api/cryptocap', '?id=total'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { id: 'TOTAL', bars: [[1, 'TOTAL']] });
}

{
  const res = jsonResponse();
  const handled = await createYahooToolsRoutes({
    yahooScreener: async (id) => ({ id }),
    yahooSearch: async (q) => [{ q }],
    sendJson,
  })(url('/api/yahoo/screener'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { id: 'most_actives' });
}

{
  const res = jsonResponse();
  const handled = createDebugRoutes({ logger, sendJson })(url('/api/debug/routes'), res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.chunks.join(''));
  assert.equal(body.services.length, 9);
  assert.ok(body.routes.includes('/api/yahoo/chart'));
}

{
  let calls = 0;
  const { loadUniverse } = createUniverse({
    fetchUsList: async () => { calls++; throw new Error('Nasdaq HTTP 403'); },
    gzipSync,
    dataDir: path.resolve(import.meta.dirname, '..', 'public', 'data'),
    logger: { warn() {} },
  });
  const first = await loadUniverse('us-stocks');
  assert.equal(first.source, 'snapshot');
  assert.ok(Array.isArray(first.rows) && first.rows.length > 1000);
  assert.equal(first.rows[0].s, 'AAPL');
  // Second call within TTL serves cache without hammering Nasdaq again
  const second = await loadUniverse('us-stocks');
  assert.equal(calls, 1);
  assert.equal(second.rows.length, first.rows.length);
}

console.log('service-modules tests passed');
