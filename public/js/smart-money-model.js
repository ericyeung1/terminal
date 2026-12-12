// @ts-check
// Pure Smart Money helpers shared by the panel, deterministic tests, and deep-link flows.
// No DOM access here so Node can import it directly. Time conversion always goes through
// public/js/time-adapter.js (RFC3339 UTC in, integer epoch SECONDS out).

import { rfc3339ToEpochSeconds } from './time-adapter.js';
import { buildStratLabUrl, buildWorkspacePath, resolveCanonicalInstrumentId } from './research-links.js';

const SAFE_INSTRUMENT_ID_RE = /^[a-z][a-z0-9_-]{0,15}:[a-z0-9._-]{1,32}:[A-Za-z0-9._:/^-]{1,64}$/;

/** @param {unknown} value */
export function isSafeInstrumentId(value) {
  return typeof value === 'string' && SAFE_INSTRUMENT_ID_RE.test(value.trim());
}

/**
 * Converts a canonical Smart Money/StratLab signal into a chart marker.
 * Uses `eventTime ?? observedAt` for display `time` (epoch seconds) and preserves
 * `availableAt`, `instrumentId`, and research IDs so availability never masquerades as event time.
 * @param {Record<string, any>} signal
 * @returns {Record<string, any> | null}
 */
export function signalToChartMarker(signal) {
  if (!signal || typeof signal !== 'object') return null;
  const instrumentId = typeof signal.instrumentId === 'string' ? signal.instrumentId.trim() : '';
  if (!isSafeInstrumentId(instrumentId)) return null;
  const displayInstant = signal.eventTime || signal.observedAt;
  let time;
  try {
    time = rfc3339ToEpochSeconds(displayInstant);
  } catch {
    return null;
  }

  const direction = signal.direction;
  const position = signal.position || (direction === 'long' ? 'belowBar' : direction === 'short' ? 'aboveBar' : 'inBar');
  const shape = signal.shape || (direction === 'long' ? 'arrowUp' : direction === 'short' ? 'arrowDown' : 'circle');
  const color = signal.color || (direction === 'long' ? '#26a69a' : direction === 'short' ? '#ef5350' : '#2962ff');
  const score = signal.confidence && Number.isFinite(signal.confidence.score) ? Math.round(signal.confidence.score * 100) : null;

  return {
    id: signal.sourceEventId || signal.id || `smart-money-${time}`,
    instrumentId,
    time,
    eventTime: signal.eventTime || signal.observedAt,
    availableAt: signal.availableAt,
    position,
    shape,
    color,
    text: signal.label || `${direction ? String(direction).toUpperCase() : 'SIGNAL'}${score != null ? ` (${score}%)` : ''}`,
    ...(signal.strategyId ? { strategyId: signal.strategyId } : {}),
    ...(signal.backtestId ? { backtestId: signal.backtestId } : {}),
    ...(signal.datasetId ? { datasetId: signal.datasetId } : {}),
  };
}

/**
 * Resolves the chart target for a signal: provider-qualified symbol, canonical instrumentId,
 * display epoch seconds, and signal id. Returns null when the instrumentId is unsafe.
 * @param {Record<string, any>} signal
 */
export function resolveSignalChartTarget(signal) {
  const marker = signalToChartMarker(signal);
  if (!marker) return null;
  const symbol = resolveCanonicalInstrumentId(marker.instrumentId);
  if (!symbol) return null;
  return {
    instrumentId: marker.instrumentId,
    symbol,
    time: marker.time,
    signalId: marker.id,
    marker,
  };
}

/**
 * Validates StratLab research deep links for a signal using canonical, safe IDs.
 * Unsafe ids/base URLs produce null (never an open redirect or javascript: URL).
 * @param {Record<string, any>} signal
 * @param {{ baseUrl?: string, returnTo?: string | null }} [options]
 */
export function buildSignalResearchLinks(signal, { baseUrl = '', returnTo = null } = {}) {
  /** @param {'strategy' | 'backtest' | 'dataset'} kind @param {string} id */
  const make = (kind, id) => (id ? buildStratLabUrl(kind, id, { baseUrl, returnTo }) : null);
  return {
    strategy: make('strategy', signal?.strategyId),
    backtest: make('backtest', signal?.backtestId),
    dataset: make('dataset', signal?.datasetId),
  };
}

/**
 * @param {Record<string, any>} signal
 * @param {{ baseUrl?: string, returnTo?: string | null, tf?: string }} [options]
 */
export function buildSignalWorkspacePath(signal, { baseUrl = '', returnTo = null, tf = '' } = {}) {
  const marker = signalToChartMarker(signal);
  if (!marker) return null;
  const workspacePath = buildWorkspacePath({
    instrumentId: marker.instrumentId,
    tf: tf || undefined,
    at: marker.eventTime,
    signalId: marker.id,
  });
  return { workspacePath, research: buildSignalResearchLinks(signal, { baseUrl, returnTo }) };
}

/**
 * Returns the winning version of a duplicated event: higher `revision` wins, otherwise the
 * later `availableAt` wins. Stable for equal versions.
 * @param {Record<string, any>} candidate
 * @param {Record<string, any>} previous
 */
