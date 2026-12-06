// Pure symbol normalization and metadata helpers shared across Yahoo, Moomoo, and crypto search rows.

const MOOMOO_MARKET_EXCH = {
  US: 'US',
  US_NASDAQ: 'NASDAQ',
  NASDAQ: 'NASDAQ',
  US_NYSE: 'NYSE',
  NYSE: 'NYSE',
  US_ARCA: 'NYSE Arca',
  ARCA: 'NYSE Arca',
  US_AMEX: 'NYSE American',
  AMEX: 'NYSE American',
  HK: 'HKEX',
  SH: 'SSE',
  SZ: 'SZSE',
  CN: 'CN',
  SG: 'SGX',
  JP: 'TSE',
  AU: 'ASX',
  CA: 'TSX',
};

const MOOMOO_TYPE_MAP = {
  STOCK: { type: 'Stock', category: 'stocks' },
  EQTY: { type: 'Stock', category: 'stocks' },
  EQUITY: { type: 'Stock', category: 'stocks' },
  COMMON_STOCK: { type: 'Stock', category: 'stocks' },
  'COMMON STOCK': { type: 'Stock', category: 'stocks' },
  SECURITY_TYPE_STOCK: { type: 'Stock', category: 'stocks' },
  ETF: { type: 'ETF', category: 'funds' },
  TRUST: { type: 'ETF', category: 'funds' },
  FUND: { type: 'Fund', category: 'funds' },
  MUTUAL_FUND: { type: 'Mutual fund', category: 'funds' },
  SECURITY_TYPE_ETF: { type: 'ETF', category: 'funds' },
  IDX: { type: 'Index', category: 'indices' },
  INDEX: { type: 'Index', category: 'indices' },
  SECURITY_TYPE_INDEX: { type: 'Index', category: 'indices' },
  FUT: { type: 'Futures', category: 'futures' },
  FUTURE: { type: 'Futures', category: 'futures' },
  FUTURES: { type: 'Futures', category: 'futures' },
  SECURITY_TYPE_FUTURE: { type: 'Futures', category: 'futures' },
  FX: { type: 'Forex', category: 'forex' },
  FOREX: { type: 'Forex', category: 'forex' },
  CURRENCY: { type: 'Currency', category: 'forex' },
  CRYPTO: { type: 'Crypto', category: 'crypto' },
  BOND: { type: 'Bond', category: 'stocks' },
  WARRANT: { type: 'Warrant', category: 'stocks' },
  DR: { type: 'Depositary receipt', category: 'stocks' },
};

/** Parse "SOURCE:TICKER" without pulling in browser-only modules. */
export function parseFullSymbol(full) {
  const s = String(full || '');
  const i = s.indexOf(':');
  if (i < 0) return { source: 'YAHOO', ticker: s };
  return { source: s.slice(0, i).toUpperCase(), ticker: s.slice(i + 1) };
}

/** Format a Moomoo code like "US.AAPL" -> "AAPL" or "HK.00700" -> "00700.HK" so tickers align cleanly like Yahoo. */
export function formatMoomooTicker(rawCode) {
  const clean = String(rawCode || '').trim().replace(/^MOOMOO:/i, '');
  const m = clean.match(/^([A-Z]{2})\.(.+)$/i);
  if (!m) return clean;
  const mkt = m[1].toUpperCase();
  const code = m[2];
  if (mkt === 'US') return code;
  return `${code}.${mkt}`;
}

