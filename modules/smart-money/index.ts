// Smart Money module composition root. Mounted through http/module-registry.ts under
// /api/v1/modules/smart-money; T04 compatibility routes remain in services/smart-money-adapter.mjs.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModuleDefinition } from '../../http/module-registry.ts';
import { SMART_MONEY_ALGORITHM_VERSION } from './domain/signals.ts';
import { SqliteSmartMoneyStore } from './adapters/sqlite-store.ts';
import { IntervalScheduler, NullSignalProvider, SystemClock } from './adapters/runtime.ts';
import { isValidChainAddress, SUPPORTED_WALLET_CHAINS, type MultiChainLiveSignalProvider } from './adapters/live-multichain-provider.ts';
import { SmartMoneyApplication } from './application/service.ts';
import { CollectorLeaseUnavailableError, SmartMoneyCollector, type FailedJobSummary } from './application/collector.ts';
import type { Clock, Logger, Scheduler, SignalProvider, SmartMoneyStore } from './application/ports.ts';
import { createSmartMoneyHttpRoutes, type SmartMoneyExportAuthorization, type SmartMoneyHttpContext } from './http/routes.ts';

export interface SmartMoneyPackageMetadata {
  name: string;
  version: string;
  provenance: {
    sourceContract: string;
    algorithmVersion: string;
    snapshotSchemaVersion: number;
    transferMode: string;
    pureDomainBoundary: boolean;
  };
}

const RAW_PACKAGE_MANIFEST = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as {
  name: string;
  version: string;
  smartMoneyProvenance: SmartMoneyPackageMetadata['provenance'];
};

export const SMART_MONEY_PACKAGE_METADATA: Readonly<SmartMoneyPackageMetadata> = Object.freeze({
  name: RAW_PACKAGE_MANIFEST.name,
  version: RAW_PACKAGE_MANIFEST.version,
  provenance: Object.freeze({ ...RAW_PACKAGE_MANIFEST.smartMoneyProvenance }),
});

export interface SmartMoneyModuleOptions {
  env?: Record<string, string | undefined>;
  logger: Logger;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
  principalFor(req: IncomingMessage): string | null;
  /** Scoped service/user authorization for snapshot export/read endpoints. */
  authorizeExport?(req: IncomingMessage): SmartMoneyExportAuthorization;
  provider?: SignalProvider | null;
  scheduler?: Scheduler;
  clock?: Clock;
  ownerId?: string;
}

export interface SmartMoneyModuleStartOptions {
  dataDir?: string | null;
  dbPath?: string | null;
}

export interface SmartMoneyHealth {
  module: 'smart-money';
  packageName: string;
  packageVersion: string;
  ownershipMode: 'shadow' | 'terminal-owned';
  lifecycle: 'running' | 'stopped';
  algorithmVersion: string;
  collector: {
    active: boolean;
    ownerId: string;
    fenceToken: number | null;
    leaseExpiresAt: number | null;
    lastTickAt: number | null;
    lastError: string | null;
    consecutiveFailures: number;
    nextAttemptAtMs: number | null;
    degraded: boolean;
    checkpoint: { sourceId: string; cursor: string | null; lastAvailableAt: string | null } | null;
    jobs: { total: number; pending: number; running: number; failed: number; completed: number };
    failedJobs: FailedJobSummary[];
  };
  staging: {
    collectorEnabled: boolean;
    providerLive: boolean;
    sourceId: string;
    retentionDays: number;
  };
  feed: {
    sourceId: string;
    lastObservedAt: string | null;
    lastAvailableAt: string | null;
    ageMs: number | null;
    stale: boolean;
    staleAfterMs: number;
  };
  store: {
    path: string;
    open: boolean;
    journalMode: string;
    busyTimeoutMs: number;
    signalCount: number;
    walletCount: number;
    alertCount: number;
  } | null;
}

