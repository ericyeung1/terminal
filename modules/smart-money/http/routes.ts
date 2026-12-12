// Authenticated HTTP surface for the portable Smart Money module, mounted by the module registry.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModuleRouteSpec } from '../../../http/module-registry.ts';
import { SAFE_INSTRUMENT_ID_RE } from '../../../types/contracts.ts';
import type { SmartMoneyApplication } from '../application/service.ts';
import type { Clock, SignalFilters, SmartMoneyStore, WalletFilters } from '../application/ports.ts';
import { SNAPSHOT_KIND, SnapshotRequestError, type SnapshotExportParams } from '../application/snapshots.ts';

type SendJson = (res: ServerResponse, status: number, body: unknown) => void;

export interface SmartMoneyHttpContext {
  application: SmartMoneyApplication;
  store: SmartMoneyStore;
  clock: Clock;
  health(): unknown;
  staleMs: number;
  algorithmVersion: string;
  feedSourceId: string;
  synthetic: boolean;
}

export interface SmartMoneyExportAuthorization {
  ok: boolean;
  status?: number;
  reason?: string;
  principal?: string;
}

export interface SmartMoneyHttpOptions {
  getContext(): SmartMoneyHttpContext | null;
  sendJson: SendJson;
  principalFor(req: IncomingMessage): string | null;
  /** Scoped export authorization (service/user). Falls back to principalFor when omitted. */
  authorizeExport?(req: IncomingMessage): SmartMoneyExportAuthorization;
}

function tenantFor(principal: string): string {
  return `tnt_${createHash('sha256').update(principal).digest('hex').slice(0, 24)}`;
}

function intParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const raw = params.get(name);
  if (raw === null || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseSignalFilters(params: URLSearchParams): SignalFilters | { error: string; code: string } {
  const filters: SignalFilters = {
    limit: intParam(params, 'limit', 25, 1, 100),
    offset: intParam(params, 'offset', 0, 0, 100000),
  };
  const instrumentId = String(params.get('instrumentId') || '').trim();
  if (instrumentId) {
    if (!SAFE_INSTRUMENT_ID_RE.test(instrumentId)) return { error: 'Invalid instrumentId.', code: 'invalid_instrument_id' };
    filters.instrumentId = instrumentId;
  }
  const direction = String(params.get('direction') || '').trim();
  if (direction) {
    if (!['long', 'short', 'neutral'].includes(direction)) return { error: 'Unsupported direction.', code: 'invalid_direction' };
    filters.direction = direction as SignalFilters['direction'];
  }
  const minScore = params.get('minScore');
  if (minScore !== null && String(minScore).trim() !== '') {
    const n = Number(minScore);
    if (!Number.isFinite(n) || n < 0 || n > 1) return { error: 'minScore must be between 0 and 1.', code: 'invalid_min_score' };
    filters.minScore = n;
  }
  return filters;
}

function parseWalletFilters(params: URLSearchParams): WalletFilters | { error: string; code: string } {
  const filters: WalletFilters = {
    limit: intParam(params, 'limit', 25, 1, 100),
    offset: intParam(params, 'offset', 0, 0, 100000),
  };
  const instrumentId = String(params.get('instrumentId') || '').trim();
  if (instrumentId) {
    if (!SAFE_INSTRUMENT_ID_RE.test(instrumentId)) return { error: 'Invalid instrumentId.', code: 'invalid_instrument_id' };
    filters.instrumentId = instrumentId;
  }
  const chain = String(params.get('chain') || '').trim();
  if (chain) filters.chain = chain.slice(0, 32);
  return filters;
}

function parseSnapshotParams(params: URLSearchParams): SnapshotExportParams {
  const limitRaw = params.get('limit');
  const limit = limitRaw === null || limitRaw === '' ? undefined : Number.parseInt(limitRaw, 10);
  const gapRaw = params.get('gapThresholdMs');
  const gapThresholdMs = gapRaw === null || gapRaw === '' ? undefined : Number.parseInt(gapRaw, 10);
  return {
    decisionTime: params.get('decisionTime'),
    from: params.get('from'),
    to: params.get('to'),
    limit: Number.isFinite(limit as number) ? Math.min(5000, Math.max(1, limit as number)) : undefined,
    gapThresholdMs: Number.isFinite(gapThresholdMs as number) ? Math.max(0, gapThresholdMs as number) : undefined,
    includeWallets: params.get('includeWallets') !== '0' && params.get('includeWallets') !== 'false',
  };
}

export function createSmartMoneyHttpRoutes({
  getContext,
  sendJson,
  principalFor,
  authorizeExport,
}: SmartMoneyHttpOptions): ModuleRouteSpec[] {
  const requireContext = (req: IncomingMessage, res: ServerResponse): { ctx: SmartMoneyHttpContext; tenant: string } | null => {
    const ctx = getContext();
    if (!ctx) {
      sendJson(res, 503, { error: 'Smart Money module is not running.' });
      return null;
    }
    const principal = principalFor(req);
    if (!principal) {
      sendJson(res, 401, { error: 'Authentication required.' });
      return null;
    }
    return { ctx, tenant: tenantFor(principal) };
  };

  const requireExport = (req: IncomingMessage, res: ServerResponse): { ctx: SmartMoneyHttpContext; tenant: string } | null => {
    const ctx = getContext();
    if (!ctx) {
      sendJson(res, 503, { error: 'Smart Money module is not running.' });
      return null;
    }
    if (authorizeExport) {
      const decision = authorizeExport(req);
      if (!decision.ok) {
        sendJson(res, decision.status ?? 401, { error: decision.reason || 'Authentication required.' });
        return null;
      }
      if (!decision.principal) {
        sendJson(res, 401, { error: 'Authentication required.' });
        return null;
      }
      return { ctx, tenant: tenantFor(decision.principal) };
    }
    const principal = principalFor(req);
    if (!principal) {
      sendJson(res, 401, { error: 'Authentication required.' });
      return null;
    }
    return { ctx, tenant: tenantFor(principal) };
  };

  const sourceFor = (ctx: SmartMoneyHttpContext) => {
    const nowMs = ctx.clock.nowMs();
    const feed = ctx.store.getFeedState(ctx.feedSourceId);
    const availableMs = feed?.lastEventMs ?? null;
    const ageMs = availableMs == null ? null : Math.max(0, nowMs - availableMs);
    const stale = ageMs == null ? true : ageMs > ctx.staleMs;
    return {
      id: 'smart-money-module',
      label: 'Terminal Smart Money',
      status: feed ? (stale ? 'stale' : 'ok') : 'degraded',
      asOf: feed?.lastAvailableAt || ctx.clock.nowIso(),
      fetchedAt: ctx.clock.nowIso(),
      stale,
      reason: feed ? (stale ? 'Collector feed is older than the staleness threshold.' : undefined) : 'No collector feed has been recorded yet.',
    };
  };

  const envelope = (
    ctx: SmartMoneyHttpContext,
    view: string,
    filters: object,
    pagination: { limit: number; offset: number; total: number },
    data: Record<string, unknown>,
  ) => ({
    schemaVersion: 1,
    view,
    source: sourceFor(ctx),
    filters,
    pagination: { ...pagination, hasMore: pagination.offset + pagination.limit < pagination.total },
    warnings: [],
    ...data,
  });

  const handleHealth: ModuleRouteSpec['handler'] = (_url, req, res) => {
    const ctx = getContext();
    if (!ctx) {
      sendJson(res, 503, { error: 'Smart Money module is not running.' });
      return true;
    }
    if (!principalFor(req)) {
      sendJson(res, 401, { error: 'Authentication required.' });
      return true;
    }
    sendJson(res, 200, ctx.health());
    return true;
  };

  const handleSignals: ModuleRouteSpec['handler'] = (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const parsed = parseSignalFilters(url.searchParams);
    if ('error' in parsed) {
      sendJson(res, 400, { error: parsed.error, code: parsed.code });
      return true;
    }
    const page = auth.ctx.application.signals.list(auth.tenant, parsed);
    sendJson(res, 200, envelope(auth.ctx, 'signals', parsed, { limit: parsed.limit, offset: parsed.offset, total: page.total }, { signals: page.rows }));
    return true;
  };

  const handleWallets: ModuleRouteSpec['handler'] = (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const parsed = parseWalletFilters(url.searchParams);
    if ('error' in parsed) {
      sendJson(res, 400, { error: parsed.error, code: parsed.code });
      return true;
    }
    const page = auth.ctx.application.wallets.list(auth.tenant, parsed);
    sendJson(res, 200, envelope(auth.ctx, 'wallets', parsed, { limit: parsed.limit, offset: parsed.offset, total: page.total }, { wallets: page.rows }));
    return true;
  };

  const handleRanking: ModuleRouteSpec['handler'] = (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const limit = intParam(url.searchParams, 'limit', 25, 1, 100);
    const rawMin = url.searchParams.get('minScore');
    const minScore = rawMin == null || rawMin === '' ? 0 : Number(rawMin);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      sendJson(res, 400, { error: 'minScore must be between 0 and 1.', code: 'invalid_min_score' });
      return true;
    }
    const ranking = auth.ctx.application.ranking.live(auth.tenant, { limit, minScore });
    sendJson(res, 200, envelope(auth.ctx, 'ranking', { minScore }, { limit, offset: 0, total: ranking.length }, { ranking }));
    return true;
  };

  const handleStream: ModuleRouteSpec['handler'] = (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const origin = (res as ServerResponse & { _privateOrigin?: string | null })._privateOrigin ?? null;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    });
    const lastId = String(req.headers['last-event-id'] || '').trim();
    let lastMs = Number.parseInt(lastId, 10);
    if (!Number.isFinite(lastMs)) {
      const raw = String(url.searchParams.get('afterMs') || '').trim();
      lastMs = Number.parseInt(raw, 10);
    }
    if (!Number.isFinite(lastMs)) lastMs = auth.ctx.clock.nowMs();
    res.write(': connected\n\n');
    let closed = false;
    const send = () => {
      if (closed) return;
      try {
        const rows = auth.ctx.store.listSignalsSince(auth.tenant, lastMs, 100);
        for (const row of rows) {
          const availableMs = Date.parse(row.availableAt);
          if (Number.isFinite(availableMs)) lastMs = Math.max(lastMs, availableMs);
          res.write(`id: ${Number.isFinite(availableMs) ? availableMs : lastMs}\nevent: signal\ndata: ${JSON.stringify(row)}\n\n`);
        }
    } catch {
        res.write('event: error\ndata: {"error":"stream_read_failed"}\n\n');
      }
    };
    send();
    const timer = setInterval(send, 5000);
    timer.unref?.();
    req.on('close', () => { closed = true; clearInterval(timer); });
    return true;
  };

  const handleSnapshotCatalog: ModuleRouteSpec['handler'] = (_url, req, res) => {
    const auth = requireExport(req, res);
    if (!auth) return true;
    const checkpoint = auth.ctx.store.getCheckpoint(auth.ctx.feedSourceId);
    sendJson(res, 200, {
      schemaVersion: 1,
      kind: 'smart-money-snapshot-catalog',
      algorithmVersion: auth.ctx.algorithmVersion,
      exportPath: '/api/v1/modules/smart-money/snapshots/export',
      snapshotKind: SNAPSHOT_KIND,
      synthetic: auth.ctx.synthetic,
      checkpoint: checkpoint
        ? { sourceId: checkpoint.sourceId, cursor: checkpoint.cursor, lastAvailableAt: checkpoint.lastAvailableAt }
        : null,
      query: {
        decisionTime: 'RFC3339 UTC; defaults to now; enforces availableAt <= decisionTime',
        from: 'RFC3339 UTC optional lower bound (inclusive)',
        to: 'RFC3339 UTC optional upper bound (inclusive)',
        limit: '1..5000 records per collection (default 1000)',
        includeWallets: '1|0 (default 1)',
        gapThresholdMs: 'coverage gap threshold in ms (default 300000)',
      },
    });
    return true;
  };

  const handleSnapshotExport: ModuleRouteSpec['handler'] = (url, req, res) => {
    const auth = requireExport(req, res);
    if (!auth) return true;
    const params = parseSnapshotParams(url.searchParams);
    try {
      const snapshot = auth.ctx.application.snapshots.export(auth.tenant, {
        ...params,
        synthetic: auth.ctx.synthetic,
        sourceId: auth.ctx.feedSourceId,
      });
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, snapshot);
    } catch (error) {
      if (error instanceof SnapshotRequestError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
        return true;
      }
      throw error;
    }
    return true;
  };

  return [
    { path: '/api/modules/smart-money/health', method: 'GET', securityClass: 'private-read', handler: handleHealth },
    { path: '/api/modules/smart-money/signals', method: 'GET', securityClass: 'private-read', handler: handleSignals },
    { path: '/api/modules/smart-money/wallets', method: 'GET', securityClass: 'private-read', handler: handleWallets },
    { path: '/api/modules/smart-money/ranking', method: 'GET', securityClass: 'private-read', handler: handleRanking },
    { path: '/api/modules/smart-money/stream', method: 'GET', securityClass: 'private-read', handler: handleStream },
    { path: '/api/modules/smart-money/snapshots', method: 'GET', securityClass: 'private-read', handler: handleSnapshotCatalog },
    { path: '/api/modules/smart-money/snapshots/export', method: 'GET', securityClass: 'private-read', handler: handleSnapshotExport },
  ];
}