function eventWins(candidate, previous) {
  const cr = Number(candidate.revision);
  const pr = Number(previous.revision);
  if (Number.isFinite(cr) && Number.isFinite(pr) && cr !== pr) return cr > pr;
  const ca = Date.parse(candidate.availableAt || '') || 0;
  const pa = Date.parse(previous.availableAt || '') || 0;
  return ca >= pa;
}

/**
 * Deduplicates Smart Money events by `sourceEventId` across reconnects/polls.
 * Existing order is preserved; new ids are appended; revisions replace older copies.
 * @param {Array<Record<string, any>>} existing
 * @param {Array<Record<string, any>>} incoming
 * @returns {Array<Record<string, any>>}
 */
export function mergeSmartMoneyEvents(existing, incoming) {
  /** @type {Map<string, Record<string, any>>} */
  const map = new Map();
  for (const item of Array.isArray(existing) ? existing : []) {
    if (item && item.sourceEventId) map.set(String(item.sourceEventId), item);
  }
  for (const item of Array.isArray(incoming) ? incoming : []) {
    if (!item || !item.sourceEventId) continue;
    const id = String(item.sourceEventId);
    const previous = map.get(id);
    if (!previous || eventWins(item, previous)) map.set(id, item);
  }
  return [...map.values()];
}

/**
 * Human-readable freshness/status for the panel header (never claims live if stale/unavailable).
 * @param {Record<string, any> | null | undefined} source
 * @param {number} [nowMs]
 */
export function describeFreshness(source, nowMs = Date.now()) {
  const status = source?.status || 'unavailable';
  const stale = Boolean(source?.stale) || status === 'stale';
  const fetchedMs = source?.fetchedAt ? Date.parse(source.fetchedAt) : Number.NaN;
  const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, nowMs - fetchedMs) : null;
  const ageText = ageMs == null
    ? 'unknown age'
    : ageMs < 60_000
      ? `${Math.round(ageMs / 1000)}s ago`
      : ageMs < 3_600_000
        ? `${Math.round(ageMs / 60_000)}m ago`
        : `${Math.round(ageMs / 3_600_000)}h ago`;
  const label = status === 'unavailable'
    ? 'Unavailable'
    : stale
      ? 'Stale'
      : status === 'degraded'
        ? 'Degraded'
        : 'Fresh';
  const tone = status === 'unavailable' || stale || status === 'degraded' ? 'warn' : 'ok';
  return { label, tone, stale, ageText, fetchedAt: source?.fetchedAt || null, asOf: source?.asOf || null };
}

/**
 * Formats a flow value with its contract unit and window, plus a meaning note.
 * @param {Record<string, any>} row
 */
export function describeFlowMetric(row) {
  const metric = String(row?.metric || '');
  const value = Number(row?.value);
  const unit = String(row?.unit || '');
  let formatted;
  if (metric === 'funding_rate') formatted = Number.isFinite(value) ? value.toFixed(5) : '—';
  else if (Number.isFinite(value)) formatted = `${value < 0 ? '−' : ''}$${Math.abs(value).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  else formatted = '—';
  const meaning = {
    net_flow_usd: 'Net US-dollar flow observed on the source venue.',
    open_interest: 'Open interest level reported by the source.',
    funding_rate: 'Perpetual funding rate (positive = longs pay shorts).',
    long_short_ratio: 'Reported long/short account ratio.',
    put_call_ratio: 'Reported options put/call ratio.',
    perp_basis: 'Perpetual premium/discount versus spot.',
  }[metric] || 'Source-reported derivative metric.';
  return { formatted, unit, meaning };
}

/**
 * Resolves a source-owned saved view into a normalized UI filter state without forking
 * operational state. Returns null if the savedViewId is not found.
 * @param {Array<Record<string, any>>} savedViews
 * @param {string} savedViewId
 */
export function resolveSavedView(savedViews, savedViewId) {
  if (!Array.isArray(savedViews) || !savedViewId) return null;
  const match = savedViews.find((v) => v && v.id === savedViewId);
  if (!match) return null;
  const f = match.filters || {};
  return {
    id: String(match.id),
    name: String(match.name || match.id),
    view: String(match.view || 'signals'),
    filters: {
      instrumentId: f.instrumentId ? String(f.instrumentId) : '',
      window: f.window ? String(f.window) : '',
      direction: f.direction ? String(f.direction) : '',
      metric: f.metric ? String(f.metric) : '',
      minScore: f.minScore != null ? String(f.minScore) : '',
      pinnedOnly: Boolean(f.pinnedOnly),
      savedViewId: String(match.id),
    },
  };
}

/**
 * Checks whether a wallet is pinned according to either the row flag or the source-owned
 * preferences list (`preferences.pinnedWallets`).
 * @param {Record<string, any>} wallet
 * @param {readonly string[]} pinnedWallets
 */
export function isWalletPinned(wallet, pinnedWallets = []) {
  if (!wallet || typeof wallet !== 'object') return false;
  if (wallet.pinned === true) return true;
  if (!wallet.walletId || !Array.isArray(pinnedWallets)) return false;
  return pinnedWallets.includes(String(wallet.walletId));
}

