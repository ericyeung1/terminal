// T05a Smart Money durable module tests: lifecycle/lease, dedupe/idempotency, persistence, scoping.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createSmartMoneyModule,
  CollectorLeaseUnavailableError,
  resolveSmartMoneyDbPath,
  SMART_MONEY_PACKAGE_METADATA,
} from '../modules/smart-money/index.ts';
import { SqliteSmartMoneyStore } from '../modules/smart-money/adapters/sqlite-store.ts';
import { SmartMoneyApplication } from '../modules/smart-money/application/service.ts';
import { SmartMoneyCollector } from '../modules/smart-money/application/collector.ts';
import type { Clock, Logger, Scheduler, SignalProvider } from '../modules/smart-money/application/ports.ts';
import type { SmartMoneySignal } from '../types/smart-money.ts';

const NOOP_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function makeClock(startIso = '2026-01-02T15:30:00Z') {
  let nowMs = Date.parse(startIso);
  return {
    clock: {
      nowMs: () => nowMs,
      nowIso: () => new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z'),
    } satisfies Clock,
    advance(ms: number) { nowMs += ms; },
    set(iso: string) { nowMs = Date.parse(iso); },
    get nowMs() { return nowMs; },
  };
}

function captureScheduler(): { scheduler: Scheduler; run(): void; cleared: boolean } {
  let task: (() => void | Promise<void>) | null = null;
  const state = {
    cleared: false,
    scheduler: {
      every(_ms: number, fn: () => void | Promise<void>) {
        task = fn;
        return () => { state.cleared = true; };
      },
    } satisfies Scheduler,
    run() { void task?.(); },
  };
  return state;
}

function signal(overrides: Partial<SmartMoneySignal> = {}): SmartMoneySignal {
  return {
    schemaVersion: 1,
    sourceEventId: 'evt-0001',
    instrumentId: 'eq:nasdaq:AAPL',
    observedAt: '2026-01-02T15:25:00Z',
    availableAt: '2026-01-02T15:30:00Z',
    eventTime: '2026-01-02T15:20:00Z',
    algorithmVersion: 't05a-smart-money-v1',
    rawSourceRef: 'stratlab:signals:evt-0001',
    revision: 1,
    confidence: { score: 0.9, semantics: 'heuristic_score' },
    direction: 'long',
    label: 'AAPL sweep',
    ...overrides,
  };
}

