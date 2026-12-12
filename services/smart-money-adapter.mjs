// T04 Temporary read-only Smart Money adapter.
//
// Terminal never proxies arbitrary StratLab paths. This adapter calls ONLY the fixed,
// allowlisted Smart Money read endpoints below, binds every upstream request to the
// authenticated Terminal principal (session or scoped service credential), validates the
// response against the frozen Zod contract, and degrades gracefully when StratLab is
// unconfigured or unavailable. It is strictly GET/read-only: no mutations, no execution,
// no browser state forks.
import { createHash } from 'node:crypto';
import {
  SAFE_VIEW_ID_RE,
  SMART_MONEY_METRICS,
  SMART_MONEY_VIEWS,
  SMART_MONEY_WINDOWS,
  SmartMoneyEnvelopeSchema,
} from '../types/smart-money.ts';

/** Fixed allowlist of StratLab Smart Money read endpoints (S05 contract). */
export const SMART_MONEY_ENDPOINTS = Object.freeze({
  wallets: '/api/smart-money/wallets',
  signals: '/api/smart-money/signals',
  flow: '/api/smart-money/flow',
  ranking: '/api/smart-money/rankings',
});

export const SMART_MONEY_SOURCE_ID = 'stratlab';
export const SMART_MONEY_SOURCE_LABEL = 'StratLab Smart Money';
const FIXTURE_AS_OF = '2026-03-08T14:30:00Z';
const FIXTURE_INSTRUMENTS = [
  'eq:nasdaq:AAPL',
  'perp:binancef:1000PEPEUSDT',
  'spot:binance:PEPEUSDT',
  'eq:nyse:MSFT',
  'eq:tse:7203.T',
];
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_LIMIT = 100;

function isView(value) {
  return SMART_MONEY_VIEWS.includes(value);
}

function rfc3339(ms) {
  const d = new Date(ms);
  const iso = d.toISOString();
  return iso.endsWith('.000Z') ? iso.slice(0, -5) + 'Z' : iso;
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeBaseUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return { baseUrl: null, reason: null };
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { baseUrl: null, reason: 'STRATLAB_BASE_URL must use http:// or https://.' };
    }
    if (url.username || url.password) {
      return { baseUrl: null, reason: 'STRATLAB_BASE_URL must not embed credentials.' };
    }
    if (url.search || url.hash) {
      return { baseUrl: null, reason: 'STRATLAB_BASE_URL must not include a query or fragment.' };
    }
    const path = url.pathname.replace(/\/+$/, '');
    return { baseUrl: `${url.origin}${path}`, reason: null };
  } catch {
    return { baseUrl: null, reason: 'STRATLAB_BASE_URL is not a valid URL.' };
  }
}

/**
 * Resolves the adapter configuration from the server environment. Never returns the
 * service key to the browser; the key is only used on outbound server requests.
 */
export function resolveSmartMoneyConfig(env = process.env) {
  const { baseUrl, reason } = normalizeBaseUrl(env.STRATLAB_BASE_URL);
  const serviceKey = String(env.STRATLAB_SERVICE_KEY || env.STRATLAB_SMART_MONEY_KEY || '').trim();
  const fake = /^(1|true|yes)$/i.test(String(env.STRATLAB_SMART_MONEY_FAKE || '').trim());
  const timeoutMs = clampInt(env.STRATLAB_SMART_MONEY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 500, 15000);
  return {
    baseUrl,
    serviceKey: serviceKey || null,
    fake,
    timeoutMs,
    configured: Boolean(baseUrl && serviceKey),
    reason,
    endpoints: SMART_MONEY_ENDPOINTS,
  };
}

/**
 * Parses and validates the allowlisted query surface. Unknown params are ignored; a
 * malformed instrumentId is rejected so it can never be forwarded upstream.
 */
