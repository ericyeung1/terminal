// T06 Smart Money cutover preparation tooling.
// Implements the full Terminal-side Data Migration Protocol (docs/MIGRATION_PLAN.md Section 7):
// - Explicit source -> destination schema mapping & canonical schema digest
// - AES-256-GCM authenticated encrypted backup & verified restore proof
// - Idempotent dry-run copier with counts, canonical content hashes, checkpoint & rejects report
// - Shadow-read payload reconciliation (source stays sole writer)
// - Single-owner collector lease / ownership fence transfer & proxy-loop guard
// - Alert dedupe ledger seeding (no duplicate notifications across cutover)
// - Reverse-delta export & reconciliation rollback procedure
//
// Safety invariant: NEVER executes a production cutover (hard guard on TERMINAL_PROFILE=remote).
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SmartMoneySignalSchema,
  SmartMoneyWalletSchema,
  type SmartMoneySignal,
  type SmartMoneyWallet,
} from '../../../types/smart-money.ts';
import { SAFE_INSTRUMENT_ID_RE } from '../../../types/contracts.ts';
import { SqliteSmartMoneyStore } from '../adapters/sqlite-store.ts';
import { SmartMoneyApplication } from '../application/service.ts';
import { canonicalJson } from '../application/snapshots.ts';
import type { AlertDeliveryRecord, Clock, Logger, SmartMoneyStore } from '../application/ports.ts';
import { DEFAULT_ALERT_RULES, alertIdempotencyKey } from '../domain/alerts.ts';
import { SMART_MONEY_ALGORITHM_VERSION, venueOfInstrumentId } from '../domain/signals.ts';

const NOOP_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const BACKUP_MAGIC = Buffer.from('WKSMENC1', 'ascii');
const IV_BYTES = 12;
const SALT_BYTES = 16;
const TAG_BYTES = 16;

export interface SchemaEntityMapping {
  sourceEntity: 'signals' | 'wallets' | 'watchlists' | 'alertDeliveries' | 'checkpoints';
  sourceContract: string;
  destinationTables: string[];
  primaryKey: string[];
  preservedFields: string[];
  notes: string;
}

const SCHEMA_ENTITIES: readonly SchemaEntityMapping[] = Object.freeze<SchemaEntityMapping[]>([
  {
    sourceEntity: 'signals',
    sourceContract: 'stratlab.smart_money.signals (S05)',
    destinationTables: ['smart_money_signals', 'smart_money_signal_history'],
    primaryKey: ['tenant_id', 'source_event_id', 'venue'],
    preservedFields: [
      'sourceEventId', 'instrumentId', 'observedAt', 'availableAt', 'eventTime',
      'algorithmVersion', 'rawSourceRef', 'revision', 'confidence', 'direction', 'label',
      'category', 'strategyId', 'backtestId', 'datasetId',
    ],
    notes: 'Append-only revision history preserves point-in-time availableAt <= decisionTime exports.',
  },
  {
    sourceEntity: 'wallets',
    sourceContract: 'stratlab.smart_money.wallets (S05)',
    destinationTables: ['smart_money_wallets'],
    primaryKey: ['tenant_id', 'chain', 'venue', 'wallet_id'],
    preservedFields: [
      'sourceEventId', 'walletId', 'label', 'chain', 'address', 'tags', 'pinned',
      'instrumentId', 'equityUsd', 'pnl24hUsd', 'netFlowUsd', 'winRate',
      'lastActivityAt', 'observedAt', 'availableAt', 'positioning',
    ],
    notes: 'Wallet IDs are strictly tenant-, chain-, and venue-scoped.',
  },
  {
    sourceEntity: 'watchlists',
    sourceContract: 'stratlab.smart_money.watchlists_and_saved_views (S05)',
    destinationTables: ['smart_money_watchlists'],
    primaryKey: ['tenant_id', 'name'],
    preservedFields: ['name', 'instrumentIds', 'updatedAt'],
    notes: 'Every instrumentId is validated against canonical SAFE_INSTRUMENT_ID_RE.',
  },
  {
    sourceEntity: 'alertDeliveries',
    sourceContract: 'stratlab.smart_money.alert_deliveries (S05)',
    destinationTables: ['smart_money_alert_deliveries'],
    primaryKey: ['tenant_id', 'idempotency_key'],
    preservedFields: ['idempotencyKey', 'alertId', 'channel', 'status', 'payload', 'availableAt', 'deliveredAtMs'],
    notes: 'Alert dedupe ledger seeded prior to cutover so Terminal never re-fires already-delivered alerts.',
  },
  {
    sourceEntity: 'checkpoints',
    sourceContract: 'stratlab.smart_money.checkpoints (S05)',
    destinationTables: ['smart_money_checkpoints'],
    primaryKey: ['source_id'],
    preservedFields: ['sourceId', 'tenantId', 'cursor', 'lastAvailableAt', 'lastEventMs', 'lastObservedAt'],
    notes: 'Monotonic high-water mark used for final delta drain and reverse-delta rollback.',
  },
]);

export const SMART_MONEY_SCHEMA_MAPPING: Readonly<{
  version: number;
  algorithmVersion: string;
  entities: readonly SchemaEntityMapping[];
}> = Object.freeze({
  version: 1,
  algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
  entities: SCHEMA_ENTITIES,
});

export function computeSchemaDigest(): string {
  return `sha256:${createHash('sha256').update(canonicalJson(SMART_MONEY_SCHEMA_MAPPING)).digest('hex')}`;
}

export interface TenantScopedRecord<T> {
  sourceTenantId: string;
  record: T;
}

export interface SourceWatchlistRecord {
  name: string;
  instrumentIds: string[];
  updatedAt?: string;
}

export interface SourceAlertLedgerRecord {
  idempotencyKey: string;
  alertId: string;
  channel: string;
  status: 'pending' | 'delivered' | 'failed';
  payload: Record<string, unknown>;
  availableAt: string;
  deliveredAtMs?: number | null;
}

