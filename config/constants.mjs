// Stage 2 foundation module: centralized server constants.
import { parseOriginAllowlist } from '../http/security.ts';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export const SCRIPT_WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'";

export const PAGE_CONNECT_SRC = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
  'https://fapi.binance.com',
  'wss://data-stream.binance.vision',
  'wss://stream.binance.com:9443',
  'wss://fstream.binance.com',
  'https://api.exchange.coinbase.com',
  'wss://ws-feed.exchange.coinbase.com',
  'https://api.bybit.com',
  'https://api.bytick.com',
  'wss://stream.bybit.com',
  'wss://stream.bytick.com',
  'https://www.okx.com',
  'https://aws.okx.com',
  'wss://ws.okx.com:8443',
  'https://api.twelvedata.com',
  'wss://streamer.finance.yahoo.com',
  'https://raw.githubusercontent.com',
  'https://api.github.com',
  'https://production.dataviz.cnn.io',
  'wss://webapi-quote.moomoo.com',
  'wss://webapi-quote.moomoo.com/ws',
];

// Pages that may frame Terminal: itself plus the origins in EMBED_ALLOWED_ORIGINS.
// Read once at startup, so changing the variable needs a restart.
export const FRAME_ANCESTORS = ["'self'", ...parseOriginAllowlist(process.env.EMBED_ALLOWED_ORIGINS)];

export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self' ${PAGE_CONNECT_SRC.join(' ')}`,
  `frame-ancestors ${FRAME_ANCESTORS.join(' ')}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

export const YAHOO_HOSTS = [
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
];

export const DEFAULT_CACHE_LIMIT = 400;
export const DEFAULT_CACHE_TTL_MS = 60_000;
export const MAX_JSON_BODY_BYTES = 16_384;
export const REQUEST_TIMEOUT_MS = 12_000;

export const FEATURE_COMMUNITY_SCRIPTS = false;