export function parseSmartMoneyQuery(searchParams) {
  const limit = clampInt(searchParams.get('limit'), 25, 1, MAX_LIMIT);
  const rawOffset = Number.parseInt(String(searchParams.get('offset') ?? '0'), 10);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const filters = {};

  const instrumentId = String(searchParams.get('instrumentId') || '').trim();
  if (instrumentId) {
    if (!/^[a-z][a-z0-9_-]{0,15}:[a-z0-9._-]{1,32}:[A-Za-z0-9._:/^-]{1,64}$/.test(instrumentId)) {
      return { ok: false, status: 400, code: 'invalid_instrument_id', error: 'Invalid instrumentId.' };
    }
    filters.instrumentId = instrumentId;
  }

  const window = String(searchParams.get('window') || '').trim();
  if (window) {
    if (!SMART_MONEY_WINDOWS.includes(window)) {
      return { ok: false, status: 400, code: 'invalid_window', error: 'Unsupported window.' };
    }
    filters.window = window;
  }

  const direction = String(searchParams.get('direction') || '').trim();
  if (direction) {
    if (!['long', 'short', 'neutral'].includes(direction)) {
      return { ok: false, status: 400, code: 'invalid_direction', error: 'Unsupported direction.' };
    }
    filters.direction = direction;
  }

  const metric = String(searchParams.get('metric') || '').trim();
  if (metric) {
    if (!SMART_MONEY_METRICS.includes(metric)) {
      return { ok: false, status: 400, code: 'invalid_metric', error: 'Unsupported metric.' };
    }
    filters.metric = metric;
  }

  const rawMinScore = searchParams.get('minScore');
  if (rawMinScore !== null && String(rawMinScore).trim() !== '') {
    const n = Number(rawMinScore);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      return { ok: false, status: 400, code: 'invalid_min_score', error: 'minScore must be between 0 and 1.' };
    }
    filters.minScore = n;
  }

  const rawPinned = String(searchParams.get('pinnedOnly') || '').trim().toLowerCase();
  if (rawPinned === '1' || rawPinned === 'true') {
    filters.pinnedOnly = true;
  } else if (rawPinned && rawPinned !== '0' && rawPinned !== 'false') {
    return { ok: false, status: 400, code: 'invalid_pinned_only', error: 'pinnedOnly must be boolean.' };
  }

  const savedViewId = String(searchParams.get('savedViewId') || '').trim();
  if (savedViewId) {
    if (!SAFE_VIEW_ID_RE.test(savedViewId)) {
      return { ok: false, status: 400, code: 'invalid_saved_view_id', error: 'Invalid savedViewId.' };
    }
    filters.savedViewId = savedViewId;
  }

  return { ok: true, query: { limit, offset, filters } };
}

/** Builds the single allowlisted upstream URL for a view; rejects unknown views/params. */
export function buildSmartMoneyUpstreamUrl(config, view, query) {
  if (!isView(view)) throw new Error(`Unknown Smart Money view "${view}".`);
  const endpoint = SMART_MONEY_ENDPOINTS[view];
  if (!endpoint || !config?.baseUrl) throw new Error('Smart Money upstream is not configured.');
  const url = new URL(config.baseUrl + endpoint);
  url.searchParams.set('limit', String(query.limit));
  url.searchParams.set('offset', String(query.offset));
  const f = query.filters || {};
  if (f.instrumentId) url.searchParams.set('instrumentId', f.instrumentId);
  if (f.window) url.searchParams.set('window', f.window);
  if (f.direction) url.searchParams.set('direction', f.direction);
  if (f.metric) url.searchParams.set('metric', f.metric);
  if (f.minScore !== undefined) url.searchParams.set('minScore', String(f.minScore));
  if (f.pinnedOnly) url.searchParams.set('pinnedOnly', '1');
  if (f.savedViewId) url.searchParams.set('savedViewId', f.savedViewId);
  return url.toString();
}

function hashTenant(principal) {
  return `tnt_${createHash('sha256').update(String(principal || 'anonymous')).digest('hex').slice(0, 20)}`;
}

function paginate(items, query) {
  const total = items.length;
  const page = items.slice(query.offset, query.offset + query.limit);
  return { page, pagination: { limit: query.limit, offset: query.offset, total, hasMore: query.offset + query.limit < total } };
}

function applyFilters(view, items, filters) {
  let out = items;
  if (filters.instrumentId) out = out.filter((x) => x.instrumentId === filters.instrumentId);
  if (view === 'wallets' && filters.pinnedOnly) out = out.filter((x) => Boolean(x.pinned));
  if (view === 'signals' && filters.direction) out = out.filter((x) => x.direction === filters.direction);
  if (view === 'flow' && filters.metric) out = out.filter((x) => x.metric === filters.metric);
  if (filters.minScore !== undefined) {
    out = out.filter((x) => {
      if (view === 'signals') return (x.confidence?.score ?? 0) >= filters.minScore;
      if (view === 'ranking') return (x.score ?? 0) >= filters.minScore;
      return true;
    });
  }
  return out;
}

