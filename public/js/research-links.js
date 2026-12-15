// @ts-check
// Canonical /workspace deep links, legacy ?s=&tf=&t= compatibility parser,
// canonical instrumentId -> chart symbol mapping, and safe StratLab research links.

import { parseChartTimeInput } from './time-adapter.js';

const SAFE_SYMBOL_RE = /^[A-Z0-9._:/^-]{1,48}$/;
const SAFE_TF_RE = /^[0-9]{1,3}[mhdwMDW]$/;
const SAFE_INSTRUMENT_ID_RE = /^[a-z][a-z0-9_-]{0,15}:[a-z0-9._-]{1,32}:[A-Za-z0-9._:/^-]{1,64}$/;
const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_WORKSPACE_VIEWS = new Set(['workspace', 'smart-money', 'screener', 'heatmap', 'news', 'options', 'replay']);

/** @type {Record<string, string>} */
const VENUE_TO_PROVIDER_PREFIX = {
  nasdaq: 'YAHOO',
  nyse: 'YAHOO',
  arca: 'YAHOO',
  bats: 'YAHOO',
  tse: 'YAHOO',
  lse: 'YAHOO',
  hkex: 'YAHOO',
  yahoo: 'YAHOO',
  moomoo: 'MOOMOO',
  binance: 'BINANCE',
  binancef: 'BINANCEF',
  coinbase: 'COINBASE',
  bybit: 'BYBIT',
  okx: 'OKX',
  oanda: 'OANDA',
  hyperliquid: 'BINANCEF',
};

/**
 * Resolves a canonical instrumentId (e.g. 'eq:nasdaq:AAPL', 'perp:binancef:1000PEPEUSDT',
 * 'spot:binance:PEPEUSDT', 'eq:tse:7203.T') to Wickline's provider-qualified chart symbol.
 * @param {string | null | undefined} instrumentId
 * @returns {string | null}
 */
export function resolveCanonicalInstrumentId(instrumentId) {
  if (!instrumentId || typeof instrumentId !== 'string') return null;
  const trimmed = instrumentId.trim();
  if (!SAFE_INSTRUMENT_ID_RE.test(trimmed)) return null;
  const firstColon = trimmed.indexOf(':');
  const secondColon = trimmed.indexOf(':', firstColon + 1);
  if (firstColon <= 0 || secondColon <= firstColon + 1) return null;
  const assetClass = trimmed.slice(0, firstColon).toLowerCase();
  const venue = trimmed.slice(firstColon + 1, secondColon).toLowerCase();
  const rawSym = trimmed.slice(secondColon + 1).toUpperCase();
  if (!rawSym || !SAFE_SYMBOL_RE.test(rawSym)) return null;

  const prefix = VENUE_TO_PROVIDER_PREFIX[venue]
    || (assetClass === 'perp' || assetClass === 'perpetual' ? 'BINANCEF'
      : assetClass === 'spot' ? 'BINANCE'
        : 'YAHOO');
  return `${prefix}:${rawSym}`;
}

/**
 * Infers a canonical instrumentId from a Wickline chart symbol (e.g. 'YAHOO:AAPL' -> 'eq:yahoo:AAPL',
 * 'BINANCEF:1000PEPEUSDT' -> 'perp:binancef:1000PEPEUSDT').
 * @param {string | null | undefined} chartSymbol
 * @returns {string | null}
 */
export function chartSymbolToCanonicalInstrumentId(chartSymbol) {
  if (!chartSymbol || typeof chartSymbol !== 'string') return null;
  const upper = chartSymbol.trim().toUpperCase();
  const idx = upper.indexOf(':');
  if (idx <= 0) return SAFE_SYMBOL_RE.test(upper) ? `eq:yahoo:${upper}` : null;
  const provider = upper.slice(0, idx).toLowerCase();
  const ticker = upper.slice(idx + 1);
  if (!ticker || !SAFE_SYMBOL_RE.test(ticker)) return null;
  const assetClass = provider === 'binancef'
    ? 'perp'
    : (provider === 'binance' || provider === 'coinbase' || provider === 'bybit' || provider === 'okx')
      ? 'spot'
      : provider === 'oanda'
        ? 'forex'
        : 'eq';
  return `${assetClass}:${provider}:${ticker}`;
}

/**
 * Validates and normalizes an app-relative returnTo path.
 * Strictly rejects external URLs, protocol-relative URLs ('//...'), backslashes,
 * javascript:/data: schemes, and control characters.
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function sanitizeReturnTo(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (!trimmed.startsWith('/')) return null;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
  if (/[\r\n\t\0\\]/.test(trimmed)) return null;
  // Ensure it resolves cleanly to the same dummy origin without changing host/protocol.
  try {
    const parsed = new URL(trimmed, 'https://wickline.local');
    if (parsed.origin !== 'https://wickline.local') return null;
    if (parsed.pathname.includes('..')) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

/**
 * @typedef {Object} WorkspaceLinkParams
 * @property {boolean} isWorkspaceRoute
 * @property {boolean} embed
 * @property {string | null} instrumentId
 * @property {string | null} symbol
 * @property {string | null} view
 * @property {string | null} tf
 * @property {'obsidian' | 'classic' | null} style
 * @property {'dark' | 'light' | null} mode
 * @property {number | null} replayTime
 * @property {string | null} signalId
 * @property {string | null} returnTo
 */