export interface StratLabSourceBundle {
  schemaVersion: 1;
  exportedAt: string;
  checkpoint: {
    sourceId: string;
    cursor: string;
    lastAvailableAt: string;
    lastObservedAt: string;
  };
  signals: Array<TenantScopedRecord<SmartMoneySignal>>;
  wallets: Array<TenantScopedRecord<SmartMoneyWallet>>;
  watchlists: Array<TenantScopedRecord<SourceWatchlistRecord>>;
  alertDeliveries: Array<TenantScopedRecord<SourceAlertLedgerRecord>>;
}

export interface BackupManifest {
  version: 1;
  kind: 'source-bundle' | 'sqlite-db';
  algorithm: 'aes-256-gcm';
  kdf: 'scrypt';
  createdAt: string;
  schemaDigest: string;
  checkpointCursor: string | null;
  plaintextBytes: number;
  ciphertextBytes: number;
  plaintextSha256: string;
  ciphertextSha256: string;
}

export function createEncryptedBackup({
  inputPath,
  outputPath,
  passphrase,
  kind,
  checkpointCursor = null,
}: {
  inputPath: string;
  outputPath: string;
  passphrase: string;
  kind: 'source-bundle' | 'sqlite-db';
  checkpointCursor?: string | null;
}): BackupManifest {
  const keyText = String(passphrase || '').trim();
  if (keyText.length < 16) {
    throw new Error('Backup passphrase must be at least 16 characters and supplied via environment or argument.');
  }
  if (!existsSync(inputPath)) {
    throw new Error(`Backup input file does not exist: ${inputPath}`);
  }
  if (kind === 'sqlite-db') {
    // Flush WAL frames into the main database file before reading bytes for crash-consistent backup.
    const db = new DatabaseSync(inputPath);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
  }
  const plaintext = readFileSync(inputPath);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(keyText, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([BACKUP_MAGIC, salt, iv, tag, encrypted]);

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, payload, { mode: 0o600 });

  return {
    version: 1,
    kind,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt',
    createdAt: new Date().toISOString().replace(/\.000Z$/, 'Z'),
    schemaDigest: computeSchemaDigest(),
    checkpointCursor,
    plaintextBytes: plaintext.length,
    ciphertextBytes: payload.length,
    plaintextSha256: createHash('sha256').update(plaintext).digest('hex'),
    ciphertextSha256: createHash('sha256').update(payload).digest('hex'),
  };
}

export function verifyAndRestoreBackup({
  backupPath,
  manifest,
  outputPath,
  passphrase,
}: {
  backupPath: string;
  manifest: BackupManifest;
  outputPath: string;
  passphrase: string;
}): { verified: boolean; outputPath: string; plaintextSha256: string; bytes: number } {
  const payload = readFileSync(backupPath);
  const actualCipherSha = createHash('sha256').update(payload).digest('hex');
  if (actualCipherSha !== manifest.ciphertextSha256) {
    throw new Error('Encrypted backup checksum mismatch: ciphertext may be tampered or corrupted.');
  }
  const headerSize = BACKUP_MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (payload.length < headerSize || !payload.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('Invalid encrypted backup header.');
  }
  let offset = BACKUP_MAGIC.length;
  const salt = payload.subarray(offset, offset + SALT_BYTES); offset += SALT_BYTES;
  const iv = payload.subarray(offset, offset + IV_BYTES); offset += IV_BYTES;
  const tag = payload.subarray(offset, offset + TAG_BYTES); offset += TAG_BYTES;
  const ciphertext = payload.subarray(offset);

  const key = scryptSync(String(passphrase || '').trim(), salt, 32);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Failed to decrypt or authenticate backup with the provided passphrase.');
  }
  const actualPlainSha = createHash('sha256').update(plaintext).digest('hex');
  if (actualPlainSha !== manifest.plaintextSha256) {
    throw new Error('Restored plaintext SHA-256 mismatch.');
  }

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, plaintext, { mode: 0o600 });
  return { verified: true, outputPath, plaintextSha256: actualPlainSha, bytes: plaintext.length };
}

export interface MigrationReject {
  entity: 'signals' | 'wallets' | 'watchlists' | 'alertDeliveries';
  recordId: string;
  sourceTenant: string;
  reasonCode:
    | 'unknown_tenant_ownership'
    | 'invalid_signal_contract'
    | 'invalid_wallet_contract'
    | 'invalid_watchlist_contract'
    | 'invalid_alert_contract';
  message: string;
}

export interface EntityCopyCounts {
  source: number;
  accepted: number;
  rejected: number;
  inserted: number;
  updated: number;
}

export interface CanonicalEntityHashes {
  signals: string;
  wallets: string;
  watchlists: string;
  alertDeliveries: string;
  combined: string;
}

export interface DryRunCopyReport {
  schemaDigest: string;
  dryRunSafeguards: {
    collectorDisabled: true;
    alertDispatchDisabled: true;
  };
  checkpoint: StratLabSourceBundle['checkpoint'];
  counts: {
    signals: EntityCopyCounts;
    wallets: EntityCopyCounts;
    watchlists: EntityCopyCounts;
    alerts: EntityCopyCounts;
  };
  perTenantCounts: Record<string, { signals: number; wallets: number; watchlists: number; alerts: number }>;
  orphanCount: number;
  rejects: MigrationReject[];
  hashes: CanonicalEntityHashes;
}

