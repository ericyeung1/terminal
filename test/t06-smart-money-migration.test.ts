// T06 Smart Money cutover preparation tests (written BEFORE tooling implementation).
// Covers every requirement in docs/MIGRATION_PLAN.md Section 7 Data Migration Protocol:
// 1. Source/destination schema mapping & deterministic schema digest
// 2. Encrypted backup (AES-256-GCM) & restore proof + tamper/wrong-key detection
// 3. Idempotent dry-run copier with counts, canonical content hashes, checkpoint & rejects report (no silent drops)
// 4. Unknown tenant ownership rejection (never silently mapped to default admin)
// 5. Shadow-read payload reconciliation while source remains sole writer
// 6. Ownership fence / single-collector lease transfer + proxy-loop guard
// 7. Alert dedupe ledger suppressing duplicate alerts across cutover
// 8. Reverse-delta rollback procedure after post-cutover destination writes
// 9. Production-profile refusal guard (never runs cutover on TERMINAL_PROFILE=remote)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SMART_MONEY_SCHEMA_MAPPING,
  assertNoProxyLoop,
  buildCanonicalEntityHashes,
  computeSchemaDigest,
  createEncryptedBackup,
  createStagingSourceFixture,
  exportReverseDelta,
  reconcileShadowRead,
  rehearseStagingCutover,
  runDryRunCopy,
  verifyAndRestoreBackup,
  type StratLabSourceBundle,
} from '../modules/smart-money/migration/cutover-tooling.ts';
import { SqliteSmartMoneyStore } from '../modules/smart-money/adapters/sqlite-store.ts';
import { SmartMoneyApplication } from '../modules/smart-money/application/service.ts';
import type { Clock, Logger } from '../modules/smart-money/application/ports.ts';

const NOOP_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_BACKUP_KEY = 't06-staging-backup-passphrase-never-hardcoded-in-prod';

function tempDir(prefix = 'wickline-t06-'): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeClock(startIso = '2026-03-08T16:00:00Z'): Clock {
  const ms = Date.parse(startIso);
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString().replace(/\.000Z$/, 'Z'),
  };
}

test('T06 schema mapping defines every entity cleanly with a stable SHA-256 schema digest', () => {
  assert.ok(SMART_MONEY_SCHEMA_MAPPING.version >= 1);
  const entities = SMART_MONEY_SCHEMA_MAPPING.entities.map((e) => e.sourceEntity);
  assert.deepEqual(entities, ['signals', 'wallets', 'watchlists', 'alertDeliveries', 'checkpoints']);
  const digestA = computeSchemaDigest();
  const digestB = computeSchemaDigest();
  assert.match(digestA, /^sha256:[0-9a-f]{64}$/);
  assert.equal(digestA, digestB);
});

