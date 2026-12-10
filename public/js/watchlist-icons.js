// Pure helpers for TradingView-style watchlist stock/crypto icons, fallback names,
// bookmark flag colors, and signed delta formatting. Zero DOM dependencies.

export const WATCHLIST_FLAG_COLORS = Object.freeze([
  Object.freeze({ id: 'red', label: 'Red', hex: '#f23645' }),
  Object.freeze({ id: 'blue', label: 'Blue', hex: '#2962ff' }),
  Object.freeze({ id: 'green', label: 'Green', hex: '#089981' }),
  Object.freeze({ id: 'orange', label: 'Orange', hex: '#ff9800' }),
  Object.freeze({ id: 'purple', label: 'Purple', hex: '#a855f7' }),
]);

const FLAG_IDS = new Set(WATCHLIST_FLAG_COLORS.map((f) => f.id));

export function isValidFlagColor(color) {
  return typeof color === 'string' && FLAG_IDS.has(color);
}

/** Toggles red on/off on simple click, or cycles when requested. */
export function toggleFlagColor(current) {
  return current ? null : 'red';
}

const LOGO_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
const CRYPTO_SOURCES = new Set(['BINANCE', 'BINANCEF', 'COINBASE', 'OKX', 'OKXF', 'BYBIT', 'BYBITF', 'KRAKEN', 'BITGET', 'KUCOIN']);
const CRYPTO_QUOTES = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'USD', 'EUR', 'BTC', 'ETH', 'PERP'];

/**
 * Resolves the ticker symbol to request from `/api/logo/:SYM`, or `null` when
 * the instrument should render a vector/monogram badge directly (indices, FX, futures).
 */
export function logoSymbolFor(full) {
  if (!full || typeof full !== 'string') return null;
  const colon = full.indexOf(':');
  const source = colon === -1 ? '' : full.slice(0, colon).toUpperCase();
  let raw = (colon === -1 ? full : full.slice(colon + 1)).trim().toUpperCase();
  if (!raw) return null;

  // Strip Moomoo market prefixes like US.AAPL
  raw = raw.replace(/^(US|HK|SH|SZ|SG)\./, '');

  // Indices (^GSPC), Forex (EURUSD=X), Futures (GC=F), CryptoCap totals -> use custom badge
  if (source === 'CRYPTOCAP' || raw.startsWith('^') || raw.includes('=')) return null;

  // Crypto pairs (BINANCE:BTCUSDT, OKX:BTC-USDT.P, COINBASE:ETH-USD, YAHOO:BTC-USD) -> base coin
  if (CRYPTO_SOURCES.has(source) || /-(USD|USDT|USDC)$/.test(raw) || /\.P$/.test(raw)) {
    let base = raw.replace(/\.P$/, '').replace(/-SWAP$/, '');
    if (base.includes('-')) {
      base = base.split('-')[0];
    } else if (base.includes('/')) {
      base = base.split('/')[0];
    } else {
      for (const q of CRYPTO_QUOTES) {
        if (base.length > q.length + 1 && base.endsWith(q)) {
          base = base.slice(0, -q.length);
          break;
        }
      }
    }
    base = base.replace(/^1000/, '');
    return LOGO_RE.test(base) ? base : null;
  }

  return LOGO_RE.test(raw) ? raw : null;
}