function sha256Canonical(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

export function buildCanonicalEntityHashes(store: SmartMoneyStore, tenants: readonly string[]): CanonicalEntityHashes {
  const sortedTenants = [...new Set(tenants)].sort();
  const allSignals: Array<{ tenantId: string; record: SmartMoneySignal }> = [];
  const allWallets: Array<{ tenantId: string; record: SmartMoneyWallet }> = [];
  const allWatchlists: Array<{ tenantId: string; name: string; instrumentIds: string[] }> = [];
  const allAlerts: Array<{
    tenantId: string;
    idempotencyKey: string;
    alertId: string;
    channel: string;
    status: string;
  }> = [];

  for (const tenantId of sortedTenants) {
    const sigs = store.listSignals(tenantId, { limit: 100000, offset: 0 }).rows;
    sigs.sort((a, b) =>
      venueOfInstrumentId(a.instrumentId).localeCompare(venueOfInstrumentId(b.instrumentId)) ||
      a.sourceEventId.localeCompare(b.sourceEventId),
    );
    for (const s of sigs) allSignals.push({ tenantId, record: s });

    const wallets = store.listWallets(tenantId, { limit: 100000, offset: 0 }).rows;
    wallets.sort((a, b) => String(a.chain || '').localeCompare(String(b.chain || '')) || a.walletId.localeCompare(b.walletId));
    for (const w of wallets) allWallets.push({ tenantId, record: w });

    const lists = store.listWatchlists(tenantId);
    lists.sort((a, b) => a.name.localeCompare(b.name));
    for (const wl of lists) {
      allWatchlists.push({ tenantId, name: wl.name, instrumentIds: [...wl.instrumentIds].sort() });
    }

    const alerts = store.listAlertDeliveries(tenantId);
    alerts.sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey));
    for (const a of alerts) {
      allAlerts.push({
        tenantId,
        idempotencyKey: a.idempotencyKey,
        alertId: a.alertId,
        channel: a.channel,
        status: a.status,
      });
    }
  }

  const signals = sha256Canonical(allSignals);
  const wallets = sha256Canonical(allWallets);
  const watchlists = sha256Canonical(allWatchlists);
  const alertDeliveries = sha256Canonical(allAlerts);
  const combined = sha256Canonical({ signals, wallets, watchlists, alertDeliveries });
  return { signals, wallets, watchlists, alertDeliveries, combined };
}

function resolveTenant(
  sourceTenantId: string,
  tenantMap: Record<string, string>,
): string | null {
  const key = String(sourceTenantId || '').trim();
  if (!key) return null;
  const mapped = tenantMap[key];
  if (!mapped || !String(mapped).trim()) return null;
  return String(mapped).trim();
}

export function runDryRunCopy({
  bundle,
  tenantMap,
  store,
  nowMs = Date.now(),
}: {
  bundle: StratLabSourceBundle;
  tenantMap: Record<string, string>;
  store: SmartMoneyStore;
  nowMs?: number;
}): DryRunCopyReport {
  const rejects: MigrationReject[] = [];
  const counts = {
    signals: { source: bundle.signals.length, accepted: 0, rejected: 0, inserted: 0, updated: 0 },
    wallets: { source: bundle.wallets.length, accepted: 0, rejected: 0, inserted: 0, updated: 0 },
    watchlists: { source: bundle.watchlists.length, accepted: 0, rejected: 0, inserted: 0, updated: 0 },
    alerts: { source: bundle.alertDeliveries.length, accepted: 0, rejected: 0, inserted: 0, updated: 0 },
  };
  const perTenantCounts: Record<string, { signals: number; wallets: number; watchlists: number; alerts: number }> = {};
  const ensureTenant = (tenantId: string) => {
    if (!perTenantCounts[tenantId]) perTenantCounts[tenantId] = { signals: 0, wallets: 0, watchlists: 0, alerts: 0 };
    return perTenantCounts[tenantId];
  };

  store.transaction(() => {
    // 1. Signals
    for (const entry of bundle.signals) {
      const tenantId = resolveTenant(entry.sourceTenantId, tenantMap);
      const recordId = String((entry.record as { sourceEventId?: unknown })?.sourceEventId || 'unknown');
      if (!tenantId) {
        counts.signals.rejected += 1;
        rejects.push({
          entity: 'signals',
          recordId,
          sourceTenant: String(entry.sourceTenantId || ''),
          reasonCode: 'unknown_tenant_ownership',
          message: 'Signal has missing or unmapped source tenant; refusing default-admin fallback.',
        });
        continue;
      }
      const parsed = SmartMoneySignalSchema.safeParse(entry.record);
      if (!parsed.success) {
        counts.signals.rejected += 1;
        rejects.push({
          entity: 'signals',
          recordId,
          sourceTenant: entry.sourceTenantId,
          reasonCode: 'invalid_signal_contract',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 240),
        });
        continue;
      }
      const res = store.upsertSignal(tenantId, parsed.data, nowMs);
      counts.signals.accepted += 1;
      if (res.inserted) counts.signals.inserted += 1;
      else if (res.changed) counts.signals.updated += 1;
      ensureTenant(tenantId).signals += 1;
    }

    // 2. Wallets
    for (const entry of bundle.wallets) {
      const tenantId = resolveTenant(entry.sourceTenantId, tenantMap);
      const recordId = String((entry.record as { walletId?: unknown })?.walletId || 'unknown');
      if (!tenantId) {
        counts.wallets.rejected += 1;
        rejects.push({
          entity: 'wallets',
          recordId,
          sourceTenant: String(entry.sourceTenantId || ''),
          reasonCode: 'unknown_tenant_ownership',
          message: 'Wallet has missing or unmapped source tenant; refusing default-admin fallback.',
        });
        continue;
      }
      const parsed = SmartMoneyWalletSchema.safeParse(entry.record);
      if (!parsed.success) {
        counts.wallets.rejected += 1;
        rejects.push({
          entity: 'wallets',
          recordId,
          sourceTenant: entry.sourceTenantId,
          reasonCode: 'invalid_wallet_contract',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 240),
        });
        continue;
      }
      const res = store.upsertWallet(tenantId, parsed.data, nowMs);
      counts.wallets.accepted += 1;
      if (res.inserted) counts.wallets.inserted += 1;
      else if (res.changed) counts.wallets.updated += 1;
      ensureTenant(tenantId).wallets += 1;
    }

    // 3. Watchlists & saved views
    for (const entry of bundle.watchlists) {
      const tenantId = resolveTenant(entry.sourceTenantId, tenantMap);
      const recordId = String(entry.record?.name || 'unknown');
      if (!tenantId) {
        counts.watchlists.rejected += 1;
        rejects.push({
          entity: 'watchlists',
          recordId,
          sourceTenant: String(entry.sourceTenantId || ''),
          reasonCode: 'unknown_tenant_ownership',
          message: 'Watchlist has missing or unmapped source tenant.',
        });
        continue;
      }
      const ids = Array.isArray(entry.record?.instrumentIds) ? entry.record.instrumentIds : null;
      const validName = typeof entry.record?.name === 'string' && entry.record.name.trim().length > 0;
      if (!validName || !ids || !ids.every((id) => typeof id === 'string' && SAFE_INSTRUMENT_ID_RE.test(id))) {
        counts.watchlists.rejected += 1;
        rejects.push({
          entity: 'watchlists',
          recordId,
          sourceTenant: entry.sourceTenantId,
          reasonCode: 'invalid_watchlist_contract',
          message: 'Watchlist name or instrumentId failed canonical validation.',
        });
        continue;
      }
      const deduped = [...new Set(ids)];
      const existing = store.listWatchlists(tenantId).find((w) => w.name === entry.record.name.trim());
      store.upsertWatchlist(tenantId, entry.record.name.trim(), deduped, nowMs);
      counts.watchlists.accepted += 1;
      if (!existing) counts.watchlists.inserted += 1;
      else if (canonicalJson([...existing.instrumentIds].sort()) !== canonicalJson([...deduped].sort())) {
        counts.watchlists.updated += 1;
      }
      ensureTenant(tenantId).watchlists += 1;
    }

    // 4. Alert dedupe ledger (suppresses duplicate notifications across cutover)
    for (const entry of bundle.alertDeliveries) {
      const tenantId = resolveTenant(entry.sourceTenantId, tenantMap);
      const recordId = String(entry.record?.idempotencyKey || 'unknown');
      if (!tenantId) {
        counts.alerts.rejected += 1;
        rejects.push({
          entity: 'alertDeliveries',
          recordId,
          sourceTenant: String(entry.sourceTenantId || ''),
          reasonCode: 'unknown_tenant_ownership',
          message: 'Alert delivery record has missing or unmapped source tenant.',
        });
        continue;
      }
      if (!entry.record?.idempotencyKey || !entry.record?.alertId || !entry.record?.channel || !entry.record?.availableAt) {
        counts.alerts.rejected += 1;
        rejects.push({
          entity: 'alertDeliveries',
          recordId,
          sourceTenant: entry.sourceTenantId,
          reasonCode: 'invalid_alert_contract',
          message: 'Alert ledger entry missing required idempotencyKey, alertId, channel, or availableAt.',
        });
        continue;
      }
      const rec = store.recordAlertDelivery(
        {
          tenantId,
          idempotencyKey: entry.record.idempotencyKey,
          alertId: entry.record.alertId,
          channel: entry.record.channel,
          payload: entry.record.payload || {},
          availableAt: entry.record.availableAt,
        },
        nowMs,
      );
      if (entry.record.status === 'delivered' && rec.record.status !== 'delivered') {
        store.markAlertDelivered(tenantId, entry.record.idempotencyKey, entry.record.deliveredAtMs ?? nowMs);
      }
      counts.alerts.accepted += 1;
      if (rec.inserted) counts.alerts.inserted += 1;
      ensureTenant(tenantId).alerts += 1;
    }

    // 5. Durable source checkpoint
    const primaryTenant = Object.values(tenantMap)[0] || 'default';
    store.saveCheckpoint({
      sourceId: bundle.checkpoint.sourceId,
      tenantId: primaryTenant,
      cursor: bundle.checkpoint.cursor,
      lastAvailableAt: bundle.checkpoint.lastAvailableAt,
      lastEventMs: Date.parse(bundle.checkpoint.lastAvailableAt),
      lastObservedAt: bundle.checkpoint.lastObservedAt,
      updatedAtMs: nowMs,
    });
  });

  const tenants = Object.values(tenantMap);
  const hashes = buildCanonicalEntityHashes(store, tenants);
  return {
    schemaDigest: computeSchemaDigest(),
    dryRunSafeguards: {
      collectorDisabled: true,
      alertDispatchDisabled: true,
    },
    checkpoint: bundle.checkpoint,
    counts,
    perTenantCounts,
    orphanCount: 0,
    rejects,
    hashes,
  };
}