function fixturePreferences() {
  return {
    pinnedWallets: ['w-fake-1', 'w-fake-3'],
    savedViews: [
      { id: 'sv-pinned-wallets', name: 'Pinned wallets', view: 'wallets', filters: { pinnedOnly: true } },
      { id: 'sv-high-conviction-long', name: 'High-conviction longs', view: 'signals', filters: { direction: 'long', minScore: 0.55 } },
      { id: 'sv-funding-1h', name: '1h funding radar', view: 'flow', filters: { metric: 'funding_rate', window: '1h' } },
    ],
    alertPreferences: {
      enabled: true,
      minScore: 0.7,
      channels: ['in-app'],
    },
  };
}

function fixtureSource(nowMs) {
  return {
    id: 'stratlab-fake',
    label: 'StratLab Smart Money (deterministic fixture)',
    status: 'ok',
    asOf: FIXTURE_AS_OF,
    fetchedAt: rfc3339(nowMs),
    stale: false,
    latencyMs: 0,
  };
}

function fixtureItems(view) {
  const confidence = (i, semantics = 'inferred_positioning') => ({
    score: Math.min(0.95, 0.5 + i * 0.05),
    semantics,
  });
  if (view === 'wallets') {
    const pinnedSet = new Set(fixturePreferences().pinnedWallets);
    return FIXTURE_INSTRUMENTS.map((instrumentId, i) => ({
      sourceEventId: `fixture-wallet-${i + 1}`,
      walletId: `w-fake-${i + 1}`,
      label: `Fixture wallet ${i + 1}`,
      chain: 'fixture',
      tags: i % 2 === 0 ? ['fixture', 'large'] : ['fixture'],
      pinned: pinnedSet.has(`w-fake-${i + 1}`),
      instrumentId,
      equityUsd: 1_000_000 * (i + 1),
      pnl24hUsd: (i % 2 === 0 ? 1 : -1) * 12_500 * (i + 1),
      netFlowUsd: (i % 3 === 0 ? -1 : 1) * 250_000 * (i + 1),
      winRate: 0.5 + i * 0.05,
      lastActivityAt: rfc3339(Date.parse(FIXTURE_AS_OF) - i * 60_000),
      observedAt: rfc3339(Date.parse(FIXTURE_AS_OF) - i * 60_000),
      availableAt: rfc3339(Date.parse(FIXTURE_AS_OF) - i * 60_000 + 30_000),
      positioning: { label: i % 2 === 0 ? 'accumulating (inferred)' : 'distributing (inferred)', confidence: confidence(i) },
    }));
  }
  if (view === 'signals') {
    return FIXTURE_INSTRUMENTS.map((instrumentId, i) => {
      const eventMs = Date.parse(FIXTURE_AS_OF) - i * 300_000;
      const direction = i % 3 === 0 ? 'short' : i % 2 === 0 ? 'neutral' : 'long';
      return {
        sourceEventId: `fixture-signal-${i + 1}`,
        instrumentId,
        observedAt: rfc3339(eventMs),
        availableAt: rfc3339(eventMs + 45_000),
        eventTime: rfc3339(eventMs),
        algorithmVersion: 'fixture-v1',
        rawSourceRef: `fixture:signal:${i + 1}`,
        revision: 1,
        confidence: confidence(i),
        direction,
        label: `${direction.toUpperCase()} fixture signal ${i + 1}`,
        category: ['wallet_activity', 'options_flow', 'derivatives', 'onchain_transfer', 'liquidity'][i % 5],
        strategyId: `fixture-strategy-${(i % 2) + 1}`,
        backtestId: `fixture-backtest-${(i % 2) + 1}`,
        datasetId: 'fixture-dataset-1',
      };
    });
  }
  if (view === 'flow') {
    return SMART_MONEY_METRICS.map((metric, i) => {
      const eventMs = Date.parse(FIXTURE_AS_OF) - i * 300_000;
      return {
        sourceEventId: `fixture-flow-${i + 1}`,
        instrumentId: FIXTURE_INSTRUMENTS[i % FIXTURE_INSTRUMENTS.length],
        observedAt: rfc3339(eventMs),
        availableAt: rfc3339(eventMs + 30_000),
        eventTime: rfc3339(eventMs),
        metric,
        value: metric === 'funding_rate' ? 0.0001 * (i + 1) : 1_000_000 * (i + 1),
        unit: metric === 'funding_rate' ? 'ratio' : metric === 'open_interest' ? 'usd' : 'usd',
        window: '1h',
        changePct: (i % 2 === 0 ? 1 : -1) * (1.5 + i),
        confidence: confidence(i),
      };
    });
  }
  return FIXTURE_INSTRUMENTS.map((instrumentId, i) => ({
    rank: i + 1,
    instrumentId,
    displaySymbol: instrumentId.split(':').pop(),
    score: Math.min(0.95, 0.55 + i * 0.07),
    scoreSemantics: 'inferred_positioning',
    netFlowUsd: (i % 2 === 0 ? 1 : -1) * 2_000_000 * (i + 1),
    changePct: (i % 2 === 0 ? 1 : -1) * (0.5 + i),
    observedAt: rfc3339(Date.parse(FIXTURE_AS_OF) - i * 300_000),
    availableAt: rfc3339(Date.parse(FIXTURE_AS_OF) - i * 300_000 + 30_000),
    sourceEventId: `fixture-ranking-${i + 1}`,
  }));
}