function intEnv(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const raw = Number.parseInt(String(env[key] ?? ''), 10);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

export function resolveSmartMoneyDbPath(
  env: Record<string, string | undefined>,
  { dataDir = null, dbPath = null }: SmartMoneyModuleStartOptions = {},
): string {
  const explicit = String(dbPath || env.SMART_MONEY_DB_PATH || '').trim();
  if (explicit) return explicit;
  const dir = String(dataDir || env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline')).trim();
  return path.join(dir, 'smart-money.sqlite');
}

export function createSmartMoneyModule(options: SmartMoneyModuleOptions) {
  const env = options.env || process.env;
  const logger = options.logger;
  const clock = options.clock || new SystemClock();
  const scheduler = options.scheduler || new IntervalScheduler();
  const provider = options.provider === undefined ? new NullSignalProvider() : options.provider;
  const ownerId = String(env.SMART_MONEY_COLLECTOR_ID || options.ownerId || `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`).slice(0, 120);
  const leaseName = 'smart-money-collector';
  const intervalMs = intEnv(env, 'SMART_MONEY_COLLECTOR_INTERVAL_MS', 5000, 1000, 300000);
  const defaultLeaseTtlMs = Math.min(600000, Math.max(15000, intervalMs * 2 + 15000));
  const leaseTtlMs = intEnv(env, 'SMART_MONEY_LEASE_TTL_MS', defaultLeaseTtlMs, 3000, 600000);
  const staleAfterMs = intEnv(env, 'SMART_MONEY_STALE_MS', Math.max(120000, intervalMs * 3), 5000, 86400000);
  const tenantId = String(env.SMART_MONEY_COLLECTOR_TENANT || 'default').trim().slice(0, 96) || 'default';
  const profile = String(env.TERMINAL_PROFILE || 'local').trim().toLowerCase();
  // Staging/production ownership gate: on remote/production profiles, the collector stays disabled
  // unless SMART_MONEY_COLLECTOR_ENABLED is explicitly enabled after a human-approved T06 cutover.
  const rawCollectorEnabled = env.SMART_MONEY_COLLECTOR_ENABLED;
  const collectorEnabled = rawCollectorEnabled === undefined
    ? profile !== 'remote'
    : !/^(0|false|no|off)$/i.test(String(rawCollectorEnabled).trim());
  const ownershipMode: 'shadow' | 'terminal-owned' =
    String(env.SMART_MONEY_OWNERSHIP_MODE || 'shadow').trim().toLowerCase() === 'terminal-owned'
      ? 'terminal-owned'
      : 'shadow';
  const retentionDays = intEnv(env, 'SMART_MONEY_RETENTION_DAYS', 30, 0, 3650);
  const retentionMs = retentionDays > 0 ? retentionDays * 24 * 60 * 60 * 1000 : 0;
  const providerLive = Boolean(provider && provider.sourceId !== 'smart-money-null');
  let store: SmartMoneyStore | null = null;
  let application: SmartMoneyApplication | null = null;
  let collector: SmartMoneyCollector | null = null;
  let running = false;

  function context(): SmartMoneyHttpContext | null {
    if (!store || !application) return null;
    return {
      application,
      store,
      clock,
      health,
      staleMs: staleAfterMs,
      algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
      feedSourceId: provider?.sourceId || 'smart-money-null',
      synthetic: !providerLive,
      collectorTenantId: tenantId,
      listFlowMetrics: (filters) => {
        const p = provider as MultiChainLiveSignalProvider | null;
        return typeof p?.getFlowMetrics === 'function' ? p.getFlowMetrics(filters) : { rows: [], total: 0 };
      },
      fetchReplaySnapshot: (asOfMs, opts) => {
        const p = provider as MultiChainLiveSignalProvider | null;
        return typeof p?.pullAt === 'function' ? p.pullAt(asOfMs, opts) : Promise.resolve(null);
      },
      fetchSeries: (symbol, opts) => {
        const p = provider as MultiChainLiveSignalProvider | null;
        return typeof p?.pullSeries === 'function' ? p.pullSeries(symbol, opts) : Promise.resolve(null);
      },
      getWarnings: () => {
        const p = provider as MultiChainLiveSignalProvider | null;
        return typeof p?.getWarnings === 'function' ? p.getWarnings() : [];
      },
      addTrackedWallet: async ({ chain, address, label, category }) => {
        const c = String(chain || '').toUpperCase();
        if (!SUPPORTED_WALLET_CHAINS.includes(c as (typeof SUPPORTED_WALLET_CHAINS)[number])) {
          throw new Error(`Unsupported chain "${chain}".`);
        }
        if (!isValidChainAddress(c, address)) {
          throw new Error(`Invalid ${c} wallet address format.`);
        }
        const cleanLabel = String(label || '').trim().slice(0, 80) || `${c} Wallet`;
        const walletId = `custom-${c.toLowerCase()}-${address.slice(0, 8).toLowerCase()}-${randomUUID().slice(0, 6)}`;
        store?.upsertTrackedWallet({
          walletId,
          tenantId,
          chain: c,
          address: address.trim(),
          label: cleanLabel,
          category: category || 'Custom',
          isDefault: false,
          nowMs: clock.nowMs(),
        });
        if (collector) void collector.triggerNow();
        return { walletId, chain: c, address: address.trim(), label: cleanLabel, category: category || 'Custom' };
      },
      deleteTrackedWallet: async (walletId) => {
        return store ? store.deleteTrackedWallet(walletId) : false;
      },
      triggerRefresh: async () => {
        return collector ? collector.triggerNow() : health();
      },
    };
  }

  const routes = createSmartMoneyHttpRoutes({
    getContext: context,
    sendJson: options.sendJson,
    principalFor: options.principalFor,
    authorizeExport: options.authorizeExport,
  });

  const definition: ModuleDefinition = {
    name: 'smart-money',
    markers: true,
    routes,
  };

  function health(): SmartMoneyHealth {
    const feedSource = provider?.sourceId || 'smart-money-null';
    const feed = store?.getFeedState(feedSource) || null;
    const nowMs = clock.nowMs();
    const ageMs = feed?.lastEventMs == null ? null : Math.max(0, nowMs - feed.lastEventMs);
    const collectorHealth = collector?.health() || {
      active: false,
      ownerId,
      fenceToken: null,
      leaseExpiresAt: null,
      lastTickAt: null,
      lastError: null,
      consecutiveFailures: 0,
      nextAttemptAtMs: null,
      degraded: false,
      checkpoint: null,
      jobs: { total: 0, pending: 0, running: 0, failed: 0, completed: 0 },
      failedJobs: [],
    };
    return {
      module: 'smart-money',
      packageName: SMART_MONEY_PACKAGE_METADATA.name,
      packageVersion: SMART_MONEY_PACKAGE_METADATA.version,
      ownershipMode,
      lifecycle: running ? 'running' : 'stopped',
      algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
      collector: collectorHealth,
      staging: {
        collectorEnabled,
        providerLive,
        sourceId: feedSource,
        retentionDays,
      },
      feed: {
        sourceId: feedSource,
        lastObservedAt: feed?.lastObservedAt ?? null,
        lastAvailableAt: feed?.lastAvailableAt ?? null,
        ageMs,
        stale: ageMs == null ? true : ageMs > staleAfterMs,
        staleAfterMs,
      },
      store: store?.health() ?? null,
    };
  }

  async function start(startOptions: SmartMoneyModuleStartOptions = {}): Promise<SmartMoneyHealth> {
    if (running) return health();
    const dbPath = resolveSmartMoneyDbPath(env, startOptions);
    const nextStore = new SqliteSmartMoneyStore(dbPath, {
      busyTimeoutMs: intEnv(env, 'SMART_MONEY_BUSY_TIMEOUT_MS', 5000, 0, 60000),
      transactionRetries: intEnv(env, 'SMART_MONEY_TX_RETRIES', 2, 0, 10),
    });
    nextStore.open();
    const nextApplication = new SmartMoneyApplication({
      store: nextStore,
      clock,
      logger,
      provider,
      algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
    });
    const nextCollector = new SmartMoneyCollector({
      store: nextStore,
      clock,
      logger,
      provider,
      scheduler,
      signals: nextApplication.signals,
      wallets: nextApplication.wallets,
      tenantId,
      ownerId,
      leaseName,
      leaseTtlMs,
      intervalMs,
      retentionMs,
      retentionSweepMs: intEnv(env, 'SMART_MONEY_RETENTION_SWEEP_MS', 60 * 60 * 1000, 5000, 86400000),
      baseBackoffMs: intEnv(env, 'SMART_MONEY_BACKOFF_BASE_MS', 1000, 10, 300000),
      maxBackoffMs: intEnv(env, 'SMART_MONEY_BACKOFF_MAX_MS', 5 * 60 * 1000, 1000, 86400000),
      maxAttempts: intEnv(env, 'SMART_MONEY_MAX_ATTEMPTS', 8, 1, 100),
    });
    try {
      if (collectorEnabled) nextCollector.start();
    } catch (error) {
      nextStore.close();
      if (error instanceof CollectorLeaseUnavailableError) throw error;
      throw error;
    }
    store = nextStore;
    application = nextApplication;
    collector = collectorEnabled ? nextCollector : null;
    running = true;
    logger.info('smart_money_module_started', { ownerId, dbPath, tenantId, collectorEnabled, retentionDays });
    return health();
  }

  function stop(): SmartMoneyHealth {
    collector?.stop();
    store?.close();
    collector = null;
    application = null;
    store = null;
    running = false;
    logger.info('smart_money_module_stopped', { ownerId });
    return health();
  }

  return {
    definition,
    start,
    stop,
    health,
    get store(): SmartMoneyStore | null { return store; },
    get application(): SmartMoneyApplication | null { return application; },
    get collector(): SmartMoneyCollector | null { return collector; },
    get ownerId(): string { return ownerId; },
    get tenantId(): string { return tenantId; },
    resolveDbPath: (startOptions: SmartMoneyModuleStartOptions = {}) => resolveSmartMoneyDbPath(env, startOptions),
  };
}

export type SmartMoneyModule = ReturnType<typeof createSmartMoneyModule>;
export { CollectorLeaseUnavailableError };