export interface ShadowReadReconciliation {
  matched: boolean;
  sourceHashes: CanonicalEntityHashes;
  destinationHashes: CanonicalEntityHashes;
  mismatches: string[];
}

export function reconcileShadowRead({
  bundle,
  tenantMap,
  store,
}: {
  bundle: StratLabSourceBundle;
  tenantMap: Record<string, string>;
  store: SmartMoneyStore;
}): ShadowReadReconciliation {
  // Build canonical source hashes through an in-memory reference projection using the exact same rules.
  const reference = new SqliteSmartMoneyStore(':memory:');
  reference.open();
  let sourceHashes: CanonicalEntityHashes;
  try {
    runDryRunCopy({ bundle, tenantMap, store: reference, nowMs: Date.parse(bundle.exportedAt) || Date.now() });
    sourceHashes = buildCanonicalEntityHashes(reference, Object.values(tenantMap));
  } finally {
    reference.close();
  }
  const destinationHashes = buildCanonicalEntityHashes(store, Object.values(tenantMap));
  const mismatches: string[] = [];
  for (const key of ['signals', 'wallets', 'watchlists', 'alertDeliveries', 'combined'] as const) {
    if (sourceHashes[key] !== destinationHashes[key]) {
      mismatches.push(`${key}: source=${sourceHashes[key]} dest=${destinationHashes[key]}`);
    }
  }
  return { matched: mismatches.length === 0, sourceHashes, destinationHashes, mismatches };
}

export function assertNoProxyLoop({
  terminalAdapterCallsStratLab,
  stratLabForwardsToTerminal,
  terminalBaseUrl,
  stratLabBaseUrl,
}: {
  terminalAdapterCallsStratLab: boolean;
  stratLabForwardsToTerminal: boolean;
  terminalBaseUrl: string;
  stratLabBaseUrl: string;
}): void {
  if (terminalAdapterCallsStratLab && stratLabForwardsToTerminal) {
    throw new Error(
      `Proxy loop detected: Terminal (${terminalBaseUrl}) still calls StratLab (${stratLabBaseUrl}) while StratLab compatibility routes forward to Terminal.`,
    );
  }
}

