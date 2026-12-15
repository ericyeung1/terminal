// Application ports: dependency-injection seams for storage, providers, clock, logging,
// scheduling, and authorization. Implementations live under adapters/ or http/.
import type {
  SmartMoneySignal,
  SmartMoneyWallet,
} from '../../../types/smart-money.ts';

export interface Clock {
  nowMs(): number;
  nowIso(): string;
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface Scheduler {
  every(ms: number, task: () => void | Promise<void>): () => void;
}

export interface AuthorizationContext {
  tenantId: string;
  principal: string;
}

export interface SignalFilters {
  instrumentId?: string;
  direction?: 'long' | 'short' | 'neutral';
  minScore?: number;
  actionableOnly?: boolean;
  asOfMs?: number;
  limit: number;
  offset: number;
}

export interface WalletFilters {
  instrumentId?: string;
  chain?: string;
  asOfMs?: number;
  limit: number;
  offset: number;
}

export interface Page<T> {
  rows: T[];
  total: number;
}

export interface UpsertResult {
  inserted: boolean;
  changed: boolean;
}

export interface AlertDeliveryInput {
  tenantId: string;
  idempotencyKey: string;
  alertId: string;
  channel: string;
  payload: Record<string, unknown>;
  availableAt: string;
}

export interface AlertDeliveryRecord {
  tenantId: string;
  idempotencyKey: string;
  alertId: string;
  channel: string;
  status: 'pending' | 'delivered' | 'failed';
  payload: Record<string, unknown>;
  attempts: number;
  createdAtMs: number;
  deliveredAtMs: number | null;
}

export interface CollectorLease {
  leaseName: string;
  ownerId: string;
  fenceToken: number;
  acquiredAtMs: number;
  heartbeatAtMs: number;
  expiresAtMs: number;
  releasedAtMs: number | null;
}

export interface LeaseAcquireResult {
  acquired: boolean;
  lease: CollectorLease | null;
  reason?: string;
}

export interface FeedState {
  sourceId: string;
  tenantId: string;
  lastObservedAt: string | null;
  lastAvailableAt: string | null;
  lastEventMs: number | null;
  updatedAtMs: number;
}

/**
 * Durable collection cursor/checkpoint. Providers may return an opaque cursor that is persisted
 * so reconnects and process restarts resume without re-pulling or skipping a range. Timestamps are
 * monotonic high-water marks and must never regress when late/out-of-order events arrive.
 */
export interface CollectionCheckpoint {
  sourceId: string;
  tenantId: string;
  cursor: string | null;
  lastAvailableAt: string | null;
  lastEventMs: number | null;
  lastObservedAt: string | null;
  updatedAtMs: number;
}

export type CollectionJobStatus = 'pending' | 'running' | 'failed' | 'completed';
export type CollectionJobKind = 'collect' | 'backfill';

/** Durable record of a collection/backfill attempt so failed work is visible and restartable. */
export interface CollectionJob {
  jobId: string;
  tenantId: string;
  sourceId: string;
  kind: CollectionJobKind;
  status: CollectionJobStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAtMs: number;
  lastError: string | null;
  rangeStart: string | null;
  rangeEnd: string | null;
  cursor: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CollectionJobInput {
  jobId: string;
  tenantId: string;
  sourceId: string;
  kind: CollectionJobKind;
  maxAttempts?: number;
  rangeStart?: string | null;
  rangeEnd?: string | null;
  cursor?: string | null;
}

export interface SnapshotSignalQuery {
  decisionTimeMs: number;
  fromMs: number | null;
  toMs: number | null;
  limit: number;
}

export interface SnapshotWalletQuery {
  decisionTimeMs: number;
  limit: number;
}

export interface PruneResult {
  signals: number;
  alerts: number;
  jobs: number;
}

export interface StoreHealth {
  path: string;
  open: boolean;
  journalMode: string;
  busyTimeoutMs: number;
  signalCount: number;
  walletCount: number;
  alertCount: number;
  checkpointCount: number;
  failedJobCount: number;
}

/** Durable storage port. Implementations must provide transactions and unique constraints. */
export interface SmartMoneyStore {
  readonly path: string;
  open(): void;
  close(): void;
  isOpen(): boolean;
  transaction<T>(fn: () => T): T;
  health(): StoreHealth;

  upsertSignal(tenantId: string, signal: SmartMoneySignal, nowMs: number): UpsertResult;
  listSignals(tenantId: string, filters: SignalFilters): Page<SmartMoneySignal>;
  listSignalsSince(tenantId: string, afterMs: number, limit: number): SmartMoneySignal[];
  /**
   * Point-in-time export query. Returns, for each event, the newest revision whose `availableAt`
   * was on or before `decisionTimeMs`, without surfacing future-revised payloads. Never mutates
   * historical availability: revision history is append-only.
   */
  listSignalsForSnapshot(tenantId: string, query: SnapshotSignalQuery): SmartMoneySignal[];