test('T06 encrypted backup & restore proof detects tampering/wrong key and restores identical SQLite state', () => {
  const tmp = tempDir();
  try {
    const dbPath = path.join(tmp.dir, 'source-dest.sqlite');
    const store = new SqliteSmartMoneyStore(dbPath);
    store.open();
    const { bundle, tenantMap } = createStagingSourceFixture();
    runDryRunCopy({ bundle, tenantMap, store, nowMs: Date.parse('2026-03-08T15:00:00Z') });
    const beforeHashes = buildCanonicalEntityHashes(store, Object.values(tenantMap));
    const beforeHealth = store.health();
    store.close();

    const backupFile = path.join(tmp.dir, 'smart-money.backup.enc');
    const manifest = createEncryptedBackup({
      inputPath: dbPath,
      outputPath: backupFile,
      passphrase: TEST_BACKUP_KEY,
      kind: 'sqlite-db',
      checkpointCursor: bundle.checkpoint.cursor,
    });
    assert.match(manifest.plaintextSha256, /^[0-9a-f]{64}$/);
    assert.match(manifest.ciphertextSha256, /^[0-9a-f]{64}$/);
    assert.equal(manifest.algorithm, 'aes-256-gcm');
    assert.equal(manifest.schemaDigest, computeSchemaDigest());
    // Ciphertext must not contain plaintext SQLite header.
    const rawEnc = readFileSync(backupFile);
    assert.equal(rawEnc.includes(Buffer.from('SQLite format 3')), false);

    // Wrong key must fail authentication.
    const badRestorePath = path.join(tmp.dir, 'bad-restore.sqlite');
    assert.throws(
      () => verifyAndRestoreBackup({ backupPath: backupFile, manifest, outputPath: badRestorePath, passphrase: 'wrong-passphrase' }),
      /decrypt|authenticate|passphrase/i,
    );

    // Valid restore must reproduce identical counts and canonical hashes.
    const restoredPath = path.join(tmp.dir, 'restored.sqlite');
    const restored = verifyAndRestoreBackup({
      backupPath: backupFile,
      manifest,
      outputPath: restoredPath,
      passphrase: TEST_BACKUP_KEY,
    });
    assert.equal(restored.verified, true);
    assert.equal(restored.plaintextSha256, manifest.plaintextSha256);

    const restoredStore = new SqliteSmartMoneyStore(restoredPath);
    restoredStore.open();
    try {
      const afterHashes = buildCanonicalEntityHashes(restoredStore, Object.values(tenantMap));
      assert.deepEqual(afterHashes, beforeHashes);
      assert.equal(restoredStore.health().signalCount, beforeHealth.signalCount);
      assert.equal(restoredStore.health().walletCount, beforeHealth.walletCount);
      assert.equal(restoredStore.health().alertCount, beforeHealth.alertCount);
    } finally {
      restoredStore.close();
    }

    // Tampered ciphertext must fail verification.
    const tamperedPath = path.join(tmp.dir, 'tampered.enc');
    const mutated = Buffer.from(rawEnc);
    mutated[mutated.length - 1] ^= 0xff;
    writeFileSync(tamperedPath, mutated);
    assert.throws(
      () => verifyAndRestoreBackup({ backupPath: tamperedPath, manifest, outputPath: badRestorePath, passphrase: TEST_BACKUP_KEY }),
      /checksum|tamper|decrypt/i,
    );
  } finally {
    tmp.cleanup();
  }
});