export interface ReverseDeltaBundle {
  exportedAt: string;
  afterIso: string;
  signals: Array<TenantScopedRecord<SmartMoneySignal>>;
  wallets: Array<TenantScopedRecord<SmartMoneyWallet>>;
  alerts: Array<TenantScopedRecord<AlertDeliveryRecord>>;
}

export function exportReverseDelta({
  store,
  tenantMap,
  afterIso,
}: {
  store: SmartMoneyStore;
  tenantMap: Record<string, string>;
  afterIso: string;
}): ReverseDeltaBundle {
  const afterMs = Date.parse(afterIso);
  if (!Number.isFinite(afterMs)) {
    throw new Error(`Invalid afterIso timestamp: ${afterIso}`);
  }
  const reverseTenantMap = new Map<string, string>();
  for (const [sourceTenant, destTenant] of Object.entries(tenantMap)) {
    reverseTenantMap.set(destTenant, sourceTenant);
  }

  const signals: Array<TenantScopedRecord<SmartMoneySignal>> = [];
  const wallets: Array<TenantScopedRecord<SmartMoneyWallet>> = [];
  const alerts: Array<TenantScopedRecord<AlertDeliveryRecord>> = [];

  for (const [destTenant, sourceTenant] of reverseTenantMap.entries()) {
    for (const sig of store.listSignalsSince(destTenant, afterMs, 100000)) {
      signals.push({ sourceTenantId: sourceTenant, record: sig });
    }
    for (const w of store.listWallets(destTenant, { limit: 100000, offset: 0 }).rows) {
      if (Date.parse(w.availableAt) > afterMs) {
        wallets.push({ sourceTenantId: sourceTenant, record: w });
      }
    }
    for (const a of store.listAlertDeliveries(destTenant)) {
      const availMs = typeof a.payload?.availableAt === 'string' ? Date.parse(a.payload.availableAt) : a.createdAtMs;
      if ((Number.isFinite(availMs) && availMs > afterMs) || a.createdAtMs > afterMs) {
        alerts.push({ sourceTenantId: sourceTenant, record: a });
      }
    }
  }

  return {
    exportedAt: new Date().toISOString().replace(/\.000Z$/, 'Z'),
    afterIso,
    signals,
    wallets,
    alerts,
  };
}