const KNOWN_NAMES = Object.freeze({
  AAPL: 'Apple Inc.',
  NVDA: 'NVIDIA Corporation',
  TSLA: 'Tesla, Inc.',
  MSFT: 'Microsoft Corporation',
  AMZN: 'Amazon.com, Inc.',
  GOOGL: 'Alphabet Inc.',
  GOOG: 'Alphabet Inc.',
  META: 'Meta Platforms, Inc.',
  AMD: 'Advanced Micro Devices',
  NFLX: 'Netflix, Inc.',
  PLTR: 'Palantir Technologies',
  AVGO: 'Broadcom Inc.',
  JPM: 'JPMorgan Chase & Co.',
  SPY: 'SPDR S&P 500 ETF Trust',
  QQQ: 'Invesco QQQ Trust',
  TQQQ: 'ProShares UltraPro QQQ',
  IWM: 'iShares Russell 2000 ETF',
  DIA: 'SPDR Dow Jones Industrial',
  VOO: 'Vanguard S&P 500 ETF',
  GLD: 'SPDR Gold Shares',
  TLT: 'iShares 20+ Year Treasury',
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  SOL: 'Solana',
  XRP: 'XRP',
  BNB: 'BNB',
  ADA: 'Cardano',
  DOGE: 'Dogecoin',
  AVAX: 'Avalanche',
  LINK: 'Chainlink',
  '^GSPC': 'S&P 500 Index',
  '^IXIC': 'NASDAQ Composite',
  '^NDX': 'NASDAQ 100 Index',
  '^DJI': 'Dow Jones Industrial',
  '^RUT': 'Russell 2000 Index',
  '^VIX': 'CBOE Volatility Index',
  'EURUSD=X': 'Euro / US Dollar',
  'GBPUSD=X': 'British Pound / US Dollar',
  'USDJPY=X': 'US Dollar / Japanese Yen',
  'AUDUSD=X': 'Australian Dollar / USD',
  'USDCAD=X': 'US Dollar / Canadian Dollar',
  'USDCHF=X': 'US Dollar / Swiss Franc',
  'GC=F': 'Gold Futures',
  'SI=F': 'Silver Futures',
  'CL=F': 'Crude Oil Futures',
  'NG=F': 'Natural Gas Futures',
  'ES=F': 'E-Mini S&P 500 Futures',
  'NQ=F': 'E-Mini Nasdaq-100 Futures',
});

/** Clean human-readable subtitle for a symbol before/without a quote name. */
export function fallbackNameFor(full, explicitName = '', fallbackSource = '') {
  const fullStr = typeof full === 'string' ? full : '';
  const colon = fullStr.indexOf(':');
  const source = colon === -1 ? '' : fullStr.slice(0, colon).toUpperCase();
  const rawFull = (colon === -1 ? fullStr : fullStr.slice(colon + 1)).trim().toUpperCase();
  const raw = rawFull.replace(/^(US|HK|SH|SZ|SG)\./, '');
  const trimmedExplicit = explicitName ? String(explicitName).trim() : '';
  const explicitUpper = trimmedExplicit.toUpperCase();
  const isRawCodeName = !trimmedExplicit
    || explicitUpper === rawFull
    || explicitUpper === raw
    || explicitUpper === fullStr.toUpperCase();
  if (!isRawCodeName) return trimmedExplicit;
  if (!fullStr) return fallbackSource || '';
  if (KNOWN_NAMES[raw]) return KNOWN_NAMES[raw];
  const logoSym = logoSymbolFor(fullStr);
  if (logoSym && KNOWN_NAMES[logoSym]) {
    if (CRYPTO_SOURCES.has(source)) {
      if (raw.includes('.P') || source.endsWith('F')) return `${KNOWN_NAMES[logoSym]} Perpetual`;
      return `${KNOWN_NAMES[logoSym]} / Tether`;
    }
    return KNOWN_NAMES[logoSym];
  }
  return fallbackSource || '';
}

const BADGE_PALETTE = [
  ['#1d4ed8', '#eff6ff'],
  ['#0f766e', '#f0fdfa'],
  ['#4338ca', '#eef2ff'],
  ['#b45309', '#fffbeb'],
  ['#be123c', '#fff1f2'],
  ['#6d28d9', '#f5f3ff'],
  ['#0369a1', '#f0f9ff'],
  ['#15803d', '#f0fdf4'],
];

