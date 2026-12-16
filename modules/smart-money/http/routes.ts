// Authenticated HTTP surface for the portable Smart Money module, mounted by the module registry.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModuleRouteSpec } from '../../../http/module-registry.ts';
import { SAFE_INSTRUMENT_ID_RE } from '../../../types/contracts.ts';
import type { SmartMoneyFlowMetric, SmartMoneySignal } from '../../../types/smart-money.ts';
import type { SmartMoneyApplication } from '../application/service.ts';
import type { Clock, SignalFilters, SmartMoneyStore, WalletFilters } from '../application/ports.ts';
import { SNAPSHOT_KIND, SnapshotRequestError, type SnapshotExportParams } from '../application/snapshots.ts';
import { computeLiveRanking } from '../domain/ranking.ts';
import type { HistoricalReplaySnapshot, SmartMoneySeriesResult } from '../adapters/historical-replay-provider.ts';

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
  collectorTenantId?: string;
  listFlowMetrics?: (filters: {
    instrumentId?: string;
    metric?: string;
    window?: string;
    asOfMs?: number;
    limit: number;
    offset: number;
  }) => { rows: SmartMoneyFlowMetric[]; total: number };
  fetchReplaySnapshot?: (
    asOfMs: number,
    options?: { instrumentId?: string; chartSymbol?: string },
  ) => Promise<HistoricalReplaySnapshot | null>;
  fetchSeries?: (
    symbol: string,
    options?: { fromMs?: number; toMs?: number },
  ) => Promise<SmartMoneySeriesResult | null>;
  getWarnings?: () => string[];
  addTrackedWallet?: (input: { chain: string; address: string; label: string; category?: string }) => Promise<unknown>;
  deleteTrackedWallet?: (walletId: string) => Promise<boolean>;
  triggerRefresh?: () => Promise<unknown>;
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

function parseAsOfMs(params: URLSearchParams): { asOfMs?: number } | { error: string; code: string } {
  const raw = String(params.get('asOf') || '').trim();
  if (!raw) return {};
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return { error: 'Invalid asOf timestamp.', code: 'invalid_as_of' };
    const ms = n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    return { asOfMs: ms };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { error: 'Invalid asOf timestamp.', code: 'invalid_as_of' };
  }
  return { asOfMs: parsed };
}