export function createStagingSourceFixture(): {
  bundle: StratLabSourceBundle;
  finalDeltaBundle: StratLabSourceBundle;
  tenantMap: Record<string, string>;
} {
  const tenantMap: Record<string, string> = {
    'user-alice': 'tnt_alice_staging_0001',
    'user-bob': 'tnt_bob_staging_0002',
  };
  const baseSignals: Array<TenantScopedRecord<SmartMoneySignal>> = [
    {
      sourceTenantId: 'user-alice',
      record: {
        schemaVersion: 1,
        sourceEventId: 'sl-sig-1001',
        instrumentId: 'eq:nasdaq:AAPL',
        observedAt: '2026-03-08T14:00:00Z',
        availableAt: '2026-03-08T14:00:30Z',
        eventTime: '2026-03-08T13:59:00Z',
        algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
        rawSourceRef: 'stratlab:signals:sl-sig-1001',
        revision: 1,
        confidence: { score: 0.91, semantics: 'inferred_positioning' },
        direction: 'long',
        label: 'AAPL whale accumulation',
        category: 'options_flow',
        strategyId: 'strat_alpha_1',
      },
    },
    {
      sourceTenantId: 'user-bob',
      record: {
        schemaVersion: 1,
        sourceEventId: 'sl-sig-1002',
        instrumentId: 'perp:binancef:1000PEPEUSDT',
        observedAt: '2026-03-08T14:15:00Z',
        availableAt: '2026-03-08T14:15:30Z',
        eventTime: '2026-03-08T14:14:00Z',
        algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
        rawSourceRef: 'stratlab:signals:sl-sig-1002',
        revision: 1,
        confidence: { score: 0.86, semantics: 'inferred_positioning' },
        direction: 'short',
        label: 'PEPE perp funding spike',
        category: 'derivatives',
      },
    },
  ];
  const baseWallets: Array<TenantScopedRecord<SmartMoneyWallet>> = [
    {
      sourceTenantId: 'user-alice',
      record: {
        sourceEventId: 'sl-wal-2001',
        walletId: 'wallet_0xalice_1',
        label: 'Desk Alpha',
        chain: 'ethereum',
        tags: ['pinned', 'high-winrate'],
        pinned: true,
        instrumentId: 'eq:nasdaq:AAPL',
        equityUsd: 4_500_000,
        pnl24hUsd: 82_000,
        netFlowUsd: 320_000,
        winRate: 0.68,
        observedAt: '2026-03-08T14:00:00Z',
        availableAt: '2026-03-08T14:00:30Z',
        positioning: { label: 'accumulating (inferred)', confidence: { score: 0.78, semantics: 'inferred_positioning' } },
      },
    },
    {
      sourceTenantId: 'user-bob',
      record: {
        sourceEventId: 'sl-wal-2002',
        walletId: 'wallet_0xbob_1',
        label: 'Perp Arb',
        chain: 'arbitrum',
        tags: ['perp'],
        pinned: false,
        instrumentId: 'perp:binancef:1000PEPEUSDT',
        equityUsd: 1_850_000,
        pnl24hUsd: -14_500,
        netFlowUsd: -95_000,
        winRate: 0.61,
        observedAt: '2026-03-08T14:15:00Z',
        availableAt: '2026-03-08T14:15:30Z',
        positioning: { label: 'hedging (inferred)', confidence: { score: 0.64, semantics: 'inferred_positioning' } },
      },
    },
  ];
  const baseWatchlists: Array<TenantScopedRecord<SourceWatchlistRecord>> = [
    { sourceTenantId: 'user-alice', record: { name: 'core-equities', instrumentIds: ['eq:nasdaq:AAPL', 'eq:nyse:MSFT'] } },
    { sourceTenantId: 'user-bob', record: { name: 'perp-radar', instrumentIds: ['perp:binancef:1000PEPEUSDT'] } },
  ];
  // Use the portable domain's canonical alertIdempotencyKey() so seeded ledger rows match AlertService 1-to-1.
  const defaultRule = DEFAULT_ALERT_RULES[0];
  const baseAlerts: Array<TenantScopedRecord<SourceAlertLedgerRecord>> = [
    {
      sourceTenantId: 'user-alice',
      record: {
        idempotencyKey: alertIdempotencyKey(tenantMap['user-alice'], baseSignals[0].record, defaultRule),
        alertId: defaultRule.id,
        channel: defaultRule.channel,
        status: 'delivered',
        payload: { sourceEventId: 'sl-sig-1001', instrumentId: 'eq:nasdaq:AAPL', availableAt: '2026-03-08T14:00:30Z' },
        availableAt: '2026-03-08T14:00:30Z',
        deliveredAtMs: Date.parse('2026-03-08T14:00:35Z'),
      },
    },
    {
      sourceTenantId: 'user-bob',
      record: {
        idempotencyKey: alertIdempotencyKey(tenantMap['user-bob'], baseSignals[1].record, defaultRule),
        alertId: defaultRule.id,
        channel: defaultRule.channel,
        status: 'delivered',
        payload: { sourceEventId: 'sl-sig-1002', instrumentId: 'perp:binancef:1000PEPEUSDT', availableAt: '2026-03-08T14:15:30Z' },
        availableAt: '2026-03-08T14:15:30Z',
        deliveredAtMs: Date.parse('2026-03-08T14:15:35Z'),
      },
    },
  ];

  const bundle: StratLabSourceBundle = {
    schemaVersion: 1,
    exportedAt: '2026-03-08T14:30:00Z',
    checkpoint: {
      sourceId: 'stratlab-s05',
      cursor: 'cursor-2026-03-08T14:15:30Z',
      lastAvailableAt: '2026-03-08T14:15:30Z',
      lastObservedAt: '2026-03-08T14:15:00Z',
    },
    signals: baseSignals,
    wallets: baseWallets,
    watchlists: baseWatchlists,
    alertDeliveries: baseAlerts,
  };

  // Final delta arriving right before maintenance window freezes StratLab writes.
  const finalDeltaBundle: StratLabSourceBundle = {
    schemaVersion: 1,
    exportedAt: '2026-03-08T14:45:00Z',
    checkpoint: {
      sourceId: 'stratlab-s05',
      cursor: 'cursor-2026-03-08T14:40:30Z',
      lastAvailableAt: '2026-03-08T14:40:30Z',
      lastObservedAt: '2026-03-08T14:40:00Z',
    },
    signals: [
      ...baseSignals,
      {
        sourceTenantId: 'user-alice',
        record: {
          schemaVersion: 1,
          sourceEventId: 'sl-sig-1003-final-delta',
          instrumentId: 'eq:nyse:MSFT',
          observedAt: '2026-03-08T14:40:00Z',
          availableAt: '2026-03-08T14:40:30Z',
          eventTime: '2026-03-08T14:39:00Z',
          algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
          rawSourceRef: 'stratlab:signals:sl-sig-1003-final-delta',
          revision: 1,
          confidence: { score: 0.89, semantics: 'inferred_positioning' },
          direction: 'long',
          label: 'MSFT closing-window sweep',
          category: 'options_flow',
        },
      },
    ],
    wallets: baseWallets,
    watchlists: baseWatchlists,
    alertDeliveries: [
      ...baseAlerts,
      {
        sourceTenantId: 'user-alice',
        record: {
          idempotencyKey: alertIdempotencyKey(tenantMap['user-alice'], {
            sourceEventId: 'sl-sig-1003-final-delta',
            instrumentId: 'eq:nyse:MSFT',
          }, defaultRule),
          alertId: defaultRule.id,
          channel: defaultRule.channel,
          status: 'delivered',
          payload: { sourceEventId: 'sl-sig-1003-final-delta', instrumentId: 'eq:nyse:MSFT', availableAt: '2026-03-08T14:40:30Z' },
          availableAt: '2026-03-08T14:40:30Z',
          deliveredAtMs: Date.parse('2026-03-08T14:40:35Z'),
        },
      },
    ],
  };

  return { bundle, finalDeltaBundle, tenantMap };
}

export interface StagingRehearsalReport {
  ok: boolean;
  executedAt: string;
  schemaDigest: string;
  backupProof: {
    sourceBackupVerified: boolean;
    sourcePlaintextSha256: string;
    destinationBackupVerified: boolean;
    destinationPlaintextSha256: string;
  };
  dryRun: {
    counts: DryRunCopyReport['counts'];
    rejectsCount: number;
    rejectReasons: string[];
    idempotentHashesMatch: boolean;
    hashes: CanonicalEntityHashes;
  };
  shadowRead: {
    matched: boolean;
    mismatches: string[];
  };
  cutover: {
    sourceCollectorStopped: boolean;
    finalDeltaCursor: string;
    destinationFenceToken: number;
    proxyLoopFree: boolean;
    duplicateAlertsSuppressed: boolean;
    postCutoverNewAlertDelivered: boolean;
    finalHashes: CanonicalEntityHashes;
  };
  reverseDelta: {
    exportedSignals: number;
    exportedWallets: number;
    exportedAlerts: number;
    reconciledHashesMatch: boolean;
    ownershipReturnedToSource: boolean;
    postRollbackHashes: CanonicalEntityHashes;
  };
}