function tempDb(): { dir: string; dbPath: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wickline-sm-'));
  return { dir, dbPath: path.join(dir, 'smart-money.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('T05a resolves an explicit or data-dir scoped database path', () => {
  assert.equal(resolveSmartMoneyDbPath({ SMART_MONEY_DB_PATH: '/tmp/explicit.sqlite' }, {}), '/tmp/explicit.sqlite');
  assert.equal(resolveSmartMoneyDbPath({}, { dataDir: '/tmp/data' }), path.join('/tmp/data', 'smart-money.sqlite'));
  assert.match(resolveSmartMoneyDbPath({}, {}), /smart-money\.sqlite$/);
});

test('T05a enforces a single active collector lease, rejects a duplicate, and releases on stop', async () => {
  const tmp = tempDb();
  try {
    const base = { env: { SMART_MONEY_DB_PATH: tmp.dbPath }, logger: NOOP_LOGGER, sendJson() {}, principalFor: () => 'session:test' };
    const first = createSmartMoneyModule({ ...base, ownerId: 'collector-a' });
    const second = createSmartMoneyModule({ ...base, ownerId: 'collector-b' });
    await first.start();
    const health = first.health();
    assert.equal(health.lifecycle, 'running');
    assert.equal(health.collector.active, true);
    assert.equal(health.collector.ownerId, 'collector-a');
    assert.equal(health.store?.journalMode, 'wal');
    await assert.rejects(() => second.start(), (error: unknown) => {
      assert.ok(error instanceof CollectorLeaseUnavailableError);
      assert.equal((error as CollectorLeaseUnavailableError).code, 'collector_lease_unavailable');
      return true;
    });
    first.stop();
    assert.equal(first.health().lifecycle, 'stopped');
    await second.start();
    assert.equal(second.health().collector.ownerId, 'collector-b');
    second.stop();
  } finally {
    tmp.cleanup();
  }
});

test('T05a dedupes revisions, scopes wallets by tenant, and persists across restart', async () => {
  const tmp = tempDb();
  try {
    const clock = makeClock();
    const store = new SqliteSmartMoneyStore(tmp.dbPath, { busyTimeoutMs: 100, transactionRetries: 1 });
    store.open();
    const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
    const tenant = 'tnt_a';
    const inserted = await app.signals.ingest(tenant, [signal()]);
    assert.deepEqual(inserted, { accepted: 1, inserted: 1, changed: 1, skipped: 0, alerts: 1 });
    assert.equal(store.countAlerts(tenant), 1);

    const duplicate = await app.signals.ingest(tenant, [signal()]);
    assert.deepEqual(duplicate, { accepted: 1, inserted: 0, changed: 0, skipped: 0, alerts: 0 });
    assert.equal(store.countAlerts(tenant), 1);

    const revised = await app.signals.ingest(tenant, [signal({ revision: 2, confidence: { score: 0.95, semantics: 'heuristic_score' } })]);
    assert.equal(revised.inserted, 0);
    assert.equal(revised.changed, 1);
    assert.equal(store.countAlerts(tenant), 1);

    const staleRevision = await app.signals.ingest(tenant, [signal({ revision: 1 })]);
    assert.equal(staleRevision.changed, 0);

    const wallet = { sourceEventId: 'wallet-evt-1', walletId: '0xabc.def', chain: 'ethereum', observedAt: '2026-01-02T15:25:00Z', availableAt: '2026-01-02T15:30:00Z' };
    app.wallets.ingest(tenant, [wallet]);
    app.wallets.ingest('tnt_b', [wallet]);
    assert.equal(store.listWallets(tenant, { limit: 10, offset: 0 }).total, 1);
    assert.equal(store.listWallets('tnt_b', { limit: 10, offset: 0 }).total, 1);
    assert.equal(store.listWallets(tenant, { limit: 10, offset: 0 }).rows.length, 1);

    const ranking = app.ranking.live(tenant);
    assert.equal(ranking.length, 1);
    assert.equal(ranking[0].instrumentId, 'eq:nasdaq:AAPL');

    app.watchlists.save(tenant, 'core', ['eq:nasdaq:AAPL', 'eq:nasdaq:AAPL']);
    const lists = app.watchlists.list(tenant);
    assert.deepEqual(lists.map((list) => [list.name, list.instrumentIds]), [['core', ['eq:nasdaq:AAPL']]]);
    assert.throws(() => app.watchlists.save(tenant, 'bad', ['AAPL']), /Invalid watchlist instrumentId/);
    store.close();

    const reopened = new SqliteSmartMoneyStore(tmp.dbPath);
    reopened.open();
    assert.equal(reopened.health().signalCount, 1);
    assert.equal(reopened.health().walletCount, 2);
    assert.equal(reopened.health().alertCount, 1);
    reopened.close();
  } finally {
    tmp.cleanup();
  }
});

test('T05a excludes signals that are not yet available from live ranking (no lookahead)', async () => {
  const tmp = tempDb();
  try {
    const clock = makeClock('2026-01-02T15:30:00Z');
    const store = new SqliteSmartMoneyStore(':memory:');
    store.open();
    const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
    await app.signals.ingest('tnt_a', [
      signal({ sourceEventId: 'evt-past', availableAt: '2026-01-02T15:00:00Z' }),
      signal({ sourceEventId: 'evt-future', instrumentId: 'eq:nasdaq:MSFT', availableAt: '2026-01-02T16:00:00Z' }),
    ]);
    const ranking = app.ranking.live('tnt_a');
    assert.deepEqual(ranking.map((entry) => entry.instrumentId), ['eq:nasdaq:AAPL']);
    store.close();
  } finally {
    tmp.cleanup();
  }
});

test('T05a fails over an expired lease with a newer fence and rejects stale heartbeats', () => {
  const clock = makeClock('2026-01-02T15:30:00Z');
  const store = new SqliteSmartMoneyStore(':memory:');
  store.open();
  const first = store.acquireCollectorLease('lease', 'owner-a', clock.nowMs, 5000);
  assert.equal(first.acquired, true);
  assert.equal(first.lease?.fenceToken, 1);
  assert.equal(store.heartbeatCollectorLease('lease', 'owner-a', 1, clock.nowMs, 5000), true);

  clock.advance(6000);
  const second = store.acquireCollectorLease('lease', 'owner-b', clock.nowMs, 5000);
  assert.equal(second.acquired, true);
  assert.equal(second.lease?.ownerId, 'owner-b');
  assert.equal(second.lease?.fenceToken, 2);
  assert.equal(store.heartbeatCollectorLease('lease', 'owner-a', 1, clock.nowMs, 5000), false);
  assert.equal(store.heartbeatCollectorLease('lease', 'owner-b', 2, clock.nowMs, 5000), true);
  store.releaseCollectorLease('lease', 'owner-b', 2, clock.nowMs);
  assert.ok(store.getCollectorLease('lease')?.releasedAtMs != null);
  store.close();
});

test('T05a reports flagged, projection, and collector health with feed state', async () => {
  const clock = makeClock();
  const store = new SqliteSmartMoneyStore(':memory:');
  store.open();
  const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
  const provider: SignalProvider = {
    sourceId: 'fake-feed',
    async pull() {
      return {
        signals: [signal({ sourceEventId: 'evt-feed' })],
        wallets: [],
        observedAt: '2026-01-02T15:29:00Z',
        availableAt: '2026-01-02T15:30:00Z',
      };
    },
  };
  const scheduler = captureScheduler();
  const collector = new SmartMoneyCollector({
    store,
    clock: clock.clock,
    logger: NOOP_LOGGER,
    provider,
    scheduler: scheduler.scheduler,
    signals: app.signals,
    wallets: app.wallets,
    tenantId: 'tnt_a',
    ownerId: 'owner-a',
    leaseName: 'lease',
    leaseTtlMs: 5000,
    intervalMs: 1000,
  });
  assert.equal(collector.start().active, true);
  await collector.tick();
  const health = collector.health();
  assert.equal(health.active, true);
  assert.equal(health.lastTickAt, clock.nowMs);
  assert.equal(health.lastError, null);
  const feed = store.getFeedState('fake-feed');
  assert.equal(feed?.lastAvailableAt, '2026-01-02T15:30:00Z');
  assert.equal(store.health().signalCount, 1);
  collector.stop();
  assert.equal(scheduler.cleared, true);
  assert.equal(collector.health().active, false);
  store.close();
});

test('T05a reports stale feed health after the configured threshold', async () => {
  const tmp = tempDb();
  try {
    const module = createSmartMoneyModule({
      env: { SMART_MONEY_DB_PATH: tmp.dbPath, SMART_MONEY_STALE_MS: '5000' },
      logger: NOOP_LOGGER,
      sendJson() {},
      principalFor: () => 'session:test',
      ownerId: 'collector-health',
    });
    await module.start();
    try {
      assert.equal(module.health().feed.stale, true);
      module.store?.recordFeedState('default', 'smart-money-null', '2026-01-02T15:00:00Z', '2026-01-02T15:00:00Z', Date.now());
      const health = module.health();
      assert.equal(health.feed.stale, true);
      assert.ok((health.feed.ageMs ?? 0) > 5000);
    } finally {
      module.stop();
    }
  } finally {
    tmp.cleanup();
  }
});

test('T05a surfaces write-lock contention and recovers after the writer releases', () => {
  const tmp = tempDb();
  try {
    const holder = new SqliteSmartMoneyStore(tmp.dbPath, { busyTimeoutMs: 100 });
    const contender = new SqliteSmartMoneyStore(tmp.dbPath, { busyTimeoutMs: 10, transactionRetries: 0 });
    holder.open();
    contender.open();
    try {
      holder.transaction(() => {
        assert.throws(
          () => contender.transaction(() => contender.upsertWallet('tnt_a', {
            sourceEventId: 'w1', walletId: '0x1', chain: 'ethereum', tags: [], observedAt: '2026-01-02T15:25:00Z', availableAt: '2026-01-02T15:30:00Z',
          }, Date.now())),
          /SQLITE_BUSY|locked/i,
        );
      });
      const ok = contender.transaction(() => contender.upsertWallet('tnt_a', {
        sourceEventId: 'w1', walletId: '0x1', chain: 'ethereum', tags: [], observedAt: '2026-01-02T15:25:00Z', availableAt: '2026-01-02T15:30:00Z',
      }, Date.now()));
      assert.equal(ok.inserted, true);
    } finally {
      holder.close();
      contender.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('T05a module HTTP surface mounts under /api/v1/modules/smart-money and requires auth', async () => {
  const tmp = tempDb();
  const previousDb = process.env.SMART_MONEY_DB_PATH;
  const previousToken = process.env.TERMINAL_API_TOKEN;
  process.env.SMART_MONEY_DB_PATH = tmp.dbPath;
  process.env.TERMINAL_API_TOKEN = 't05a-test-token-1234567890';
  const { startServer, smartMoneyModule } = await import('../server.mjs');
  try {
    const { server, port } = await startServer({ port: 0, host: '127.0.0.1', smartMoney: true });
    try {
      const base = `http://127.0.0.1:${port}`;
      const unauth = await fetch(`${base}/api/v1/modules/smart-money/health`);
      assert.equal(unauth.status, 401);
      const auth = await fetch(`${base}/api/v1/modules/smart-money/health`, { headers: { Authorization: 'Bearer t05a-test-token-1234567890' } });
      assert.equal(auth.status, 200);
      const body = await auth.json();
      assert.equal(body.module, 'smart-money');
      assert.equal(body.lifecycle, 'running');
      assert.equal(body.store.journalMode, 'wal');
      const signals = await fetch(`${base}/api/v1/modules/smart-money/signals?instrumentId=not-valid`, { headers: { Authorization: 'Bearer t05a-test-token-1234567890' } });
      assert.equal(signals.status, 400);
      assert.equal((await signals.json()).code, 'invalid_instrument_id');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.equal(smartMoneyModule.health().lifecycle, 'stopped');
  } finally {
    if (previousDb === undefined) delete process.env.SMART_MONEY_DB_PATH; else process.env.SMART_MONEY_DB_PATH = previousDb;
    if (previousToken === undefined) delete process.env.TERMINAL_API_TOKEN; else process.env.TERMINAL_API_TOKEN = previousToken;
    tmp.cleanup();
  }
});

test('T05a exposes versioned package provenance, enforces pure domain/application boundaries, and keeps remote ownership off by default', async () => {
  assert.equal(SMART_MONEY_PACKAGE_METADATA.name, '@wickline/smart-money-portable');
  assert.match(SMART_MONEY_PACKAGE_METADATA.version, /^\d+\.\d+\.\d+$/);
  assert.equal(SMART_MONEY_PACKAGE_METADATA.provenance.transferMode, 'versioned-package');
  assert.equal(SMART_MONEY_PACKAGE_METADATA.provenance.pureDomainBoundary, true);

  // Verify zero forbidden framework/server/global-DB imports in portable domain & application layers.
  const forbidden = /\bfrom\s+['"](?:react|react-dom|express|node:http|node:sqlite|.*server\.mjs|.*stratlab)/i;
  for (const sub of ['domain', 'application']) {
    const dir = path.resolve(import.meta.dirname, '..', 'modules', 'smart-money', sub);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      const content = readFileSync(path.join(dir, file), 'utf8');
      assert.doesNotMatch(content, forbidden, `modules/smart-money/${sub}/${file} must remain framework- and DB-independent`);
    }
  }

  // On remote/production profiles, the collector does NOT flip ownership unless explicitly enabled.
  const tmp = tempDb();
  try {
    const mod = createSmartMoneyModule({
      env: { TERMINAL_PROFILE: 'remote', SMART_MONEY_DB_PATH: tmp.dbPath },
      logger: NOOP_LOGGER,
      sendJson() {},
      principalFor: () => 'session:test',
    });
    const h = await mod.start();
    try {
      assert.equal(h.packageName, '@wickline/smart-money-portable');
      assert.equal(h.ownershipMode, 'shadow');
      assert.equal(h.staging.collectorEnabled, false);
      assert.equal(h.collector.active, false);
    } finally {
      mod.stop();
    }
  } finally {
    tmp.cleanup();
  }
});

test('T05a reclaims stale lease from a dead local PID immediately with a newer fence token', () => {
  const store = new SqliteSmartMoneyStore(':memory:');
  store.open();
  try {
    const now = Date.now();
    // PID 99999999 does not exist on this host (ESRCH), simulating an abruptly terminated dev server
    const deadOwner = `${os.hostname()}:99999999:deadbeef`;
    const first = store.acquireCollectorLease('smart-money-collector', deadOwner, now, 15000);
    assert.equal(first.acquired, true);
    assert.equal(first.lease?.fenceToken, 1);

    const liveOwner = `${os.hostname()}:${process.pid}:live0001`;
    const takeover = store.acquireCollectorLease('smart-money-collector', liveOwner, now + 1000, 15000);
    assert.equal(takeover.acquired, true);
    assert.equal(takeover.lease?.ownerId, liveOwner);
    assert.equal(takeover.lease?.fenceToken, 2);
  } finally {
    store.close();
  }
});