test('T06 dry-run copier is idempotent, records rejects without silent drops, and refuses unknown tenant ownership', () => {
  const tmp = tempDir();
  try {
    const { bundle, tenantMap } = createStagingSourceFixture();
    // Inject 3 invalid records: unknown tenant, malformed instrumentId, bad walletId.
    const dirtyBundle: StratLabSourceBundle = {
      ...bundle,
      signals: [
        ...bundle.signals,
        {
          ...bundle.signals[0],
          sourceTenantId: 'unmapped-user-999',
          record: { ...bundle.signals[0].record, sourceEventId: 'sig-orphan-tenant' },
        },
        {
          ...bundle.signals[0],
          record: { ...bundle.signals[0].record, sourceEventId: 'sig-bad-instrument', instrumentId: 'AAPL' },
        },
      ],
      wallets: [
        ...bundle.wallets,
        {
          ...bundle.wallets[0],
          sourceTenantId: '',
          record: { ...bundle.wallets[0].record, walletId: 'w-missing-owner' },
        },
      ],
    };

    const store = new SqliteSmartMoneyStore(path.join(tmp.dir, 'dryrun.sqlite'));
    store.open();
    try {
      const run1 = runDryRunCopy({ bundle: dirtyBundle, tenantMap, store, nowMs: Date.parse('2026-03-08T15:00:00Z') });
      assert.equal(run1.dryRunSafeguards.collectorDisabled, true);
      assert.equal(run1.dryRunSafeguards.alertDispatchDisabled, true);
      assert.equal(run1.rejects.length, 3, 'all 3 invalid records must be explicitly recorded in rejects report');
      const reasonCodes = run1.rejects.map((r) => r.reasonCode).sort();
      assert.deepEqual(reasonCodes, ['invalid_signal_contract', 'unknown_tenant_ownership', 'unknown_tenant_ownership']);
      assert.equal(run1.counts.signals.accepted, bundle.signals.length);
      assert.equal(run1.counts.signals.rejected, 2);
      assert.equal(run1.counts.wallets.accepted, bundle.wallets.length);
      assert.equal(run1.counts.wallets.rejected, 1);
      assert.equal(run1.checkpoint.cursor, bundle.checkpoint.cursor);
      assert.equal(store.getCheckpoint(bundle.checkpoint.sourceId)?.cursor, bundle.checkpoint.cursor);

      // Re-run on the same destination: must be 100% idempotent (0 new inserts, identical hashes).
      const run2 = runDryRunCopy({ bundle: dirtyBundle, tenantMap, store, nowMs: Date.parse('2026-03-08T15:01:00Z') });
      assert.equal(run2.counts.signals.inserted, 0);
      assert.equal(run2.counts.wallets.inserted, 0);
      assert.equal(run2.counts.alerts.inserted, 0);
      assert.deepEqual(run2.hashes, run1.hashes);

      // Shadow-read reconciliation against clean source records must match 100%.
      const recon = reconcileShadowRead({ bundle, tenantMap, store });
      assert.equal(recon.matched, true);
      assert.equal(recon.mismatches.length, 0);
    } finally {
      store.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('T06 proxy-loop guard rejects circular routing between Terminal and StratLab', () => {
  assert.throws(
    () => assertNoProxyLoop({
      terminalAdapterCallsStratLab: true,
      stratLabForwardsToTerminal: true,
      terminalBaseUrl: 'https://terminal.internal',
      stratLabBaseUrl: 'https://stratlab.internal',
    }),
    /proxy loop/i,
  );
  assert.doesNotThrow(() => assertNoProxyLoop({
    terminalAdapterCallsStratLab: false,
    stratLabForwardsToTerminal: true,
    terminalBaseUrl: 'https://terminal.internal',
    stratLabBaseUrl: 'https://stratlab.internal',
  }));
});

test('T06 staging cutover rehearsal verifies fence transfer, alert dedupe ledger, reverse-delta rollback, and refuses remote/prod', async () => {
  const tmp = tempDir();
  try {
    // Hard safety guard: never execute cutover rehearsal when TERMINAL_PROFILE=remote.
    await assert.rejects(
      () => rehearseStagingCutover({
        workDir: tmp.dir,
        passphrase: TEST_BACKUP_KEY,
        env: { TERMINAL_PROFILE: 'remote' },
        allowStagingRehearsal: true,
      }),
      /production|remote/i,
    );

    const report = await rehearseStagingCutover({
      workDir: tmp.dir,
      passphrase: TEST_BACKUP_KEY,
      env: { TERMINAL_PROFILE: 'local' },
      allowStagingRehearsal: true,
    });

    assert.equal(report.ok, true);
    assert.equal(report.schemaDigest, computeSchemaDigest());
    assert.equal(report.backupProof.sourceBackupVerified, true);
    assert.equal(report.backupProof.destinationBackupVerified, true);
    assert.equal(report.dryRun.idempotentHashesMatch, true);
    assert.ok(report.dryRun.rejectsCount > 0, 'rehearsal verifies rejects report captures invalid rows');
    assert.equal(report.shadowRead.matched, true);
    assert.equal(report.cutover.sourceCollectorStopped, true);
    assert.equal(report.cutover.destinationFenceToken, 1);
    assert.equal(report.cutover.proxyLoopFree, true);
    assert.equal(report.cutover.duplicateAlertsSuppressed, true);
    assert.equal(report.cutover.postCutoverNewAlertDelivered, true);
    assert.equal(report.reverseDelta.exportedSignals > 0, true);
    assert.equal(report.reverseDelta.reconciledHashesMatch, true);
    assert.equal(report.reverseDelta.ownershipReturnedToSource, true);

    // Also verify exportReverseDelta directly against a store with post-cutover writes.
    const directStore = new SqliteSmartMoneyStore(path.join(tmp.dir, 'direct-rev.sqlite'));
    directStore.open();
    try {
      const { bundle, tenantMap } = createStagingSourceFixture();
      runDryRunCopy({ bundle, tenantMap, store: directStore, nowMs: Date.parse('2026-03-08T15:00:00Z') });
      const app = new SmartMoneyApplication({ store: directStore, clock: makeClock('2026-03-08T16:10:00Z'), logger: NOOP_LOGGER });
      await app.signals.ingest(tenantMap['user-alice'], [{
        ...bundle.signals[0].record,
        sourceEventId: 'post-cutover-sig-1',
        availableAt: '2026-03-08T16:05:00Z',
        observedAt: '2026-03-08T16:04:00Z',
        eventTime: '2026-03-08T16:04:00Z',
        label: 'Post-cutover signal',
      }]);
      const delta = exportReverseDelta({
        store: directStore,
        tenantMap,
        afterIso: bundle.checkpoint.lastAvailableAt,
      });
      assert.equal(delta.signals.length, 1);
      assert.equal(delta.signals[0].record.sourceEventId, 'post-cutover-sig-1');
      assert.equal(delta.signals[0].sourceTenantId, 'user-alice');
      assert.ok(delta.alerts.length >= 1);
    } finally {
      directStore.close();
    }
  } finally {
    tmp.cleanup();
  }
});