function parseSignalFilters(params: URLSearchParams): SignalFilters | { error: string; code: string } {
  const asOf = parseAsOfMs(params);
  if ('error' in asOf) return asOf;
  const filters: SignalFilters = {
    limit: intParam(params, 'limit', 25, 1, 100),
    offset: intParam(params, 'offset', 0, 0, 100000),
    ...(asOf.asOfMs !== undefined ? { asOfMs: asOf.asOfMs } : {}),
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
  const actionableRaw = String(params.get('actionableOnly') || '').trim().toLowerCase();
  if (actionableRaw === '1' || actionableRaw === 'true') {
    filters.actionableOnly = true;
  }
  return filters;
}

function parseWalletFilters(params: URLSearchParams): WalletFilters | { error: string; code: string } {
  const asOf = parseAsOfMs(params);
  if ('error' in asOf) return asOf;
  const filters: WalletFilters = {
    limit: intParam(params, 'limit', 25, 1, 100),
    offset: intParam(params, 'offset', 0, 0, 100000),
    ...(asOf.asOfMs !== undefined ? { asOfMs: asOf.asOfMs } : {}),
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

  const sourceFor = (ctx: SmartMoneyHttpContext, asOfMs?: number, replaySources?: string[]) => {
    const nowMs = ctx.clock.nowMs();
    const feed = ctx.store.getFeedState(ctx.feedSourceId);
    const availableMs = feed?.lastEventMs ?? null;
    const ageMs = availableMs == null ? null : Math.max(0, nowMs - availableMs);
    const stale = asOfMs !== undefined ? false : (ageMs == null ? true : ageMs > ctx.staleMs);
    const replayLabel = replaySources && replaySources.length > 0
      ? `Exchange Replay (${replaySources.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(' · ')})`
      : (ctx.feedSourceId === 'smart-money-multichain-live' ? 'Terminal Multi-Chain Smart Money' : 'Terminal Smart Money');
    return {
      id: ctx.feedSourceId === 'smart-money-multichain-live' ? 'smart-money-multichain-live' : 'smart-money-module',
      label: asOfMs !== undefined ? replayLabel : (ctx.feedSourceId === 'smart-money-multichain-live' ? 'Terminal Multi-Chain Smart Money' : 'Terminal Smart Money'),
      status: asOfMs !== undefined ? 'ok' : (feed ? (stale ? 'stale' : 'ok') : 'degraded'),
      asOf: asOfMs !== undefined ? new Date(asOfMs).toISOString() : (feed?.lastAvailableAt || ctx.clock.nowIso()),
      fetchedAt: ctx.clock.nowIso(),
      stale,
      reason: asOfMs !== undefined
        ? undefined
        : (feed ? (stale ? 'Collector feed is older than the staleness threshold.' : undefined) : 'No collector feed has been recorded yet.'),
    };
  };

  const readJsonBody = (req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error('Request body too large.'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
        } catch {
          reject(new Error('Invalid JSON body.'));
        }
      });
      req.on('error', reject);
    });

  const envelope = (
    ctx: SmartMoneyHttpContext,
    view: string,
    filters: object,
    pagination: { limit: number; offset: number; total: number },
    data: Record<string, unknown>,
    asOfMs?: number,
    replayMeta?: { sources?: string[]; warnings?: string[] },
  ) => ({
    schemaVersion: 1,
    view,
    source: sourceFor(ctx, asOfMs, replayMeta?.sources),
    ...(asOfMs !== undefined
      ? {
          replay: {
            active: true,
            asOf: new Date(asOfMs).toISOString(),
            asOfMs,
            ...(replayMeta?.sources?.length ? { sources: replayMeta.sources } : {}),
          },
        }
      : {}),
    filters,
    pagination: { ...pagination, hasMore: pagination.offset + pagination.limit < pagination.total },
    warnings: replayMeta?.warnings ?? (ctx.getWarnings?.() ?? []),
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

  const mergeByEventId = <T extends { sourceEventId: string; availableAt: string }>(local: T[], remote: T[]): T[] => {
    const byId = new Map<string, T>();
    for (const item of local) byId.set(item.sourceEventId, item);
    for (const item of remote) {
      if (!byId.has(item.sourceEventId)) byId.set(item.sourceEventId, item);
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.availableAt) - Date.parse(a.availableAt));
  };

  const handleSignals: ModuleRouteSpec['handler'] = async (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const parsed = parseSignalFilters(url.searchParams);
    if ('error' in parsed) {
      sendJson(res, 400, { error: parsed.error, code: parsed.code });
      return true;
    }
    let page = auth.ctx.application.signals.list(auth.tenant, parsed);
    if (page.total === 0 && auth.ctx.collectorTenantId && auth.ctx.collectorTenantId !== auth.tenant) {
      page = auth.ctx.application.signals.list(auth.ctx.collectorTenantId, parsed);
    }
    let replayMeta: { sources?: string[]; warnings?: string[] } | undefined;
    if (
      parsed.asOfMs !== undefined
      && auth.ctx.fetchReplaySnapshot
      && (page.total === 0 || parsed.asOfMs < auth.ctx.clock.nowMs() - 10 * 60_000)
    ) {
      const chartSymbol = String(url.searchParams.get('chartSymbol') || '').trim().slice(0, 48) || undefined;
      const snap = await auth.ctx.fetchReplaySnapshot(parsed.asOfMs, {
        instrumentId: parsed.instrumentId,
        chartSymbol,
      });
      if (snap) {
        replayMeta = { sources: snap.activeSources, warnings: snap.warnings };
        const filteredRemote = snap.signals.filter((s: SmartMoneySignal) => {
          if (parsed.instrumentId && s.instrumentId !== parsed.instrumentId) return false;
          if (parsed.direction && s.direction !== parsed.direction) return false;
          if (parsed.minScore !== undefined && s.confidence.score < parsed.minScore) return false;
          if (parsed.actionableOnly && ((s.direction !== 'long' && s.direction !== 'short') || s.confidence.score < 0.6)) return false;
          return true;
        });
        const merged = mergeByEventId(page.rows, filteredRemote);
        page = {
          rows: merged.slice(parsed.offset, parsed.offset + parsed.limit),
          total: merged.length,
        };
      }
    }
    sendJson(res, 200, envelope(auth.ctx, 'signals', parsed, { limit: parsed.limit, offset: parsed.offset, total: page.total }, { signals: page.rows }, parsed.asOfMs, replayMeta));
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
    let page = auth.ctx.application.wallets.list(auth.tenant, parsed);
    if (page.total === 0 && auth.ctx.collectorTenantId && auth.ctx.collectorTenantId !== auth.tenant) {
      page = auth.ctx.application.wallets.list(auth.ctx.collectorTenantId, parsed);
    }
    sendJson(res, 200, envelope(auth.ctx, 'wallets', parsed, { limit: parsed.limit, offset: parsed.offset, total: page.total }, { wallets: page.rows }, parsed.asOfMs));
    return true;
  };

  const handleRanking: ModuleRouteSpec['handler'] = async (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const asOf = parseAsOfMs(url.searchParams);
    if ('error' in asOf) {
      sendJson(res, 400, { error: asOf.error, code: asOf.code });
      return true;
    }
    const limit = intParam(url.searchParams, 'limit', 25, 1, 100);
    const rawMin = url.searchParams.get('minScore');
    const minScore = rawMin == null || rawMin === '' ? 0 : Number(rawMin);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      sendJson(res, 400, { error: 'minScore must be between 0 and 1.', code: 'invalid_min_score' });
      return true;
    }
    let ranking = auth.ctx.application.ranking.live(auth.tenant, { limit, minScore, asOfMs: asOf.asOfMs });
    if (ranking.length === 0 && auth.ctx.collectorTenantId && auth.ctx.collectorTenantId !== auth.tenant) {
      ranking = auth.ctx.application.ranking.live(auth.ctx.collectorTenantId, { limit, minScore, asOfMs: asOf.asOfMs });
    }
    let replayMeta: { sources?: string[]; warnings?: string[] } | undefined;
    if (
      asOf.asOfMs !== undefined
      && auth.ctx.fetchReplaySnapshot
      && (ranking.length === 0 || asOf.asOfMs < auth.ctx.clock.nowMs() - 10 * 60_000)
    ) {
      const chartSymbol = String(url.searchParams.get('chartSymbol') || '').trim().slice(0, 48) || undefined;
      const snap = await auth.ctx.fetchReplaySnapshot(asOf.asOfMs, { chartSymbol });
      if (snap) {
        replayMeta = { sources: snap.activeSources, warnings: snap.warnings };
        if (snap.signals.length > 0) {
          ranking = computeLiveRanking(snap.signals, { nowMs: asOf.asOfMs, minScore, limit });
        }
      }
    }
    sendJson(
      res,
      200,
      envelope(
        auth.ctx,
        'ranking',
        { minScore, ...(asOf.asOfMs !== undefined ? { asOfMs: asOf.asOfMs } : {}) },
        { limit, offset: 0, total: ranking.length },
        { ranking },
        asOf.asOfMs,
        replayMeta,
      ),
    );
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
      let snapshot = auth.ctx.application.snapshots.export(auth.tenant, {
        ...params,
        synthetic: auth.ctx.synthetic,
        sourceId: auth.ctx.feedSourceId,
      });
      if (
        snapshot.coverage.signalCount === 0 &&
        snapshot.coverage.walletCount === 0 &&
        auth.ctx.collectorTenantId &&
        auth.ctx.collectorTenantId !== auth.tenant
      ) {
        snapshot = auth.ctx.application.snapshots.export(auth.ctx.collectorTenantId, {
          ...params,
          synthetic: auth.ctx.synthetic,
          sourceId: auth.ctx.feedSourceId,
        });
      }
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

  const handleFlow: ModuleRouteSpec['handler'] = async (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const asOf = parseAsOfMs(url.searchParams);
    if ('error' in asOf) {
      sendJson(res, 400, { error: asOf.error, code: asOf.code });
      return true;
    }
    const limit = intParam(url.searchParams, 'limit', 25, 1, 100);
    const offset = intParam(url.searchParams, 'offset', 0, 0, 100000);
    const instrumentId = String(url.searchParams.get('instrumentId') || '').trim() || undefined;
    const metric = String(url.searchParams.get('metric') || '').trim() || undefined;
    const window = String(url.searchParams.get('window') || '').trim() || undefined;
    let result = auth.ctx.listFlowMetrics
      ? auth.ctx.listFlowMetrics({ instrumentId, metric, window, asOfMs: asOf.asOfMs, limit, offset })
      : { rows: [], total: 0 };
    let replayMeta: { sources?: string[]; warnings?: string[] } | undefined;
    if (
      asOf.asOfMs !== undefined
      && auth.ctx.fetchReplaySnapshot
      && (result.total === 0 || asOf.asOfMs < auth.ctx.clock.nowMs() - 10 * 60_000)
    ) {
      const chartSymbol = String(url.searchParams.get('chartSymbol') || '').trim().slice(0, 48) || undefined;
      const snap = await auth.ctx.fetchReplaySnapshot(asOf.asOfMs, { instrumentId, chartSymbol });
      if (snap) {
        replayMeta = { sources: snap.activeSources, warnings: snap.warnings };
        const filteredRemote = snap.flow.filter((r) => {
          if (instrumentId && r.instrumentId !== instrumentId) return false;
          if (metric && r.metric !== metric) return false;
          if (window && r.window !== window) return false;
          return true;
        });
        const merged = mergeByEventId(result.rows, filteredRemote);
        result = {
          rows: merged.slice(offset, offset + limit),
          total: merged.length,
        };
      }
    }
    sendJson(
      res,
      200,
      envelope(
        auth.ctx,
        'flow',
        { instrumentId, metric, window, ...(asOf.asOfMs !== undefined ? { asOfMs: asOf.asOfMs } : {}) },
        { limit, offset, total: result.total },
        { flow: result.rows },
        asOf.asOfMs,
        replayMeta,
      ),
    );
    return true;
  };

  const handleAddWallet: ModuleRouteSpec['handler'] = async (_url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    if (!auth.ctx.addTrackedWallet) {
      sendJson(res, 501, { error: 'Wallet tracking is not enabled on this provider.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const chain = String(body.chain || '').trim().toUpperCase();
      const address = String(body.address || '').trim();
      const label = String(body.label || '').trim();
      const category = body.category ? String(body.category).trim() : undefined;
      const wallet = await auth.ctx.addTrackedWallet({ chain, address, label, category });
      sendJson(res, 201, { ok: true, wallet });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid wallet payload.' });
    }
    return true;
  };

  const handleDeleteWallet: ModuleRouteSpec['handler'] = async (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    if (!auth.ctx.deleteTrackedWallet) {
      sendJson(res, 501, { error: 'Wallet tracking is not enabled on this provider.' });
      return true;
    }
    const walletId = String(url.searchParams.get('walletId') || '').trim();
    if (!walletId) {
      sendJson(res, 400, { error: 'walletId query parameter is required.' });
      return true;
    }
    const deleted = await auth.ctx.deleteTrackedWallet(walletId);
    sendJson(res, 200, { ok: true, deleted });
    return true;
  };

  const handleRefresh: ModuleRouteSpec['handler'] = async (_url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const health = auth.ctx.triggerRefresh ? await auth.ctx.triggerRefresh() : auth.ctx.health();
    sendJson(res, 200, { ok: true, health });
    return true;
  };

  const handleSeries: ModuleRouteSpec['handler'] = async (url, req, res) => {
    const auth = requireContext(req, res);
    if (!auth) return true;
    const symbol = String(url.searchParams.get('symbol') || url.searchParams.get('chartSymbol') || '').trim().slice(0, 64);
    if (!symbol) {
      sendJson(res, 400, { error: 'symbol query parameter is required.', code: 'missing_symbol' });
      return true;
    }
    const parseTs = (name: string): number | undefined | null => {
      const raw = String(url.searchParams.get(name) || '').trim();
      if (!raw) return undefined;
      if (/^\d+(?:\.\d+)?$/.test(raw)) {
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) return null;
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
      }
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');
    if (fromMs === null || toMs === null) {
      sendJson(res, 400, { error: 'Invalid from/to timestamp.', code: 'invalid_range' });
      return true;
    }
    const series = auth.ctx.fetchSeries
      ? await auth.ctx.fetchSeries(symbol, { fromMs, toMs })
      : null;
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, {
      schemaVersion: 1,
      symbol,
      ...(series || { coin: null, supported: false, sources: [], fromSec: 0, toSec: 0, points: [] }),
    });
    return true;
  };

  return [
    { path: '/api/modules/smart-money/health', method: 'GET', securityClass: 'private-read', handler: handleHealth },
    { path: '/api/modules/smart-money/signals', method: 'GET', securityClass: 'private-read', handler: handleSignals },
    { path: '/api/modules/smart-money/wallets', method: 'GET', securityClass: 'private-read', handler: handleWallets },
    { path: '/api/modules/smart-money/wallets', method: 'POST', securityClass: 'private-mutation', handler: handleAddWallet },
    { path: '/api/modules/smart-money/wallets', method: 'DELETE', securityClass: 'private-mutation', handler: handleDeleteWallet },
    { path: '/api/modules/smart-money/flow', method: 'GET', securityClass: 'private-read', handler: handleFlow },
    { path: '/api/modules/smart-money/series', method: 'GET', securityClass: 'private-read', handler: handleSeries },
    { path: '/api/modules/smart-money/ranking', method: 'GET', securityClass: 'private-read', handler: handleRanking },
    { path: '/api/modules/smart-money/rankings', method: 'GET', securityClass: 'private-read', handler: handleRanking },
    { path: '/api/modules/smart-money/refresh', method: 'POST', securityClass: 'private-mutation', handler: handleRefresh },
    { path: '/api/modules/smart-money/stream', method: 'GET', securityClass: 'private-read', handler: handleStream },
    { path: '/api/modules/smart-money/snapshots', method: 'GET', securityClass: 'private-read', handler: handleSnapshotCatalog },
    { path: '/api/modules/smart-money/snapshots/export', method: 'GET', securityClass: 'private-read', handler: handleSnapshotExport },
  ];
}