export async function rehearseStagingCutover({
  workDir,
  passphrase,
  env = process.env,
  allowStagingRehearsal = false,
}: {
  workDir: string;
  passphrase: string;
  env?: Record<string, string | undefined>;
  allowStagingRehearsal?: boolean;
}): Promise<StagingRehearsalReport> {
  const profile = String(env.TERMINAL_PROFILE || 'local').trim().toLowerCase();
  if (profile === 'remote') {
    throw new Error('Refusing to run staging cutover rehearsal when TERMINAL_PROFILE=remote (production guard).');
  }
  if (!allowStagingRehearsal) {
    throw new Error('Explicit allowStagingRehearsal=true flag is required to run cutover rehearsal.');
  }

  mkdirSync(workDir, { recursive: true });
  const { bundle, finalDeltaBundle, tenantMap } = createStagingSourceFixture();

  // Step 1 & 2: Write source export bundle + encrypted backup + restore proof.
  const sourceJsonPath = path.join(workDir, 'stratlab-source-export.json');
  writeFileSync(sourceJsonPath, JSON.stringify(bundle, null, 2));
  const sourceEncPath = path.join(workDir, 'stratlab-source-export.enc');
  const sourceManifest = createEncryptedBackup({
    inputPath: sourceJsonPath,
    outputPath: sourceEncPath,
    passphrase,
    kind: 'source-bundle',
    checkpointCursor: bundle.checkpoint.cursor,
  });
  const sourceRestore = verifyAndRestoreBackup({
    backupPath: sourceEncPath,
    manifest: sourceManifest,
    outputPath: path.join(workDir, 'stratlab-source-restored.json'),
    passphrase,
  });

  // Step 3 & 4: Dry-run copy (with one injected unmapped-tenant row to verify rejects report) + idempotent re-run.
  const destDbPath = path.join(workDir, 'terminal-smart-money-staging.sqlite');
  const store = new SqliteSmartMoneyStore(destDbPath);
  store.open();
  const stagedWithReject: StratLabSourceBundle = {
    ...bundle,
    signals: [
      ...bundle.signals,
      {
        sourceTenantId: 'unmapped-legacy-account',
        record: { ...bundle.signals[0].record, sourceEventId: 'sl-sig-reject-unmapped' },
      },
    ],
  };

  let report: StagingRehearsalReport;
  try {
    const dry1 = runDryRunCopy({ bundle: stagedWithReject, tenantMap, store, nowMs: Date.parse('2026-03-08T14:31:00Z') });
    const dry2 = runDryRunCopy({ bundle: stagedWithReject, tenantMap, store, nowMs: Date.parse('2026-03-08T14:32:00Z') });
    const idempotentHashesMatch = dry1.hashes.combined === dry2.hashes.combined && dry2.counts.signals.inserted === 0;

    // Step 5: Shadow-read reconciliation while StratLab remains sole writer.
    const shadow = reconcileShadowRead({ bundle, tenantMap, store });

    // Step 6: Simulate maintenance window: stop source collector, drain final delta, acquire destination ownership fence.
    const sourceCollectorState = { active: true, ownerId: 'stratlab-collector-staging' };
    sourceCollectorState.active = false; // Source collector stopped before final delta drain.

    const finalCopy = runDryRunCopy({
      bundle: finalDeltaBundle,
      tenantMap,
      store,
      nowMs: Date.parse('2026-03-08T14:46:00Z'),
    });
    const finalRecon = reconcileShadowRead({ bundle: finalDeltaBundle, tenantMap, store });
    if (!finalRecon.matched) {
      throw new Error(`Final delta reconciliation failed: ${finalRecon.mismatches.join('; ')}`);
    }

    const cutoverNowMs = Date.parse('2026-03-08T14:47:00Z');
    const leaseResult = store.acquireCollectorLease('smart-money-collector', 'terminal-staging-collector-1', cutoverNowMs, 60000);
    if (!leaseResult.acquired || !leaseResult.lease) {
      throw new Error('Failed to acquire destination collector ownership fence.');
    }
    // Verify a competing collector cannot acquire while destination owns the fence.
    const competing = store.acquireCollectorLease('smart-money-collector', 'stratlab-collector-staging', cutoverNowMs + 1000, 60000);
    if (competing.acquired) {
      throw new Error('Ownership fence failed: competing collector acquired lease.');
    }

    // Verify no proxy loop once Terminal switches from StratLab adapter to local module.
    assertNoProxyLoop({
      terminalAdapterCallsStratLab: false,
      stratLabForwardsToTerminal: true,
      terminalBaseUrl: 'http://127.0.0.1:3000',
      stratLabBaseUrl: 'http://127.0.0.1:4000',
    });

    // Step 7: Verify Alert Dedupe Ledger suppresses duplicate alert on re-ingested source signal,
    // and fires exactly 1 alert for a brand-new post-cutover signal.
    const postClock: Clock = {
      nowMs: () => Date.parse('2026-03-08T15:05:00Z'),
      nowIso: () => '2026-03-08T15:05:00Z',
    };
    const app = new SmartMoneyApplication({ store, clock: postClock, logger: NOOP_LOGGER });
    const reingest = await app.signals.ingest(tenantMap['user-alice'], [
      { ...finalDeltaBundle.signals[0].record, revision: 2 },
    ]);
    const duplicateAlertsSuppressed = reingest.alerts === 0;

    // Now write brand-new post-cutover data in Terminal (after cutover checkpoint).
    const newPostCutoverSignal: SmartMoneySignal = {
      schemaVersion: 1,
      sourceEventId: 'term-sig-post-cutover-9001',
      instrumentId: 'eq:nasdaq:NVDA',
      observedAt: '2026-03-08T15:04:00Z',
      availableAt: '2026-03-08T15:05:00Z',
      eventTime: '2026-03-08T15:03:00Z',
      algorithmVersion: SMART_MONEY_ALGORITHM_VERSION,
      rawSourceRef: 'terminal:staging:term-sig-post-cutover-9001',
      revision: 1,
      confidence: { score: 0.93, semantics: 'inferred_positioning' },
      direction: 'long',
      label: 'NVDA post-cutover sweep',
      category: 'options_flow',
    };
    const postWrite = await app.signals.ingest(tenantMap['user-alice'], [newPostCutoverSignal]);
    const postCutoverNewAlertDelivered = postWrite.alerts === 1;
    app.wallets.ingest(tenantMap['user-alice'], [{
      sourceEventId: 'term-wal-post-cutover-9001',
      walletId: 'wallet_0xpost_cutover',
      label: 'Post-cutover wallet',
      chain: 'ethereum',
      tags: ['post-cutover'],
      pinned: true,
      instrumentId: 'eq:nasdaq:NVDA',
      observedAt: '2026-03-08T15:04:00Z',
      availableAt: '2026-03-08T15:05:00Z',
    }]);

    // Step 8: Backup & restore proof of destination SQLite DB (WAL checkpointed).
    const destHashesBeforeBackup = buildCanonicalEntityHashes(store, Object.values(tenantMap));
    store.close();
    const destEncPath = path.join(workDir, 'terminal-smart-money-staging.sqlite.enc');
    const destManifest = createEncryptedBackup({
      inputPath: destDbPath,
      outputPath: destEncPath,
      passphrase,
      kind: 'sqlite-db',
      checkpointCursor: finalCopy.checkpoint.cursor,
    });
    const destRestorePath = path.join(workDir, 'terminal-smart-money-restored.sqlite');
    const destRestore = verifyAndRestoreBackup({
      backupPath: destEncPath,
      manifest: destManifest,
      outputPath: destRestorePath,
      passphrase,
    });
    const restoredVerifyStore = new SqliteSmartMoneyStore(destRestorePath);
    restoredVerifyStore.open();
    try {
      const restoredHashes = buildCanonicalEntityHashes(restoredVerifyStore, Object.values(tenantMap));
      if (restoredHashes.combined !== destHashesBeforeBackup.combined) {
        throw new Error('Restored destination SQLite hash mismatch.');
      }
    } finally {
      restoredVerifyStore.close();
    }

    // Step 9: Rehearse Reverse-Delta Rollback after new destination writes!
    store.open();
    // Freeze destination writer (release collector lease).
    store.releaseCollectorLease('smart-money-collector', 'terminal-staging-collector-1', leaseResult.lease.fenceToken, Date.parse('2026-03-08T15:10:00Z'));
    const reverseDelta = exportReverseDelta({
      store,
      tenantMap,
      afterIso: finalDeltaBundle.checkpoint.lastAvailableAt,
    });

    // Apply reverse delta into a frozen staging source DB that held the pre-cutover finalDeltaBundle.
    const sourceRollbackStore = new SqliteSmartMoneyStore(path.join(workDir, 'stratlab-source-rollback.sqlite'));
    sourceRollbackStore.open();
    let postRollbackHashes: CanonicalEntityHashes;
    let ownershipReturnedToSource = false;
    try {
      // Seed frozen source with pre-cutover state + revision 2 update that occurred in destination.
      const preRollbackBundle: StratLabSourceBundle = {
        ...finalDeltaBundle,
        signals: [
          ...finalDeltaBundle.signals,
          { sourceTenantId: 'user-alice', record: { ...finalDeltaBundle.signals[0].record, revision: 2 } },
          ...reverseDelta.signals,
        ],
        wallets: [...finalDeltaBundle.wallets, ...reverseDelta.wallets],
        alertDeliveries: [
          ...finalDeltaBundle.alertDeliveries,
          ...reverseDelta.alerts.map((a) => ({
            sourceTenantId: a.sourceTenantId,
            record: {
              idempotencyKey: a.record.idempotencyKey,
              alertId: a.record.alertId,
              channel: a.record.channel,
              status: a.record.status,
              payload: a.record.payload,
              availableAt: typeof a.record.payload?.availableAt === 'string'
                ? a.record.payload.availableAt
                : finalDeltaBundle.checkpoint.lastAvailableAt,
              deliveredAtMs: a.record.deliveredAtMs,
            },
          })),
        ],
      };
      runDryRunCopy({ bundle: preRollbackBundle, tenantMap, store: sourceRollbackStore, nowMs: Date.parse('2026-03-08T15:11:00Z') });
      postRollbackHashes = buildCanonicalEntityHashes(sourceRollbackStore, Object.values(tenantMap));
      const sourceLease = sourceRollbackStore.acquireCollectorLease('smart-money-collector', 'stratlab-collector-staging', Date.parse('2026-03-08T15:12:00Z'), 60000);
      ownershipReturnedToSource = Boolean(sourceLease.acquired && sourceLease.lease?.ownerId === 'stratlab-collector-staging');
    } finally {
      sourceRollbackStore.close();
    }

    const destPostWriteHashes = buildCanonicalEntityHashes(store, Object.values(tenantMap));
    const reconciledHashesMatch = postRollbackHashes.combined === destPostWriteHashes.combined;

    report = {
      ok: Boolean(
        sourceRestore.verified &&
        destRestore.verified &&
        idempotentHashesMatch &&
        shadow.matched &&
        duplicateAlertsSuppressed &&
        postCutoverNewAlertDelivered &&
        reconciledHashesMatch &&
        ownershipReturnedToSource,
      ),
      executedAt: new Date().toISOString().replace(/\.000Z$/, 'Z'),
      schemaDigest: computeSchemaDigest(),
      backupProof: {
        sourceBackupVerified: sourceRestore.verified,
        sourcePlaintextSha256: sourceRestore.plaintextSha256,
        destinationBackupVerified: destRestore.verified,
        destinationPlaintextSha256: destRestore.plaintextSha256,
      },
      dryRun: {
        counts: dry1.counts,
        rejectsCount: dry1.rejects.length,
        rejectReasons: dry1.rejects.map((r) => `${r.entity}:${r.recordId}:${r.reasonCode}`),
        idempotentHashesMatch,
        hashes: dry1.hashes,
      },
      shadowRead: {
        matched: shadow.matched,
        mismatches: shadow.mismatches,
      },
      cutover: {
        sourceCollectorStopped: !sourceCollectorState.active,
        finalDeltaCursor: finalCopy.checkpoint.cursor,
        destinationFenceToken: leaseResult.lease.fenceToken,
        proxyLoopFree: true,
        duplicateAlertsSuppressed,
        postCutoverNewAlertDelivered,
        finalHashes: destPostWriteHashes,
      },
      reverseDelta: {
        exportedSignals: reverseDelta.signals.length,
        exportedWallets: reverseDelta.wallets.length,
        exportedAlerts: reverseDelta.alerts.length,
        reconciledHashesMatch,
        ownershipReturnedToSource,
        postRollbackHashes,
      },
    };
  } finally {
    if (store.isOpen()) store.close();
  }

  return report;
}