/**
 * Parses BOTH canonical `/workspace?instrumentId=...&tf=...&at=...&signalId=...`
 * and legacy `/?s=...&tf=...&t=<unixSec>` deep links using the single time adapter.
 * @param {string} [pathname]
 * @param {string} [search]
 * @returns {WorkspaceLinkParams}
 */
export function parseWorkspaceLink(pathname = '/', search = '') {
  const p = new URLSearchParams(search || '');
  const isWorkspaceRoute = pathname === '/workspace' || pathname.startsWith('/workspace/');
  const embed = p.get('embed') === '1';

  const rawInst = (p.get('instrumentId') || '').trim();
  const instrumentId = SAFE_INSTRUMENT_ID_RE.test(rawInst) ? rawInst : null;

  const rawSym = (p.get('s') || p.get('symbol') || '').trim().toUpperCase();
  const legacySym = SAFE_SYMBOL_RE.test(rawSym) ? rawSym : null;
  const bareInstSym = !instrumentId && !legacySym && rawInst
    ? (() => {
        const upper = rawInst.toUpperCase();
        if (!SAFE_SYMBOL_RE.test(upper)) return null;
        return upper.includes(':') ? upper : `YAHOO:${upper}`;
      })()
    : null;
  const symbol = (instrumentId ? resolveCanonicalInstrumentId(instrumentId) : null) || legacySym || bareInstSym;

  const rawView = (p.get('view') || '').trim().toLowerCase();
  const view = SAFE_WORKSPACE_VIEWS.has(rawView) ? rawView : null;

  const rawTf = (p.get('tf') || '').trim();
  const tf = SAFE_TF_RE.test(rawTf) ? rawTf : null;

  const rawStyle = (p.get('style') || p.get('theme') || '').trim().toLowerCase();
  const style = (rawStyle === 'obsidian' || rawStyle === 'classic') ? rawStyle : null;

  const rawMode = (p.get('mode') || '').trim().toLowerCase();
  const mode = (rawMode === 'dark' || rawMode === 'light') ? rawMode : null;

  // Canonical `at` (RFC3339 UTC or Unix seconds) or legacy `t`/`time` (Unix seconds only; ms rejected).
  const rawTime = (p.get('at') || p.get('t') || p.get('time') || '').trim();
  const replayTime = rawTime ? parseChartTimeInput(rawTime) : null;

  const rawSignalId = (p.get('signalId') || '').trim();
  const signalId = SAFE_ENTITY_ID_RE.test(rawSignalId) ? rawSignalId : null;

  const returnTo = sanitizeReturnTo(p.get('returnTo'));

  return {
    isWorkspaceRoute,
    embed,
    instrumentId,
    symbol,
    view,
    tf,
    style,
    mode,
    replayTime,
    signalId,
    returnTo,
  };
}

/**
 * Builds a canonical `/workspace?...` relative URL for deep-linking or safe return links.
 * @param {Object} opts
 * @param {string} [opts.instrumentId]
 * @param {string} [opts.tf]
 * @param {string | number} [opts.at]
 * @param {string} [opts.signalId]
 * @returns {string}
 */
export function buildWorkspacePath({ instrumentId, tf, at, signalId } = {}) {
  const params = new URLSearchParams();
  if (instrumentId && SAFE_INSTRUMENT_ID_RE.test(instrumentId.trim())) {
    params.set('instrumentId', instrumentId.trim());
  }
  if (tf && SAFE_TF_RE.test(tf.trim())) {
    params.set('tf', tf.trim());
  }
  if (at !== undefined && at !== null && String(at).trim()) {
    const rawAt = String(at).trim();
    if (parseChartTimeInput(rawAt) !== null) params.set('at', rawAt);
  }
  if (signalId && SAFE_ENTITY_ID_RE.test(signalId.trim())) {
    params.set('signalId', signalId.trim());
  }
  const qs = params.toString();
  return qs ? `/workspace?${qs}` : '/workspace';
}

const STRATLAB_KIND_PATH = {
  strategy: '/research/strategies',
  backtest: '/research/backtests',
  dataset: '/research/datasets',
};

/**
 * Builds a validated deep link to a StratLab strategy, backtest, or dataset page
 * with an optional safe app-relative `returnTo` query parameter.
 * Returns null if kind, id, or baseUrl fails validation.
 * @param {'strategy' | 'backtest' | 'dataset'} kind
 * @param {string} id
 * @param {Object} [options]
 * @param {string} [options.baseUrl]
 * @param {string | null} [options.returnTo]
 * @returns {string | null}
 */
export function buildStratLabUrl(kind, id, { baseUrl = '', returnTo = null } = {}) {
  const prefix = STRATLAB_KIND_PATH[kind];
  if (!prefix) return null;
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!SAFE_ENTITY_ID_RE.test(cleanId)) return null;

  const safeReturn = sanitizeReturnTo(returnTo);
  const pathWithId = `${prefix}/${encodeURIComponent(cleanId)}`;
  const qs = safeReturn ? `?returnTo=${encodeURIComponent(safeReturn)}` : '';

  const rawBase = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!rawBase) {
    // Same-origin relative link when StratLab is reverse-proxied on the same host.
    return `${pathWithId}${qs}`;
  }
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const baseClean = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    return `${baseClean}${pathWithId}${qs}`;
  } catch {
    return null;
  }
}