/** Normalize a raw Moomoo search item into the exact canonical SymbolSearch row shape. */
export function normalizeMoomooItem(item) {
  const rawCode = String(item?.symbol || item?.code || '').trim().replace(/^MOOMOO:/i, '');
  const prefixMatch = rawCode.match(/^([A-Z]{2})\./i);
  const marketPrefix = prefixMatch ? prefixMatch[1].toUpperCase() : '';
  const ticker = formatMoomooTicker(rawCode);
  const rawType = String(item?.type || item?.sec_type || 'Stock').trim();
  const mappedType = MOOMOO_TYPE_MAP[rawType.toUpperCase()];
  const type = mappedType ? mappedType.type : (rawType ? rawType[0].toUpperCase() + rawType.slice(1).toLowerCase() : 'Stock');
  const category = mappedType ? mappedType.category : inferCategoryFromType(type);
  const rawExch = String(item?.exchange || item?.market || marketPrefix || 'US').trim();
  const exchange = MOOMOO_MARKET_EXCH[rawExch.toUpperCase()] || rawExch || 'US';

  return {
    full: 'MOOMOO:' + rawCode,
    ticker,
    name: String(item?.name || ticker).trim(),
    exchange,
    type,
    category,
  };
}

function inferCategoryFromType(typeStr) {
  const tp = String(typeStr || '').toLowerCase();
  if (tp.includes('crypto')) return 'crypto';
  if (tp.includes('etf') || tp.includes('fund') || tp.includes('trust')) return 'funds';
  if (tp.includes('index') || tp.includes('idx')) return 'indices';
  if (tp.includes('forex') || tp.includes('currency') || tp === 'fx') return 'forex';
  if (tp.includes('future') || tp === 'fut') return 'futures';
  return 'stocks';
}

/** Determine the canonical source key and display label for any symbol row. */
export function sourceKeyOf(full, serverMode = true) {
  const src = parseFullSymbol(full).source;
  if (src === 'MOOMOO') return { key: 'moomoo', label: 'Moomoo' };
  if (src === 'BINANCE') return { key: 'binance', label: 'Binance' };
  if (src === 'BINANCEF') return { key: 'binance', label: 'Binance Futures' };
  if (src === 'COINBASE') return { key: 'coinbase', label: 'Coinbase' };
  if (src === 'BYBIT' || src === 'BYBITF') return { key: 'bybit', label: src === 'BYBIT' ? 'Bybit' : 'Bybit Futures' };
  if (src === 'OKX' || src === 'OKXF') return { key: 'okx', label: src === 'OKX' ? 'OKX' : 'OKX Futures' };
  if (src === 'CRYPTOCAP') return { key: 'cmc', label: 'CoinMarketCap' };
  return serverMode ? { key: 'yahoo', label: 'Yahoo' } : { key: 'twelvedata', label: 'Twelve Data' };
}

/** Infer canonical asset category for any search row. */
export function categoryOfRow(r) {
  if (r?.category) return r.category;
  const src = parseFullSymbol(r?.full || '').source;
  if (['BINANCE', 'BINANCEF', 'COINBASE', 'BYBIT', 'BYBITF', 'OKX', 'OKXF', 'CRYPTOCAP'].includes(src)) return 'crypto';
  return inferCategoryFromType(r?.type);
}

/** Check whether a row's source key matches the selected source filter tab. */
export function matchesSourceFilter(rowSourceKey, activeSource) {
  const f = String(activeSource || 'all').toLowerCase();
  if (f === 'all') return true;
  return String(rowSourceKey || '').toLowerCase() === f;
}

/** Build deduplicated right-side metadata parts aligned identically across all exchanges/sources. */
export function buildMetaParts({ typeTxt = '', exchTxt = '', sourceKey = '', sourceLabel = '' }) {
  const isDirectCrypto = ['binance', 'coinbase', 'bybit', 'okx', 'cmc'].includes(sourceKey);
  const parts = [];
  if (typeTxt) parts.push({ kind: 'type', text: typeTxt });
  if (!isDirectCrypto && exchTxt && exchTxt.toLowerCase() !== String(typeTxt || '').toLowerCase()) {
    parts.push({ kind: 'exch', text: exchTxt });
  }
  if (sourceLabel) parts.push({ kind: 'src', key: sourceKey, text: sourceLabel });
  return parts;
}