function fixtureEnvelope(view, query, nowMs) {
  const filtered = applyFilters(view, fixtureItems(view), query.filters);
  const { page, pagination } = paginate(filtered, query);
  const envelope = {
    schemaVersion: 1,
    view,
    source: fixtureSource(nowMs),
    filters: query.filters,
    pagination,
    preferences: fixturePreferences(),
    warnings: ['Deterministic fixture data (STRATLAB_SMART_MONEY_FAKE=1); not live StratLab data.'],
  };
  envelope[view] = page;
  return SmartMoneyEnvelopeSchema.parse(envelope);
}

/** Builds a degraded/unavailable envelope so the UI can show a clear state without breaking charts. */
/**
 * @param {string} view
 * @param {{ limit: number, offset: number, filters: Record<string, unknown> }} query
 * @param {{ status?: 'ok' | 'degraded' | 'stale' | 'unavailable', reason?: string, nowMs?: number }} [options]
 */
export function degradedSmartMoneyEnvelope(view, query, { status = 'unavailable', reason, nowMs } = {}) {
  const at = rfc3339(nowMs ?? Date.now());
  const envelope = {
    schemaVersion: 1,
    view,
    source: {
      id: SMART_MONEY_SOURCE_ID,
      label: SMART_MONEY_SOURCE_LABEL,
      status,
      asOf: at,
      fetchedAt: at,
      stale: status === 'stale',
      ...(reason ? { reason: String(reason).slice(0, 240) } : {}),
    },
    filters: query?.filters || {},
    pagination: { limit: query?.limit || 25, offset: query?.offset || 0, total: 0, hasMore: false },
    warnings: reason ? [String(reason).slice(0, 240)] : [],
  };
  envelope[view] = [];
  return SmartMoneyEnvelopeSchema.parse(envelope);
}

async function fetchUpstreamEnvelope(view, query, { config, tenant, fetchImpl, requestId }) {
  const url = buildSmartMoneyUpstreamUrl(config, view, query);
  const headers = {
    Accept: 'application/json',
    'X-Smart-Money-Tenant': tenant,
    ...(requestId ? { 'X-Request-Id': requestId } : {}),
  };
  if (config.serviceKey) headers.Authorization = `Bearer ${config.serviceKey}`;

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    const err = new Error(aborted ? 'StratLab Smart Money request timed out.' : 'StratLab Smart Money is unreachable.');
    err.code = aborted ? 'upstream_timeout' : 'upstream_unreachable';
    throw err;
  }

  if (!response.ok) {
    const err = new Error(`StratLab Smart Money returned HTTP ${response.status}.`);
    err.code = `upstream_http_${response.status}`;
    throw err;
  }

  let body;
  try {
    body = await response.json();
  } catch {
    const err = new Error('StratLab Smart Money returned invalid JSON.');
    err.code = 'invalid_upstream_json';
    throw err;
  }

  const parsed = SmartMoneyEnvelopeSchema.safeParse(body);
  if (!parsed.success) {
    const err = new Error('StratLab Smart Money response did not match the frozen contract.');
    err.code = 'invalid_upstream_contract';
    throw err;
  }
  if (parsed.data.view !== view) {
    const err = new Error('StratLab Smart Money response view does not match the requested view.');
    err.code = 'upstream_view_mismatch';
    throw err;
  }
  return parsed.data;
}

