// Durable transactional SQLite adapter (WAL) for Smart Money operational state.
// Uses Node's built-in node:sqlite so no new dependency is introduced. Unique constraints
// enforce event dedupe, tenant-scoped wallet identity, and alert idempotency.
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  SmartMoneySignalSchema,
  SmartMoneyWalletSchema,
  type SmartMoneySignal,
  type SmartMoneyWallet,
} from '../../../types/smart-money.ts';
import { venueOfInstrumentId } from '../domain/signals.ts';
import type {
  AlertDeliveryInput,
  AlertDeliveryRecord,
  CollectionCheckpoint,
  CollectionJob,
  CollectionJobInput,
  CollectionJobStatus,
  CollectorLease,
  FeedState,
  LeaseAcquireResult,
  Page,
  PruneResult,
  SignalFilters,
  SmartMoneyStore,
  SnapshotSignalQuery,
  SnapshotWalletQuery,
  StoreHealth,
  UpsertResult,
  WalletFilters,
} from '../application/ports.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS smart_money_signals (
  tenant_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  direction TEXT,
  confidence_score REAL,
  revision INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  event_time TEXT,
  observed_at_ms INTEGER NOT NULL,
  available_at_ms INTEGER NOT NULL,
  event_time_ms INTEGER,
  raw_source_ref TEXT NOT NULL,
  algorithm_version TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, source_event_id, venue)
);
CREATE INDEX IF NOT EXISTS idx_sm_signals_available ON smart_money_signals (tenant_id, available_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sm_signals_instrument ON smart_money_signals (tenant_id, instrument_id, available_at_ms DESC);

-- Append-only revision history. Point-in-time exports select the newest revision whose
-- available_at_ms <= decision time, so later revisions never rewrite historical availability.
CREATE TABLE IF NOT EXISTS smart_money_signal_history (
  tenant_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  revision INTEGER NOT NULL,
  available_at_ms INTEGER NOT NULL,
  event_time_ms INTEGER,
  payload_json TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, source_event_id, venue, revision)
);
CREATE INDEX IF NOT EXISTS idx_sm_signal_history_pit ON smart_money_signal_history (tenant_id, available_at_ms);

CREATE TABLE IF NOT EXISTS smart_money_wallets (
  tenant_id TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  venue TEXT NOT NULL,
  instrument_id TEXT,
  payload_json TEXT NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, chain, venue, wallet_id)
);
CREATE INDEX IF NOT EXISTS idx_sm_wallets_instrument ON smart_money_wallets (tenant_id, instrument_id, last_seen_ms DESC);