  upsertWallet(tenantId: string, wallet: SmartMoneyWallet, nowMs: number): UpsertResult;
  listWallets(tenantId: string, filters: WalletFilters): Page<SmartMoneyWallet>;
  listWalletsForSnapshot(tenantId: string, query: SnapshotWalletQuery): SmartMoneyWallet[];

  recordAlertDelivery(input: AlertDeliveryInput, nowMs: number): { inserted: boolean; record: AlertDeliveryRecord };
  markAlertDelivered(tenantId: string, idempotencyKey: string, nowMs: number): void;
  listAlertDeliveries(tenantId: string): AlertDeliveryRecord[];
  countAlerts(tenantId: string): number;

  upsertWatchlist(tenantId: string, name: string, instrumentIds: string[], nowMs: number): void;
  listWatchlists(tenantId: string): Array<{ name: string; instrumentIds: string[]; updatedAt: string }>;

  acquireCollectorLease(leaseName: string, ownerId: string, nowMs: number, ttlMs: number): LeaseAcquireResult;
  heartbeatCollectorLease(leaseName: string, ownerId: string, fenceToken: number, nowMs: number, ttlMs: number): boolean;
  releaseCollectorLease(leaseName: string, ownerId: string, fenceToken: number, nowMs: number): void;
  getCollectorLease(leaseName: string): CollectorLease | null;

  recordFeedState(tenantId: string, sourceId: string, observedAt: string, availableAt: string, nowMs: number): void;
  getFeedState(sourceId: string): FeedState | null;

  getCheckpoint(sourceId: string): CollectionCheckpoint | null;
  saveCheckpoint(checkpoint: CollectionCheckpoint): void;
  listCheckpoints(tenantId?: string): CollectionCheckpoint[];

  upsertCollectionJob(input: CollectionJobInput, nowMs: number): CollectionJob;
  getCollectionJob(jobId: string): CollectionJob | null;
  markCollectionJobRunning(jobId: string, nowMs: number): void;
  markCollectionJobFailed(jobId: string, error: string, nextAttemptAtMs: number, nowMs: number): CollectionJob | null;
  markCollectionJobCompleted(jobId: string, cursor: string | null, nowMs: number): CollectionJob | null;
  updateCollectionJobCursor(jobId: string, cursor: string | null, nowMs: number): CollectionJob | null;
  restartCollectionJob(jobId: string, nowMs: number): CollectionJob | null;
  listCollectionJobs(tenantId?: string, status?: CollectionJobStatus): CollectionJob[];
  recoverRunningCollectionJobs(sourceId: string, nowMs: number): number;

  /** Bounded retention: deletes old raw operational rows, never checkpoints/leases/watchlists/jobs. */
  pruneBefore(cutoffMs: number): PruneResult;

  listTrackedWallets(): Array<{
    walletId: string;
    chain: string;
    address: string;
    label: string;
    category: string;
    isDefault: boolean;
  }>;
  upsertTrackedWallet(input: {
    walletId: string;
    tenantId: string;
    chain: string;
    address: string;
    label: string;
    category: string;
    isDefault?: boolean;
    nowMs: number;
  }): void;
  deleteTrackedWallet(walletId: string): boolean;
}

export interface ProviderPullRequest {
  tenantId: string;
  sourceId: string;
  /** Opaque cursor from the last durable checkpoint or backfill job (null on first pull). */
  cursor: string | null;
  kind?: CollectionJobKind;
  rangeStart?: string | null;
  rangeEnd?: string | null;
}

export interface ProviderPullResult {
  signals: SmartMoneySignal[];
  wallets?: SmartMoneyWallet[];
  observedAt: string;
  availableAt: string;
  /** Opaque resume cursor for the next pull (e.g. provider page token). */
  cursor?: string | null;
  /** True when more pages/backfill remain; the collector will continue from the cursor. */
  hasMore?: boolean;
  /** Provider-supplied backoff hint when rate limited (ms). */
  retryAfterMs?: number;
}

/** Raised by providers when the upstream rate limit is hit; carries a bounded retry hint. */
export class ProviderRateLimitError extends Error {
  readonly code = 'provider_rate_limited';
  readonly retryAfterMs: number;
  constructor(message = 'Provider rate limit reached.', retryAfterMs = 1000) {
    super(message);
    this.name = 'ProviderRateLimitError';
    this.retryAfterMs = Math.max(0, Math.floor(retryAfterMs));
  }
}

/** Source feed port (StratLab/on-chain/derivatives adapters implement this in T05b). */
export interface SignalProvider {
  readonly sourceId: string;
  pull(request?: ProviderPullRequest): Promise<ProviderPullResult>;
}

export interface AlertDispatcher {
  deliver(candidate: {
    tenantId: string;
    ruleId: string;
    channel: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}