/**
 * Fetches one allowlisted Smart Money view for a specific authenticated principal.
 * Never throws for upstream failures: returns a degraded envelope instead.
 */
/**
 * @param {string} view
 * @param {{
 *   principal?: string,
 *   query?: { limit: number, offset: number, filters: Record<string, unknown> },
 *   config?: any,
 *   fetchImpl?: typeof fetch,
 *   nowMs?: () => number,
 *   logger?: { warn?: (event: string, fields?: Record<string, unknown>) => void } | null,
 *   requestId?: string | null,
 * }} [options]
 */
export async function getSmartMoneyView(view, {
  principal,
  query,
  config = resolveSmartMoneyConfig(),
  fetchImpl = fetch,
  nowMs = () => Date.now(),
  logger = null,
  requestId = null,
} = {}) {
  if (!isView(view)) throw new Error(`Unknown Smart Money view "${view}".`);
  if (config.fake) return fixtureEnvelope(view, query, nowMs());

  if (!config.configured) {
    return degradedSmartMoneyEnvelope(view, query, {
      status: 'unavailable',
      reason: config.reason || 'StratLab Smart Money is not configured on this Terminal server (set STRATLAB_BASE_URL and a scoped service key).',
      nowMs: nowMs(),
    });
  }

  const tenant = hashTenant(principal);
  try {
    const envelope = await fetchUpstreamEnvelope(view, query, { config, tenant, fetchImpl, requestId });
    return envelope;
  } catch (error) {
    const code = String(error?.code || 'upstream_error');
    logger?.warn?.('smart_money_upstream_failed', { view, code, requestId, tenant });
    return degradedSmartMoneyEnvelope(view, query, {
      status: 'unavailable',
      reason: `StratLab Smart Money is unavailable (${code}). Charts and market feeds are unaffected.`,
      nowMs: nowMs(),
    });
  }
}

/**
 * Creates the Terminal route handler for the four allowlisted Smart Money views.
 * Authentication, CSRF, CORS, and method gating are enforced by the route registry
 * (`private-read`); this handler only parses filters and delegates to the adapter.
 */
/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   nowMs?: () => number,
 *   logger?: any,
 *   sendJson?: ((res: any, status: number, body: unknown) => void) | null,
 *   principalFor?: (req: any) => string | null,
 * }} [options]
 */
export function createSmartMoneyRoutes({
  env = process.env,
  fetchImpl = fetch,
  nowMs = () => Date.now(),
  logger = null,
  sendJson = null,
  principalFor = () => null,
} = {}) {
  const prefix = '/api/smart-money/';

  return async function handleSmartMoney(url, req, res) {
    if (!url.pathname.startsWith(prefix)) return false;
    const rawView = url.pathname.slice(prefix.length);
    const view = rawView === 'rankings' ? 'ranking' : rawView;
    if (!isView(view)) return false;
    if (req.method !== 'GET') return false;

    const requestId = String(req._requestId || req.headers['x-request-id'] || '').slice(0, 64) || null;
    const principal = principalFor(req);
    if (!principal) {
      sendJson?.(res, 401, { error: 'Authentication required.', requestId });
      return true;
    }

    const proxyFlag = String(env.SMART_MONEY_PROXY_ENABLED ?? '1').trim().toLowerCase();
    if (proxyFlag === '0' || proxyFlag === 'false' || proxyFlag === 'off') {
      sendJson?.(res, 410, {
        error: 'The temporary Smart Money proxy has been retired. Use the portable Smart Money module endpoints instead.',
        code: 'smart_money_proxy_retired',
        replacement: `/api/v1/modules/smart-money/${view}`,
        requestId,
      });
      return true;
    }

    const parsed = parseSmartMoneyQuery(url.searchParams);
    if (!parsed.ok) {
      sendJson?.(res, parsed.status, { error: parsed.error, code: parsed.code, requestId });
      return true;
    }

    const envelope = await getSmartMoneyView(view, {
      principal,
      query: parsed.query,
      config: resolveSmartMoneyConfig(env),
      fetchImpl,
      nowMs,
      logger,
      requestId,
    });
    sendJson?.(res, 200, envelope);
    return true;
  };
}