CREATE TABLE IF NOT EXISTS smart_money_alert_deliveries (
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  delivered_at_ms INTEGER,
  PRIMARY KEY (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS smart_money_watchlists (
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  instrument_ids_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS smart_money_collector_leases (
  lease_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  fence_token INTEGER NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  released_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS smart_money_feed_state (
  source_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  last_observed_at TEXT,
  last_available_at TEXT,
  last_event_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS smart_money_checkpoints (
  source_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  cursor TEXT,
  last_available_at TEXT,
  last_event_ms INTEGER,
  last_observed_at TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS smart_money_collection_jobs (
  job_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 8,
  next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  range_start TEXT,
  range_end TEXT,
  cursor TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sm_jobs_status ON smart_money_collection_jobs (source_id, status);

CREATE TABLE IF NOT EXISTS smart_money_tracked_wallets (
  wallet_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  label TEXT NOT NULL,
  category TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
`;

type Row = Record<string, unknown>;

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function parseJson<T>(raw: unknown, schema: { parse(value: unknown): T }): T {
  return schema.parse(JSON.parse(String(raw ?? '{}')));
}

function isBusyError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|database is locked/i.test(text);
}

/**
 * Returns true only when `ownerId` matches `${hostname}:${pid}:...` on the current host and
 * the OS confirms that PID no longer exists (`ESRCH`), indicating an abrupt crash/SIGKILL.
 */
function isDeadLocalOwner(ownerId: string): boolean {
  const prefix = `${os.hostname()}:`;
  if (!ownerId.startsWith(prefix)) return false;
  const rest = ownerId.slice(prefix.length);
  const sep = rest.indexOf(':');
  const pidStr = sep === -1 ? rest : rest.slice(0, sep);
  if (!/^\d+$/.test(pidStr)) return false;
  const pid = Number(pidStr);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
  }
}

export class SqliteSmartMoneyStore implements SmartMoneyStore {
  readonly path: string;
  private readonly busyTimeoutMs: number;
  private readonly transactionRetries: number;
  private db: DatabaseSync | null = null;
  private statements = new Map<string, StatementSync>();

  constructor(path: string, { busyTimeoutMs = 5000, transactionRetries = 2 }: { busyTimeoutMs?: number; transactionRetries?: number } = {}) {
    this.path = path;
    this.busyTimeoutMs = busyTimeoutMs;
    this.transactionRetries = transactionRetries;
  }

  open(): void {
    if (this.db) return;
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(this.busyTimeoutMs))}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(SCHEMA);
    this.db = db;
  }

  close(): void {
    this.statements.clear();
    this.db?.close();
    this.db = null;
  }

  isOpen(): boolean {
    return this.db !== null;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error('Smart Money store is not open.');
    return this.db;
  }

  private stmt(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const prepared = this.requireDb().prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    for (let attempt = 0; ; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (isBusyError(error) && attempt < this.transactionRetries) {
          sleepSync(10 * (attempt + 1));
          continue;
        }
        throw error;
      }
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* transaction may already be gone */ }
        if (isBusyError(error) && attempt < this.transactionRetries) {
          sleepSync(10 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
  }

  health(): StoreHealth {
    const db = this.requireDb();
    const journal = db.prepare('PRAGMA journal_mode').get() as Row | undefined;
    const count = (table: string): number => {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Row | undefined;
      return Number(row?.n ?? 0);
    };
    const countWhere = (table: string, clause: string): number => {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${clause}`).get() as Row | undefined;
      return Number(row?.n ?? 0);
    };
    return {
      path: this.path,
      open: this.isOpen(),
      journalMode: String(journal?.journal_mode ?? 'unknown').toLowerCase(),
      busyTimeoutMs: this.busyTimeoutMs,
      signalCount: count('smart_money_signals'),
      walletCount: count('smart_money_wallets'),
      alertCount: count('smart_money_alert_deliveries'),
      checkpointCount: count('smart_money_checkpoints'),
      failedJobCount: countWhere('smart_money_collection_jobs', "status = 'failed'"),
    };
  }

  private recordSignalHistory(tenantId: string, venue: string, signal: SmartMoneySignal, availableMs: number, eventTimeMs: number | null, payload: string, nowMs: number): void {
    this.stmt(`
      INSERT OR IGNORE INTO smart_money_signal_history (
        tenant_id, source_event_id, venue, revision, available_at_ms, event_time_ms, payload_json, received_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(tenantId, signal.sourceEventId, venue, signal.revision, availableMs, eventTimeMs, payload, nowMs);
  }

  upsertSignal(tenantId: string, signal: SmartMoneySignal, nowMs: number): UpsertResult {
    const venue = venueOfInstrumentId(signal.instrumentId);
    const existing = this.stmt(
      'SELECT revision FROM smart_money_signals WHERE tenant_id = ? AND source_event_id = ? AND venue = ?',
    ).get(tenantId, signal.sourceEventId, venue) as Row | undefined;
    if (existing && Number(existing.revision) >= signal.revision) {
      return { inserted: false, changed: false };
    }
    const observedMs = Date.parse(signal.observedAt);
    const availableMs = Date.parse(signal.availableAt);
    const eventTimeMs = signal.eventTime ? Date.parse(signal.eventTime) : null;
    const payload = JSON.stringify(signal);
    if (!existing) {
      this.stmt(`
        INSERT INTO smart_money_signals (
          tenant_id, source_event_id, venue, instrument_id, direction, confidence_score, revision,
          observed_at, available_at, event_time, observed_at_ms, available_at_ms, event_time_ms,
          raw_source_ref, algorithm_version, payload_json, received_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId, signal.sourceEventId, venue, signal.instrumentId, signal.direction ?? null,
        signal.confidence.score, signal.revision, signal.observedAt, signal.availableAt,
        signal.eventTime ?? null, observedMs, availableMs, eventTimeMs, signal.rawSourceRef,
        signal.algorithmVersion, payload, nowMs,
      );
      this.recordSignalHistory(tenantId, venue, signal, availableMs, eventTimeMs, payload, nowMs);
      return { inserted: true, changed: true };
    }
    this.stmt(`
      UPDATE smart_money_signals SET
        instrument_id = ?, direction = ?, confidence_score = ?, revision = ?, observed_at = ?,
        available_at = ?, event_time = ?, observed_at_ms = ?, available_at_ms = ?, event_time_ms = ?,
        raw_source_ref = ?, algorithm_version = ?, payload_json = ?, received_at_ms = ?
      WHERE tenant_id = ? AND source_event_id = ? AND venue = ?
    `).run(
      signal.instrumentId, signal.direction ?? null, signal.confidence.score, signal.revision,
      signal.observedAt, signal.availableAt, signal.eventTime ?? null, observedMs, availableMs,
      eventTimeMs, signal.rawSourceRef, signal.algorithmVersion, payload, nowMs,
      tenantId, signal.sourceEventId, venue,
    );
    this.recordSignalHistory(tenantId, venue, signal, availableMs, eventTimeMs, payload, nowMs);
    return { inserted: false, changed: true };
  }

  private signalFromRow(row: Row): SmartMoneySignal {
    return parseJson(row.payload_json, SmartMoneySignalSchema);
  }

  listSignals(tenantId: string, filters: SignalFilters): Page<SmartMoneySignal> {
    if (filters.asOfMs !== undefined) {
      const historyRows = this.stmt(
        'SELECT * FROM smart_money_signal_history WHERE tenant_id = ? AND available_at_ms <= ? ORDER BY source_event_id ASC, venue ASC, revision ASC',
      ).all(tenantId, filters.asOfMs) as Row[];
      const latest = new Map<string, Row>();
      for (const row of historyRows) {
        const key = `${String(row.source_event_id)}|${String(row.venue)}`;
        const current = latest.get(key);
        if (!current || Number(row.revision) > Number(current.revision)) latest.set(key, row);
      }
      const filtered: Array<{ signal: SmartMoneySignal; availableAtMs: number }> = [];
      for (const row of latest.values()) {
        const signal = this.signalFromRow(row);
        if (filters.instrumentId && signal.instrumentId !== filters.instrumentId) continue;
        if (filters.direction && signal.direction !== filters.direction) continue;
        if (filters.minScore !== undefined && signal.confidence.score < filters.minScore) continue;
        if (filters.actionableOnly && ((signal.direction !== 'long' && signal.direction !== 'short') || signal.confidence.score < 0.6)) continue;
        filtered.push({ signal, availableAtMs: Number(row.available_at_ms) });
      }
      filtered.sort((a, b) => {
        const byAvailable = b.availableAtMs - a.availableAtMs;
        if (byAvailable !== 0) return byAvailable;
        return a.signal.sourceEventId.localeCompare(b.signal.sourceEventId);
      });
      const slice = filtered.slice(filters.offset, filters.offset + filters.limit).map((item) => item.signal);
      return { rows: slice, total: filtered.length };
    }
    const where = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filters.instrumentId) { where.push('instrument_id = ?'); params.push(filters.instrumentId); }
    if (filters.direction) { where.push('direction = ?'); params.push(filters.direction); }
    if (filters.minScore !== undefined) { where.push('confidence_score >= ?'); params.push(filters.minScore); }
    if (filters.actionableOnly) { where.push("direction IN ('long', 'short')"); where.push('confidence_score >= 0.6'); }
    const clause = where.join(' AND ');
    const totalRow = this.stmt(`SELECT COUNT(*) AS n FROM smart_money_signals WHERE ${clause}`).get(...params) as Row | undefined;
    const rows = this.stmt(
      `SELECT * FROM smart_money_signals WHERE ${clause} ORDER BY available_at_ms DESC LIMIT ? OFFSET ?`,
    ).all(...params, filters.limit, filters.offset) as Row[];
    return { rows: rows.map((row) => this.signalFromRow(row)), total: Number(totalRow?.n ?? 0) };
  }

  listSignalsSince(tenantId: string, afterMs: number, limit: number): SmartMoneySignal[] {
    const rows = this.stmt(
      'SELECT * FROM smart_money_signals WHERE tenant_id = ? AND available_at_ms > ? ORDER BY available_at_ms ASC LIMIT ?',
    ).all(tenantId, afterMs, limit) as Row[];
    return rows.map((row) => this.signalFromRow(row));
  }

  listSignalsForSnapshot(tenantId: string, query: SnapshotSignalQuery): SmartMoneySignal[] {
    const where = ['tenant_id = ?', 'available_at_ms <= ?'];
    const params: Array<string | number> = [tenantId, query.decisionTimeMs];
    if (query.fromMs !== null) { where.push('available_at_ms >= ?'); params.push(query.fromMs); }
    if (query.toMs !== null) { where.push('available_at_ms <= ?'); params.push(query.toMs); }
    const rows = this.stmt(
      `SELECT * FROM smart_money_signal_history WHERE ${where.join(' AND ')} ORDER BY source_event_id ASC, venue ASC, revision ASC`,
    ).all(...params) as Row[];
    // Point-in-time: keep the newest revision per event that was available by the decision time.
    const latest = new Map<string, Row>();
    for (const row of rows) {
      const key = `${String(row.source_event_id)}|${String(row.venue)}`;
      const current = latest.get(key);
      if (!current || Number(row.revision) > Number(current.revision)) latest.set(key, row);
    }
    const selected = [...latest.values()].sort((a, b) => {
      const byAvailable = Number(a.available_at_ms) - Number(b.available_at_ms);
      if (byAvailable !== 0) return byAvailable;
      const byVenue = String(a.venue).localeCompare(String(b.venue));
      if (byVenue !== 0) return byVenue;
      return String(a.source_event_id).localeCompare(String(b.source_event_id));
    });
    return selected.slice(0, Math.max(0, query.limit)).map((row) => parseJson(row.payload_json, SmartMoneySignalSchema));
  }

  upsertWallet(tenantId: string, wallet: SmartMoneyWallet, nowMs: number): UpsertResult {
    const chain = wallet.chain || 'unknown';
    const rawVenue = (wallet as unknown as { venue?: unknown }).venue;
    const venue = typeof rawVenue === 'string' && rawVenue.trim() ? rawVenue.trim().toLowerCase() : chain;
    const existing = this.stmt(
      'SELECT last_seen_ms FROM smart_money_wallets WHERE tenant_id = ? AND chain = ? AND venue = ? AND wallet_id = ?',
    ).get(tenantId, chain, venue, wallet.walletId) as Row | undefined;
    const payload = JSON.stringify(wallet);
    if (!existing) {
      this.stmt(`
        INSERT INTO smart_money_wallets (tenant_id, wallet_id, chain, venue, instrument_id, payload_json, first_seen_ms, last_seen_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(tenantId, wallet.walletId, chain, venue, wallet.instrumentId ?? null, payload, nowMs, nowMs);
      return { inserted: true, changed: true };
    }
    this.stmt(`
      UPDATE smart_money_wallets SET instrument_id = ?, payload_json = ?, last_seen_ms = ?
      WHERE tenant_id = ? AND chain = ? AND venue = ? AND wallet_id = ?
    `).run(wallet.instrumentId ?? null, payload, nowMs, tenantId, chain, venue, wallet.walletId);
    return { inserted: false, changed: true };
  }

  listWallets(tenantId: string, filters: WalletFilters): Page<SmartMoneyWallet> {
    const where = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filters.instrumentId) { where.push('instrument_id = ?'); params.push(filters.instrumentId); }
    if (filters.chain) { where.push('chain = ?'); params.push(filters.chain); }
    const clause = where.join(' AND ');
    if (filters.asOfMs !== undefined) {
      const rows = this.stmt(
        `SELECT * FROM smart_money_wallets WHERE ${clause} ORDER BY last_seen_ms DESC`,
      ).all(...params) as Row[];
      const eligible = rows
        .map((row) => parseJson(row.payload_json, SmartMoneyWalletSchema))
        .filter((wallet) => {
          const availableMs = Date.parse(wallet.availableAt);
          return Number.isFinite(availableMs) && availableMs <= filters.asOfMs!;
        });
      return {
        rows: eligible.slice(filters.offset, filters.offset + filters.limit),
        total: eligible.length,
      };
    }
    const totalRow = this.stmt(`SELECT COUNT(*) AS n FROM smart_money_wallets WHERE ${clause}`).get(...params) as Row | undefined;
    const rows = this.stmt(
      `SELECT * FROM smart_money_wallets WHERE ${clause} ORDER BY last_seen_ms DESC LIMIT ? OFFSET ?`,
    ).all(...params, filters.limit, filters.offset) as Row[];
    return {
      rows: rows.map((row) => parseJson(row.payload_json, SmartMoneyWalletSchema)),
      total: Number(totalRow?.n ?? 0),
    };
  }

  listWalletsForSnapshot(tenantId: string, query: SnapshotWalletQuery): SmartMoneyWallet[] {
    const rows = this.stmt(
      'SELECT * FROM smart_money_wallets WHERE tenant_id = ? AND last_seen_ms <= ? ORDER BY chain ASC, venue ASC, wallet_id ASC LIMIT ?',
    ).all(tenantId, query.decisionTimeMs, Math.max(0, query.limit)) as Row[];
    const wallets = rows.map((row) => parseJson(row.payload_json, SmartMoneyWalletSchema));
    return wallets
      .filter((wallet) => {
        const availableMs = Date.parse(wallet.availableAt);
        return Number.isFinite(availableMs) && availableMs <= query.decisionTimeMs;
      })
      .sort((a, b) => String(a.chain || '').localeCompare(String(b.chain || '')) || a.walletId.localeCompare(b.walletId));
  }

  recordAlertDelivery(input: AlertDeliveryInput, nowMs: number): { inserted: boolean; record: AlertDeliveryRecord } {
    const result = this.stmt(`
      INSERT OR IGNORE INTO smart_money_alert_deliveries (
        tenant_id, idempotency_key, alert_id, channel, status, payload_json, available_at, attempts, created_at_ms, delivered_at_ms
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, 0, ?, NULL)
    `).run(input.tenantId, input.idempotencyKey, input.alertId, input.channel, JSON.stringify(input.payload), input.availableAt, nowMs);
    const inserted = Number(result.changes) > 0;
    const row = this.stmt(
      'SELECT * FROM smart_money_alert_deliveries WHERE tenant_id = ? AND idempotency_key = ?',
    ).get(input.tenantId, input.idempotencyKey) as Row;
    return { inserted, record: this.alertFromRow(row) };
  }

  private alertFromRow(row: Row): AlertDeliveryRecord {
    return {
      tenantId: String(row.tenant_id),
      idempotencyKey: String(row.idempotency_key),
      alertId: String(row.alert_id),
      channel: String(row.channel),
      status: String(row.status) as AlertDeliveryRecord['status'],
      payload: JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>,
      attempts: Number(row.attempts ?? 0),
      createdAtMs: Number(row.created_at_ms ?? 0),
      deliveredAtMs: row.delivered_at_ms == null ? null : Number(row.delivered_at_ms),
    };
  }

  markAlertDelivered(tenantId: string, idempotencyKey: string, nowMs: number): void {
    this.stmt(`
      UPDATE smart_money_alert_deliveries
      SET status = 'delivered', delivered_at_ms = ?, attempts = attempts + 1
      WHERE tenant_id = ? AND idempotency_key = ?
    `).run(nowMs, tenantId, idempotencyKey);
  }

  listAlertDeliveries(tenantId: string): AlertDeliveryRecord[] {
    const rows = this.stmt(
      'SELECT * FROM smart_money_alert_deliveries WHERE tenant_id = ? ORDER BY idempotency_key ASC',
    ).all(tenantId) as Row[];
    return rows.map((row) => this.alertFromRow(row));
  }

  countAlerts(tenantId: string): number {
    const row = this.stmt(
      'SELECT COUNT(*) AS n FROM smart_money_alert_deliveries WHERE tenant_id = ?',
    ).get(tenantId) as Row | undefined;
    return Number(row?.n ?? 0);
  }

  upsertWatchlist(tenantId: string, name: string, instrumentIds: string[], nowMs: number): void {
    this.stmt(`
      INSERT INTO smart_money_watchlists (tenant_id, name, instrument_ids_json, updated_at, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, name) DO UPDATE SET
        instrument_ids_json = excluded.instrument_ids_json,
        updated_at = excluded.updated_at,
        updated_at_ms = excluded.updated_at_ms
    `).run(tenantId, name, JSON.stringify(instrumentIds), new Date(nowMs).toISOString(), nowMs);
  }

  listWatchlists(tenantId: string): Array<{ name: string; instrumentIds: string[]; updatedAt: string }> {
    const rows = this.stmt(
      'SELECT name, instrument_ids_json, updated_at FROM smart_money_watchlists WHERE tenant_id = ? ORDER BY name ASC',
    ).all(tenantId) as Row[];
    return rows.map((row) => ({
      name: String(row.name),
      instrumentIds: JSON.parse(String(row.instrument_ids_json ?? '[]')) as string[],
      updatedAt: String(row.updated_at),
    }));
  }

  acquireCollectorLease(leaseName: string, ownerId: string, nowMs: number, ttlMs: number): LeaseAcquireResult {
    return this.transaction(() => {
      const row = this.stmt('SELECT * FROM smart_money_collector_leases WHERE lease_name = ?').get(leaseName) as Row | undefined;
      const expiresAtMs = nowMs + ttlMs;
      if (!row) {
        this.stmt(`
          INSERT INTO smart_money_collector_leases
            (lease_name, owner_id, fence_token, acquired_at_ms, heartbeat_at_ms, expires_at_ms, released_at_ms)
          VALUES (?, ?, 1, ?, ?, ?, NULL)
        `).run(leaseName, ownerId, nowMs, nowMs, expiresAtMs);
        return { acquired: true, lease: this.getCollectorLease(leaseName) };
      }

      const active = row.released_at_ms == null && Number(row.expires_at_ms) > nowMs;
      const sameOwner = String(row.owner_id) === ownerId;
      if (active && !sameOwner && !isDeadLocalOwner(String(row.owner_id))) {
        return {
          acquired: false,
          lease: this.leaseFromRow(row),
          reason: 'Another Smart Money collector owns the active lease.',
        };
      }
      const fenceToken = sameOwner ? Number(row.fence_token) : Number(row.fence_token) + 1;
      this.stmt(`
        UPDATE smart_money_collector_leases SET
          owner_id = ?, fence_token = ?, acquired_at_ms = ?, heartbeat_at_ms = ?,
          expires_at_ms = ?, released_at_ms = NULL
        WHERE lease_name = ?
      `).run(ownerId, fenceToken, sameOwner ? Number(row.acquired_at_ms) : nowMs, nowMs, expiresAtMs, leaseName);
      return { acquired: true, lease: this.getCollectorLease(leaseName) };
    });
  }

  heartbeatCollectorLease(leaseName: string, ownerId: string, fenceToken: number, nowMs: number, ttlMs: number): boolean {
    const result = this.stmt(`
      UPDATE smart_money_collector_leases SET heartbeat_at_ms = ?, expires_at_ms = ?
      WHERE lease_name = ? AND owner_id = ? AND fence_token = ? AND released_at_ms IS NULL AND expires_at_ms > ?
    `).run(nowMs, nowMs + ttlMs, leaseName, ownerId, fenceToken, nowMs);
    return Number(result.changes) > 0;
  }

  releaseCollectorLease(leaseName: string, ownerId: string, fenceToken: number, nowMs: number): void {
    this.stmt(`
      UPDATE smart_money_collector_leases SET released_at_ms = ?, expires_at_ms = ?
      WHERE lease_name = ? AND owner_id = ? AND fence_token = ?
    `).run(nowMs, nowMs, leaseName, ownerId, fenceToken);
  }

  private leaseFromRow(row: Row): CollectorLease {
    return {
      leaseName: String(row.lease_name),
      ownerId: String(row.owner_id),
      fenceToken: Number(row.fence_token),
      acquiredAtMs: Number(row.acquired_at_ms),
      heartbeatAtMs: Number(row.heartbeat_at_ms),
      expiresAtMs: Number(row.expires_at_ms),
      releasedAtMs: row.released_at_ms == null ? null : Number(row.released_at_ms),
    };
  }

  getCollectorLease(leaseName: string): CollectorLease | null {
    const row = this.stmt('SELECT * FROM smart_money_collector_leases WHERE lease_name = ?').get(leaseName) as Row | undefined;
    return row ? this.leaseFromRow(row) : null;
  }

  recordFeedState(tenantId: string, sourceId: string, observedAt: string, availableAt: string, nowMs: number): void {
    this.stmt(`
      INSERT INTO smart_money_feed_state (source_id, tenant_id, last_observed_at, last_available_at, last_event_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        last_observed_at = excluded.last_observed_at,
        last_available_at = excluded.last_available_at,
        last_event_ms = excluded.last_event_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run(sourceId, tenantId, observedAt, availableAt, Date.parse(availableAt), nowMs);
  }

  getFeedState(sourceId: string): FeedState | null {
    const row = this.stmt('SELECT * FROM smart_money_feed_state WHERE source_id = ?').get(sourceId) as Row | undefined;
    if (!row) return null;
    return {
      sourceId: String(row.source_id),
      tenantId: String(row.tenant_id),
      lastObservedAt: row.last_observed_at == null ? null : String(row.last_observed_at),
      lastAvailableAt: row.last_available_at == null ? null : String(row.last_available_at),
      lastEventMs: row.last_event_ms == null ? null : Number(row.last_event_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  getCheckpoint(sourceId: string): CollectionCheckpoint | null {
    const row = this.stmt('SELECT * FROM smart_money_checkpoints WHERE source_id = ?').get(sourceId) as Row | undefined;
    return row ? this.checkpointFromRow(row) : null;
  }

  saveCheckpoint(checkpoint: CollectionCheckpoint): void {
    this.stmt(`
      INSERT INTO smart_money_checkpoints (
        source_id, tenant_id, cursor, last_available_at, last_event_ms, last_observed_at, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        cursor = excluded.cursor,
        last_available_at = excluded.last_available_at,
        last_event_ms = excluded.last_event_ms,
        last_observed_at = excluded.last_observed_at,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      checkpoint.sourceId, checkpoint.tenantId, checkpoint.cursor, checkpoint.lastAvailableAt,
      checkpoint.lastEventMs, checkpoint.lastObservedAt, checkpoint.updatedAtMs,
    );
  }

  listCheckpoints(tenantId?: string): CollectionCheckpoint[] {
    const rows = tenantId
      ? this.stmt('SELECT * FROM smart_money_checkpoints WHERE tenant_id = ? ORDER BY source_id ASC').all(tenantId) as Row[]
      : this.stmt('SELECT * FROM smart_money_checkpoints ORDER BY source_id ASC').all() as Row[];
    return rows.map((row) => this.checkpointFromRow(row));
  }

  private checkpointFromRow(row: Row): CollectionCheckpoint {
    return {
      sourceId: String(row.source_id),
      tenantId: String(row.tenant_id),
      cursor: row.cursor == null ? null : String(row.cursor),
      lastAvailableAt: row.last_available_at == null ? null : String(row.last_available_at),
      lastEventMs: row.last_event_ms == null ? null : Number(row.last_event_ms),
      lastObservedAt: row.last_observed_at == null ? null : String(row.last_observed_at),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  upsertCollectionJob(input: CollectionJobInput, nowMs: number): CollectionJob {
    this.stmt(`
      INSERT INTO smart_money_collection_jobs (
        job_id, tenant_id, source_id, kind, status, attempts, max_attempts, next_attempt_at_ms,
        last_error, range_start, range_end, cursor, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'pending', 0, ?, 0, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        source_id = excluded.source_id,
        kind = excluded.kind,
        max_attempts = excluded.max_attempts,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      input.jobId, input.tenantId, input.sourceId, input.kind, Math.max(1, input.maxAttempts ?? 8),
      input.rangeStart ?? null, input.rangeEnd ?? null, input.cursor ?? null, nowMs, nowMs,
    );
    return this.getCollectionJob(input.jobId)!;
  }

  getCollectionJob(jobId: string): CollectionJob | null {
    const row = this.stmt('SELECT * FROM smart_money_collection_jobs WHERE job_id = ?').get(jobId) as Row | undefined;
    return row ? this.jobFromRow(row) : null;
  }

  markCollectionJobRunning(jobId: string, nowMs: number): void {
    this.stmt(`
      UPDATE smart_money_collection_jobs SET status = 'running', updated_at_ms = ? WHERE job_id = ?
    `).run(nowMs, jobId);
  }

  markCollectionJobFailed(jobId: string, error: string, nextAttemptAtMs: number, nowMs: number): CollectionJob | null {
    this.stmt(`
      UPDATE smart_money_collection_jobs SET
        status = 'failed', attempts = attempts + 1, last_error = ?, next_attempt_at_ms = ?, updated_at_ms = ?
      WHERE job_id = ?
    `).run(error.slice(0, 500), nextAttemptAtMs, nowMs, jobId);
    return this.getCollectionJob(jobId);
  }

  markCollectionJobCompleted(jobId: string, cursor: string | null, nowMs: number): CollectionJob | null {
    this.stmt(`
      UPDATE smart_money_collection_jobs SET
        status = 'completed', attempts = 0, cursor = ?, last_error = NULL, next_attempt_at_ms = 0, updated_at_ms = ?
      WHERE job_id = ?
    `).run(cursor, nowMs, jobId);
    return this.getCollectionJob(jobId);
  }

  updateCollectionJobCursor(jobId: string, cursor: string | null, nowMs: number): CollectionJob | null {
    this.stmt(`
      UPDATE smart_money_collection_jobs SET
        status = 'pending', cursor = ?, last_error = NULL, next_attempt_at_ms = 0, updated_at_ms = ?
      WHERE job_id = ?
    `).run(cursor, nowMs, jobId);
    return this.getCollectionJob(jobId);
  }

  restartCollectionJob(jobId: string, nowMs: number): CollectionJob | null {
    this.stmt(`
      UPDATE smart_money_collection_jobs SET
        status = 'pending', attempts = 0, last_error = NULL, next_attempt_at_ms = 0, updated_at_ms = ?
      WHERE job_id = ?
    `).run(nowMs, jobId);
    return this.getCollectionJob(jobId);
  }

  listCollectionJobs(tenantId?: string, status?: CollectionJobStatus): CollectionJob[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (tenantId) { where.push('tenant_id = ?'); params.push(tenantId); }
    if (status) { where.push('status = ?'); params.push(status); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const rows = this.stmt(
      `SELECT * FROM smart_money_collection_jobs${clause} ORDER BY updated_at_ms DESC`,
    ).all(...params) as Row[];
    return rows.map((row) => this.jobFromRow(row));
  }

  recoverRunningCollectionJobs(sourceId: string, nowMs: number): number {
    const result = this.stmt(`
      UPDATE smart_money_collection_jobs SET status = 'pending', updated_at_ms = ?
      WHERE source_id = ? AND status = 'running'
    `).run(nowMs, sourceId);
    return Number(result.changes);
  }

  private jobFromRow(row: Row): CollectionJob {
    return {
      jobId: String(row.job_id),
      tenantId: String(row.tenant_id),
      sourceId: String(row.source_id),
      kind: String(row.kind) as CollectionJob['kind'],
      status: String(row.status) as CollectionJobStatus,
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? 8),
      nextAttemptAtMs: Number(row.next_attempt_at_ms ?? 0),
      lastError: row.last_error == null ? null : String(row.last_error),
      rangeStart: row.range_start == null ? null : String(row.range_start),
      rangeEnd: row.range_end == null ? null : String(row.range_end),
      cursor: row.cursor == null ? null : String(row.cursor),
      createdAtMs: Number(row.created_at_ms ?? 0),
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    };
  }

  pruneBefore(cutoffMs: number): PruneResult {
    return this.transaction(() => {
      const alerts = Number(this.stmt('DELETE FROM smart_money_alert_deliveries WHERE created_at_ms < ?').run(cutoffMs).changes);
      const jobs = Number(this.stmt("DELETE FROM smart_money_collection_jobs WHERE updated_at_ms < ? AND status = 'completed'").run(cutoffMs).changes);
      const signals = Number(this.stmt('DELETE FROM smart_money_signals WHERE available_at_ms < ?').run(cutoffMs).changes);
      this.stmt('DELETE FROM smart_money_signal_history WHERE available_at_ms < ?').run(cutoffMs);
      return { signals, alerts, jobs };
    });
  }

  listTrackedWallets(): Array<{
    walletId: string;
    chain: string;
    address: string;
    label: string;
    category: string;
    isDefault: boolean;
  }> {
    const rows = this.stmt(
      'SELECT wallet_id, chain, address, label, category, is_default FROM smart_money_tracked_wallets ORDER BY created_at_ms ASC',
    ).all() as Row[];
    return rows.map((r) => ({
      walletId: String(r.wallet_id),
      chain: String(r.chain),
      address: String(r.address),
      label: String(r.label),
      category: String(r.category),
      isDefault: Number(r.is_default ?? 0) === 1,
    }));
  }

  upsertTrackedWallet(input: {
    walletId: string;
    tenantId: string;
    chain: string;
    address: string;
    label: string;
    category: string;
    isDefault?: boolean;
    nowMs: number;
  }): void {
    this.stmt(`
      INSERT INTO smart_money_tracked_wallets (wallet_id, tenant_id, chain, address, label, category, is_default, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_id) DO UPDATE SET
        chain = excluded.chain,
        address = excluded.address,
        label = excluded.label,
        category = excluded.category
    `).run(
      input.walletId,
      input.tenantId,
      input.chain,
      input.address,
      input.label,
      input.category,
      input.isDefault ? 1 : 0,
      input.nowMs,
    );
  }

  deleteTrackedWallet(walletId: string): boolean {
    return this.transaction(() => {
      const removed = Number(
        this.stmt('DELETE FROM smart_money_tracked_wallets WHERE wallet_id = ?').run(walletId).changes,
      );
      this.stmt('DELETE FROM smart_money_wallets WHERE wallet_id = ?').run(walletId);
      return removed > 0;
    });
  }
}
