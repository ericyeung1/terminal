// T05b Smart Money resilience, checkpoint, retention & snapshot-export tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SmartMoneyCollector } from '../modules/smart-money/application/collector.ts';
import { ProviderRateLimitError, type Clock, type Logger, type ProviderPullRequest, type Scheduler, type SignalProvider } from '../modules/smart-money/application/ports.ts';
import { SmartMoneyApplication } from '../modules/smart-money/application/service.ts';
import { SqliteSmartMoneyStore } from '../modules/smart-money/adapters/sqlite-store.ts';
import { authorizeScopedRequest, mintSession, SMART_MONEY_SNAPSHOT_SCOPE } from '../http/security.ts';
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

function captureScheduler(): { scheduler: Scheduler; cleared: boolean } {
  const state = {
    cleared: false,
    scheduler: {
      every(_ms: number, _fn: () => void | Promise<void>) {
        return () => { state.cleared = true; };
      },
    } satisfies Scheduler,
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
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wickline-sm-t05b-'));
  return { dir, dbPath: path.join(dir, 'smart-money.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('T05b resumes from durable checkpoint after restart and suppresses duplicate alerts', async () => {
  const tmp = tempDb();
  const seenCursors: Array<string | null> = [];
  try {
    const clock = makeClock();
    const makeProvider = (nextCursor: string): SignalProvider => ({
      sourceId: 'fake-feed',
      async pull(request?: ProviderPullRequest) {
        seenCursors.push(request?.cursor ?? null);
        return {
          signals: [signal()],
          wallets: [],
          observedAt: '2026-01-02T15:29:00Z',
          availableAt: '2026-01-02T15:30:00Z',
          cursor: nextCursor,
        };
      },
    });
    const build = (provider: SignalProvider) => {
      const store = new SqliteSmartMoneyStore(tmp.dbPath);
      store.open();
      const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
      const scheduler = captureScheduler();
      const collector = new SmartMoneyCollector({
        store, clock: clock.clock, logger: NOOP_LOGGER, provider, scheduler: scheduler.scheduler,
        signals: app.signals, wallets: app.wallets, tenantId: 'tnt_a', ownerId: 'owner-a',
        leaseName: 'lease', leaseTtlMs: 60000, intervalMs: 1000, baseBackoffMs: 1000, maxBackoffMs: 60000,
      });
      return { store, app, collector };
    };

    const first = build(makeProvider('c1'));
    first.collector.start();
    await first.collector.tick();
    assert.equal(first.store.getCheckpoint('fake-feed')?.cursor, 'c1');
    assert.equal(first.store.countAlerts('tnt_a'), 1);
    assert.equal(first.store.health().signalCount, 1);
    first.collector.stop();
    first.store.close();

    // Simulated process restart: fresh store connection + application, same durable file.
    const second = build(makeProvider('c2'));
    second.collector.start();
    await second.collector.tick();
    assert.deepEqual(seenCursors, [null, 'c1']);
    assert.equal(second.store.health().signalCount, 1, 'redelivered event must not duplicate');
    assert.equal(second.store.countAlerts('tnt_a'), 1, 'redelivered event must not duplicate alerts');
    assert.equal(second.store.getCheckpoint('fake-feed')?.cursor, 'c2');
    second.collector.stop();

    // Late/out-of-order event: ingested, but checkpoint high-water mark must not regress.
    const lateProvider: SignalProvider = {
      sourceId: 'fake-feed',
      async pull() {
        return {
          signals: [signal({ sourceEventId: 'evt-late', availableAt: '2026-01-02T15:00:00Z', eventTime: '2026-01-02T14:00:00Z', label: 'late' })],
          wallets: [],
          observedAt: '2026-01-02T15:31:00Z',
          availableAt: '2026-01-02T14:30:00Z',
          cursor: 'c3',
        };
      },
    };
    const thirdStore = second.store;
    const thirdApp = second.app;
    const third = new SmartMoneyCollector({
      store: thirdStore, clock: clock.clock, logger: NOOP_LOGGER, provider: lateProvider,
      scheduler: captureScheduler().scheduler, signals: thirdApp.signals, wallets: thirdApp.wallets,
      tenantId: 'tnt_a', ownerId: 'owner-a', leaseName: 'lease', leaseTtlMs: 60000, intervalMs: 1000,
    });
    third.start();
    await third.tick();
    assert.equal(thirdStore.health().signalCount, 2, 'late event is still ingested');
    assert.equal(thirdStore.getCheckpoint('fake-feed')?.lastAvailableAt, '2026-01-02T15:30:00Z');
    assert.equal(thirdStore.getCheckpoint('fake-feed')?.cursor, 'c3');
    third.stop();
    thirdStore.close();
  } finally { tmp.cleanup(); }
});

test('T05b failed backfill is visible in health, backs off on rate limit, and is restartable', async () => {
  const clock = makeClock();
  const store = new SqliteSmartMoneyStore(':memory:');
  store.open();
  const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
  let mode: 'rateLimited' | 'broken' | 'healthy' = 'rateLimited';
  let backfillCalls = 0;
  const provider: SignalProvider = {
    sourceId: 'fake-feed',
    async pull(request?: ProviderPullRequest) {
      if (request?.kind === 'backfill') {
        backfillCalls += 1;
        if (mode === 'rateLimited') throw new ProviderRateLimitError('429 limited', 60000);
        if (mode === 'broken') throw new Error('upstream down');
        return {
          signals: [signal({ sourceEventId: 'evt-bf', label: 'backfilled' })],
          wallets: [], observedAt: '2026-01-02T15:29:00Z', availableAt: '2026-01-02T15:30:00Z', cursor: 'bf-done',
        };
      }
      return { signals: [], wallets: [], observedAt: clock.clock.nowIso(), availableAt: clock.clock.nowIso(), cursor: 'live' };
    },
  };
  const collector = new SmartMoneyCollector({
    store, clock: clock.clock, logger: NOOP_LOGGER, provider, scheduler: captureScheduler().scheduler,
    signals: app.signals, wallets: app.wallets, tenantId: 'tnt_a', ownerId: 'owner-a',
    leaseName: 'lease', leaseTtlMs: 600000, intervalMs: 1000, baseBackoffMs: 1000, maxBackoffMs: 60000, maxAttempts: 3,
  });
  try {
    collector.start();
    collector.enqueueBackfill({ jobId: 'bf-1', rangeStart: '2026-01-02T00:00:00Z', rangeEnd: '2026-01-02T15:00:00Z' });
    await collector.tick();

    let health = collector.health();
    assert.equal(backfillCalls, 1);
    assert.equal(health.jobs.failed, 1);
    assert.equal(health.failedJobs.length, 1);
    assert.equal(health.failedJobs[0].jobId, 'bf-1');
    assert.equal(health.failedJobs[0].kind, 'backfill');
    assert.match(health.failedJobs[0].lastError ?? '', /429 limited/);
    assert.equal(health.failedJobs[0].nextAttemptAtMs, clock.nowMs + 60000);
    assert.equal(store.getCollectionJob('bf-1')?.status, 'failed');

    // Not due yet: no retry storm.
    await collector.tick();
    assert.equal(backfillCalls, 1);

    // Due + healthy provider: completes from durable job state.
    clock.advance(61000);
    mode = 'healthy';
    await collector.tick();
    assert.equal(store.getCollectionJob('bf-1')?.status, 'completed');
    assert.equal(store.getCollectionJob('bf-1')?.cursor, 'bf-done');
    assert.equal(store.health().signalCount, 1);

    // Exhausted attempts stop auto-retry until an explicit restart.
    mode = 'broken';
    collector.enqueueBackfill({ jobId: 'bf-2', maxAttempts: 1 });
    await collector.tick();
    assert.equal(store.getCollectionJob('bf-2')?.status, 'failed');
    const callsAfterExhaustion = backfillCalls;
    clock.advance(120000);
    await collector.tick();
    assert.equal(backfillCalls, callsAfterExhaustion, 'exhausted job must not auto-retry');
    const restarted = collector.restartJob('bf-2');
    assert.equal(restarted?.status, 'pending');
    assert.equal(restarted?.attempts, 0);
    mode = 'healthy';
    await collector.tick();
    assert.equal(store.getCollectionJob('bf-2')?.status, 'completed');
    health = collector.health();
    assert.equal(health.jobs.failed, 0);
    assert.equal(health.failedJobs.length, 0);
  } finally {
    collector.stop();
    store.close();
  }
});

test('T05b retention prunes operational rows without deleting checkpoints or leases', async () => {
  const tmp = tempDb();
  try {
    const store = new SqliteSmartMoneyStore(tmp.dbPath);
    store.open();
    const clock = makeClock();
    const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
    await app.signals.ingest('tnt_a', [
      signal({ sourceEventId: 'evt-old', availableAt: '2026-01-01T00:00:00Z' }),
      signal({ sourceEventId: 'evt-new', availableAt: '2026-01-02T15:00:00Z' }),
    ]);
    store.acquireCollectorLease('lease', 'owner-a', clock.nowMs, 60000);
    store.saveCheckpoint({ sourceId: 'fake-feed', tenantId: 'tnt_a', cursor: 'c9', lastAvailableAt: '2026-01-02T15:00:00Z', lastEventMs: Date.parse('2026-01-02T15:00:00Z'), lastObservedAt: '2026-01-02T15:00:00Z', updatedAtMs: clock.nowMs });
    const pruned = store.pruneBefore(Date.parse('2026-01-02T00:00:00Z'));
    assert.equal(pruned.signals, 1);
    assert.equal(store.health().signalCount, 1);
    assert.equal(store.getCheckpoint('fake-feed')?.cursor, 'c9');
    assert.ok(store.getCollectorLease('lease'));
    store.close();
  } finally { tmp.cleanup(); }
});

test('T05b snapshot digest is deterministic across insertion order and retrieval time', async () => {
  const rows = [
    signal({ sourceEventId: 'evt-2', instrumentId: 'eq:nasdaq:MSFT', availableAt: '2026-01-02T15:10:00Z', label: 'MSFT' }),
    signal({ sourceEventId: 'evt-1', instrumentId: 'eq:nasdaq:AAPL', availableAt: '2026-01-02T15:00:00Z', label: 'AAPL' }),
    signal({ sourceEventId: 'evt-3', instrumentId: 'eq:nasdaq:AAPL', availableAt: '2026-01-02T15:20:00Z', label: 'AAPL 2' }),
  ];
  const digests: string[] = [];
  for (const order of [rows, [...rows].reverse()]) {
    const store = new SqliteSmartMoneyStore(':memory:');
    store.open();
    const clock = makeClock('2026-01-02T16:00:00Z');
    const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
    await app.signals.ingest('tnt_a', order);
    const snap = app.snapshots.export('tnt_a', {
      decisionTime: '2026-01-02T15:30:00Z', synthetic: true, sourceId: 'stratlab-fake', includeWallets: false,
    });
    assert.equal(snap.schemaVersion, 1);
    assert.equal(snap.algorithmVersion, 't05a-smart-money-v1');
    assert.match(snap.contentDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(snap.coverage.instrumentCount, 2);
    assert.equal(snap.coverage.signalCount, 3);
    assert.deepEqual(snap.coverage.actual, { from: '2026-01-02T15:00:00Z', to: '2026-01-02T15:20:00Z' });
    assert.ok(snap.provenance.sourceProviders.includes('stratlab-fake'));
    assert.equal(snap.provenance.synthetic, true);
    digests.push(snap.contentDigest);

    // Retrieval metadata changes must not affect the content digest.
    clock.advance(3600000);
    const again = app.snapshots.export('tnt_a', {
      decisionTime: '2026-01-02T15:30:00Z', synthetic: true, sourceId: 'stratlab-fake', includeWallets: false,
    });
    assert.equal(again.contentDigest, snap.contentDigest);
    store.close();
  }
  assert.equal(digests[0], digests[1]);
});

test('T05b point-in-time export never leaks future availability or future revisions', async () => {
  const store = new SqliteSmartMoneyStore(':memory:');
  store.open();
  const clock = makeClock('2026-01-02T17:00:00Z');
  const app = new SmartMoneyApplication({ store, clock: clock.clock, logger: NOOP_LOGGER });
  try {
    await app.signals.ingest('tnt_a', [
      signal({ sourceEventId: 'evt-rev', revision: 1, label: 'original', confidence: { score: 0.9, semantics: 'heuristic_score' }, availableAt: '2026-01-02T15:00:00Z', eventTime: '2026-01-02T14:00:00Z' }),
      signal({
        sourceEventId: 'evt-rev', revision: 2, label: 'revised-future', confidence: { score: 0.2, semantics: 'heuristic_score' },
        availableAt: '2026-01-02T16:00:00Z', eventTime: '2026-01-02T14:00:00Z', observedAt: '2026-01-02T15:55:00Z',
      }),
      // Early eventTime but late availability (backfilled) must not appear before availableAt.
      signal({ sourceEventId: 'evt-backfill', instrumentId: 'eq:nasdaq:MSFT', label: 'backfilled', availableAt: '2026-01-02T16:30:00Z', eventTime: '2026-01-02T10:00:00Z' }),
    ]);

    const at1530 = app.snapshots.export('tnt_a', { decisionTime: '2026-01-02T15:30:00Z', includeWallets: false });
    assert.deepEqual(at1530.records.signals.map((s) => s.sourceEventId), ['evt-rev']);
    assert.equal(at1530.records.signals[0].revision, 1);
    assert.equal(at1530.records.signals[0].label, 'original');
    assert.equal(at1530.coverage.requested.decisionTime, '2026-01-02T15:30:00Z');

    const at1630 = app.snapshots.export('tnt_a', { decisionTime: '2026-01-02T16:30:00Z', includeWallets: false });
    const byId = new Map(at1630.records.signals.map((s) => [s.sourceEventId, s]));
    assert.equal(byId.get('evt-rev')?.revision, 2);
    assert.equal(byId.get('evt-rev')?.label, 'revised-future');
    assert.equal(byId.get('evt-backfill')?.label, 'backfilled');
    assert.notEqual(at1630.contentDigest, at1530.contentDigest);

    assert.throws(
      () => app.snapshots.export('tnt_a', { decisionTime: 'not-a-time' }),
      /decisionTime must be an RFC3339/,
    );
  } finally { store.close(); }
});

test('T05b scoped authorization rejects missing scope, bad tokens, and spoofed identity headers', () => {
  const secret = Buffer.from('t05b-test-secret-32bytes-minimum!');
  const base = { requiredScope: SMART_MONEY_SNAPSHOT_SCOPE, configuredToken: 'good-token', sessionSecret: secret, allowedOrigins: [] as string[] };
  const req = (headers: Record<string, string>, remoteAddress?: string) => ({ headers, socket: { remoteAddress } });

  const deniedScope = authorizeScopedRequest(req({ authorization: 'Bearer good-token' }), { ...base, serviceScopes: ['other.scope'] });
  assert.equal(deniedScope.ok, false);
  assert.equal(deniedScope.status, 403);

  const service = authorizeScopedRequest(req({ authorization: 'Bearer good-token' }), { ...base, serviceScopes: [SMART_MONEY_SNAPSHOT_SCOPE] });
  assert.equal(service.ok, true);
  assert.equal(service.authType, 'service');

  const bad = authorizeScopedRequest(req({ authorization: 'Bearer wrong' }), base);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);

  const spoofed = authorizeScopedRequest(
    req({ 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost', 'x-real-ip': '127.0.0.1' }, '127.0.0.1'),
    base,
  );
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.status, 401);

  const { token } = mintSession(secret, { secure: false, ttlSec: 3600 });
  const user = authorizeScopedRequest(req({ cookie: `wickline_session=${token}` }), base);
  assert.equal(user.ok, true);
  assert.equal(user.authType, 'user');
});

test('T05b export HTTP endpoints require scoped auth and serve point-in-time snapshots', async () => {
  const tmp = tempDb();
  const previousDb = process.env.SMART_MONEY_DB_PATH;
  const previousToken = process.env.TERMINAL_API_TOKEN;
  const previousRetention = process.env.SMART_MONEY_RETENTION_DAYS;
  const previousScopes = process.env.SMART_MONEY_EXPORT_SCOPES;
  process.env.SMART_MONEY_DB_PATH = tmp.dbPath;
  process.env.TERMINAL_API_TOKEN = 't05b-test-token-1234567890';
  process.env.SMART_MONEY_RETENTION_DAYS = '0';
  delete process.env.SMART_MONEY_EXPORT_SCOPES;
  try {
    const { startServer, smartMoneyModule } = await import('../server.mjs');
    const { server, port } = await startServer({ port: 0, host: '127.0.0.1', smartMoney: true });
    try {
      // terminalPrincipal maps a valid bearer to `service:bearer`; tenant is a hash of it (see http/routes.ts).
      const tenant = `tnt_${createHash('sha256').update('service:bearer').digest('hex').slice(0, 24)}`;
      const clock = makeClock('2026-01-02T17:00:00Z');
      const app = new SmartMoneyApplication({ store: smartMoneyModule.store!, clock: clock.clock, logger: NOOP_LOGGER });
      await app.signals.ingest(tenant, [
        signal({ sourceEventId: 'evt-http', label: 'http', availableAt: '2026-01-02T15:00:00Z' }),
        signal({ sourceEventId: 'evt-http-future', instrumentId: 'eq:nasdaq:MSFT', label: 'future', availableAt: '2026-01-02T16:00:00Z', eventTime: '2026-01-02T10:00:00Z' }),
      ]);

      const base = `http://127.0.0.1:${port}`;
      const exportUrl = `${base}/api/v1/modules/smart-money/snapshots/export?decisionTime=2026-01-02T15:30:00Z&includeWallets=0`;
      const authHeaders = { Authorization: 'Bearer t05b-test-token-1234567890' };

      assert.equal((await fetch(exportUrl)).status, 401);
      assert.equal((await fetch(exportUrl, { headers: { 'X-Forwarded-For': '127.0.0.1', 'X-Forwarded-Host': 'localhost', 'X-Real-IP': '127.0.0.1' } })).status, 401);
      assert.equal((await fetch(exportUrl, { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);
      assert.equal((await fetch(`${base}/api/v1/modules/smart-money/snapshots`)).status, 401);

      const ok = await fetch(exportUrl, { headers: authHeaders });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.kind, 'smart-money-snapshot');
      assert.match(body.contentDigest, /^sha256:/);
      assert.equal(body.coverage.signalCount, 1);
      assert.deepEqual(body.records.signals.map((s: SmartMoneySignal) => s.sourceEventId), ['evt-http']);
      assert.equal(body.coverage.requested.decisionTime, '2026-01-02T15:30:00Z');
      assert.equal(body.provenance.synthetic, true);

      const catalog = await fetch(`${base}/api/v1/modules/smart-money/snapshots`, { headers: authHeaders });
      assert.equal(catalog.status, 200);
      assert.equal((await catalog.json()).exportPath, '/api/v1/modules/smart-money/snapshots/export');

      const health = await fetch(`${base}/api/v1/modules/smart-money/health`, { headers: authHeaders });
      assert.equal(health.status, 200);
      const healthBody = await health.json();
      assert.equal(healthBody.staging.providerLive, false);
      assert.ok('failedJobs' in healthBody.collector);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    if (previousDb === undefined) delete process.env.SMART_MONEY_DB_PATH; else process.env.SMART_MONEY_DB_PATH = previousDb;
    if (previousToken === undefined) delete process.env.TERMINAL_API_TOKEN; else process.env.TERMINAL_API_TOKEN = previousToken;
    if (previousRetention === undefined) delete process.env.SMART_MONEY_RETENTION_DAYS; else process.env.SMART_MONEY_RETENTION_DAYS = previousRetention;
    if (previousScopes === undefined) delete process.env.SMART_MONEY_EXPORT_SCOPES; else process.env.SMART_MONEY_EXPORT_SCOPES = previousScopes;
    tmp.cleanup();
  }
});