const SPECIAL_BADGES = Object.freeze({
  '^GSPC': { label: '500', bg: '#c81e2b', fg: '#ffffff', kind: 'index' },
  '^IXIC': { label: 'NDQ', bg: '#0077b6', fg: '#ffffff', kind: 'index' },
  '^NDX': { label: '100', bg: '#0077b6', fg: '#ffffff', kind: 'index' },
  '^DJI': { label: '30', bg: '#1d4ed8', fg: '#ffffff', kind: 'index' },
  '^VIX': { label: 'VIX', bg: '#7c3aed', fg: '#ffffff', kind: 'index' },
  'GC=F': { label: 'Au', bg: '#b45309', fg: '#fef3c7', kind: 'commodity' },
  'SI=F': { label: 'Ag', bg: '#475569', fg: '#f8fafc', kind: 'commodity' },
  'CL=F': { label: 'OIL', bg: '#1e293b', fg: '#f8fafc', kind: 'commodity' },
  'EURUSD=X': { label: '€/$', bg: '#1e3a8a', fg: '#dbeafe', kind: 'fx' },
  'GBPUSD=X': { label: '£/$', bg: '#312e81', fg: '#e0e7ff', kind: 'fx' },
  'USDJPY=X': { label: '$/¥', bg: '#881337', fg: '#ffe4e6', kind: 'fx' },
  BTC: { label: '₿', bg: '#f7931a', fg: '#ffffff', kind: 'crypto' },
  ETH: { label: 'Ξ', bg: '#627eea', fg: '#ffffff', kind: 'crypto' },
  SOL: { label: 'S', bg: '#141928', fg: '#14f195', kind: 'crypto' },
});

function hashIndex(str, mod) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % mod;
}

/**
 * Deterministic circular icon metadata for any symbol when no PNG is available or while loading.
 */
export function fallbackBadgeFor(full) {
  const colon = String(full || '').indexOf(':');
  const raw = (colon === -1 ? String(full || '') : String(full).slice(colon + 1))
    .trim()
    .toUpperCase()
    .replace(/^(US|HK|SH|SZ|SG)\./, '');
  if (SPECIAL_BADGES[raw]) return SPECIAL_BADGES[raw];

  const logoSym = logoSymbolFor(full);
  if (logoSym && SPECIAL_BADGES[logoSym]) return SPECIAL_BADGES[logoSym];

  if (raw.endsWith('=X')) {
    const clean = raw.replace(/=X$/, '');
    return { label: clean.slice(0, 3) || 'FX', bg: '#0f766e', fg: '#f0fdfa', kind: 'fx' };
  }
  if (raw.endsWith('=F')) {
    const clean = raw.replace(/=F$/, '');
    return { label: clean.slice(0, 3) || 'F', bg: '#92400e', fg: '#fef3c7', kind: 'commodity' };
  }
  if (raw.startsWith('^')) {
    const clean = raw.slice(1);
    return { label: clean.slice(0, 3) || 'IDX', bg: '#1e40af', fg: '#eff6ff', kind: 'index' };
  }

  const key = logoSym || raw || '?';
  const [bg, fg] = BADGE_PALETTE[hashIndex(key, BADGE_PALETTE.length)];
  const label = key.length <= 2 ? key : key.charAt(0);
  return { label, bg, fg, kind: 'equity' };
}

/**
 * Formats a signed numeric delta like TradingView (+2.96, -1.78, +1,963.98).
 */
export function formatSignedDelta(delta, decimals = 2) {
  if (!Number.isFinite(delta)) return '';
  const d = Math.max(0, Math.min(6, Number.isInteger(decimals) ? decimals : 2));
  const eps = 0.5 * Math.pow(10, -d);
  const norm = Math.abs(delta) < eps ? 0 : delta;
  const sign = norm > 0 ? '+' : norm < 0 ? '-' : '';
  const [intPart, fracPart] = Math.abs(norm).toFixed(d).split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fracPart != null ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
}

/**
 * Formats a signed percentage like TradingView (+2.28%, -0.50%).
 */
export function formatSignedPct(pct) {
  if (!Number.isFinite(pct)) return '';
  const norm = Math.abs(pct) < 0.005 ? 0 : pct;
  const sign = norm > 0 ? '+' : norm < 0 ? '-' : '';
  return `${sign}${Math.abs(norm).toFixed(2)}%`;
}
