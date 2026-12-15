// Single-owner collector: durable lease acquire/renew/release, feed pull, and health state.
// T05b adds durable checkpoints, bounded rate-limit backoff, restartable collection/backfill jobs,
// and bounded retention sweeps. Historical availability is never mutated: ingest only appends.
import type { SmartMoneySignal, SmartMoneyWallet } from '../../../types/smart-money.ts';
import type {
  Clock,
  CollectionCheckpoint,
  CollectionJob,
  Logger,
  ProviderPullRequest,
  ProviderPullResult,
  Scheduler,
  SignalProvider,
  SmartMoneyStore,
} from './ports.ts';
import { ProviderRateLimitError } from './ports.ts';
import type { SignalsService } from './signals.ts';
import type { WalletsService } from './wallets.ts';

export interface FailedJobSummary {
  jobId: string;
  kind: CollectionJob['kind'];
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextAttemptAtMs: number;
  rangeStart: string | null;
  rangeEnd: string | null;
  cursor: string | null;
}

export interface CollectorHealth {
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
}

export class CollectorLeaseUnavailableError extends Error {
  readonly code = 'collector_lease_unavailable';
  constructor(message = 'Another Smart Money collector owns the active lease.') {
    super(message);
    this.name = 'CollectorLeaseUnavailableError';
  }
}

export class SmartMoneyCollector {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly provider: SignalProvider | null;
  private readonly scheduler: Scheduler;
  private readonly signals: SignalsService;
  private readonly wallets: WalletsService;
  private readonly tenantId: string;
  private readonly ownerId: string;
  private readonly leaseName: string;
  private readonly leaseTtlMs: number;
  private readonly intervalMs: number;
  private readonly retentionMs: number;
  private readonly retentionSweepMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;

  private fenceToken: number | null = null;
  private stopScheduler: (() => void) | null = null;
  private lastTickAt: number | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private nextAttemptAtMs = 0;
  private lastPruneAt = 0;

  constructor({
    store,
    clock,
    logger,
    provider,
    scheduler,
    signals,
    wallets,
    tenantId,
    ownerId,
    leaseName,
    leaseTtlMs,
    intervalMs,
    retentionMs = 0,
    retentionSweepMs = 60 * 60 * 1000,
    baseBackoffMs = 1000,
    maxBackoffMs = 5 * 60 * 1000,
    maxAttempts = 8,
  }: {
    store: SmartMoneyStore;
    clock: Clock;
    logger: Logger;
    provider: SignalProvider | null;
    scheduler: Scheduler;
    signals: SignalsService;
    wallets: WalletsService;
    tenantId: string;
    ownerId: string;
    leaseName: string;
    leaseTtlMs: number;
    intervalMs: number;
    retentionMs?: number;
    retentionSweepMs?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    maxAttempts?: number;
  }) {
    this.store = store;
    this.clock = clock;
    this.logger = logger;
    this.provider = provider;
    this.scheduler = scheduler;
    this.signals = signals;
    this.wallets = wallets;
    this.tenantId = tenantId;
    this.ownerId = ownerId;
    this.leaseName = leaseName;
    this.leaseTtlMs = leaseTtlMs;
    this.intervalMs = intervalMs;
    this.retentionMs = Math.max(0, retentionMs);
    this.retentionSweepMs = Math.max(1000, retentionSweepMs);
    this.baseBackoffMs = Math.max(1, baseBackoffMs);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, maxBackoffMs);
    this.maxAttempts = Math.max(1, maxAttempts);
  }

  private get sourceId(): string {
    return this.provider?.sourceId || 'smart-money-null';
  }

  private get liveJobId(): string {
    return `${this.tenantId}:${this.sourceId}:live`;
  }

  start(): CollectorHealth {
    if (this.fenceToken != null) return this.health();
    const nowMs = this.clock.nowMs();
    const result = this.store.acquireCollectorLease(this.leaseName, this.ownerId, nowMs, this.leaseTtlMs);
    if (!result.acquired || !result.lease) {
      throw new CollectorLeaseUnavailableError(result.reason);
    }
    this.fenceToken = result.lease.fenceToken;
    // A prior owner may have crashed mid-pull. Reset dangling "running" jobs to pending so this
    // process safely resumes them from the durable checkpoint instead of skipping the range.
    const recovered = this.store.recoverRunningCollectionJobs(this.sourceId, nowMs);
    if (recovered > 0) this.logger.warn('smart_money_collector_recovered_jobs', { ownerId: this.ownerId, recovered });
    const checkpoint = this.store.getCheckpoint(this.sourceId);
    const liveJob = this.store.getCollectionJob(this.liveJobId);
    if (liveJob && liveJob.status === 'failed') {
      this.lastError = liveJob.lastError;
      this.consecutiveFailures = liveJob.attempts;
      this.nextAttemptAtMs = liveJob.nextAttemptAtMs;
    }
    this.stopScheduler = this.scheduler.every(this.intervalMs, () => { void this.tick(); });
    if (this.provider && this.provider.sourceId !== 'smart-money-null') {
      queueMicrotask(() => { void this.tick(); });
    }
    this.logger.info('smart_money_collector_started', {
      ownerId: this.ownerId,
      fenceToken: this.fenceToken,
      leaseExpiresAt: result.lease.expiresAtMs,
      cursor: checkpoint?.cursor ?? null,
    });
    return this.health();
  }

  stop(): void {
    this.stopScheduler?.();
    this.stopScheduler = null;
    if (this.fenceToken != null) {
      this.store.releaseCollectorLease(this.leaseName, this.ownerId, this.fenceToken, this.clock.nowMs());
      this.logger.info('smart_money_collector_released', { ownerId: this.ownerId, fenceToken: this.fenceToken });
    }
    this.fenceToken = null;
  }

  enqueueBackfill({
    jobId,
    rangeStart = null,
    rangeEnd = null,
    cursor = null,
    maxAttempts = this.maxAttempts,
  }: {
    jobId: string;
    rangeStart?: string | null;
    rangeEnd?: string | null;
    cursor?: string | null;
    maxAttempts?: number;
  }): CollectionJob {
    return this.store.upsertCollectionJob(
      {
        jobId,
        tenantId: this.tenantId,
        sourceId: this.sourceId,
        kind: 'backfill',
        rangeStart,
        rangeEnd,
        cursor,
        maxAttempts,
      },
      this.clock.nowMs(),
    );
  }

  restartJob(jobId: string): CollectionJob | null {
    const restarted = this.store.restartCollectionJob(jobId, this.clock.nowMs());
    if (restarted && jobId === this.liveJobId) {
      this.consecutiveFailures = 0;
      this.nextAttemptAtMs = 0;
      this.lastError = null;
    }
    if (restarted) {
      this.logger.info('smart_money_collection_job_restarted', { ownerId: this.ownerId, jobId });
    }
    return restarted;
  }

  async tick(): Promise<CollectorHealth> {
    if (this.fenceToken == null) return this.health();
    const nowMs = this.clock.nowMs();
    const renewed = this.store.heartbeatCollectorLease(this.leaseName, this.ownerId, this.fenceToken, nowMs, this.leaseTtlMs);
    if (!renewed) {
      this.lastError = 'lease_lost';
      this.logger.warn('smart_money_collector_lease_lost', { ownerId: this.ownerId, fenceToken: this.fenceToken });
      this.stopScheduler?.();
      this.stopScheduler = null;
      this.fenceToken = null;
      return this.health();
    }

    this.maybePrune(nowMs);

    if (!this.provider) {
      this.lastTickAt = nowMs;
      return this.health();
    }

    await this.runLiveTick(nowMs);
    await this.runNextBackfillJob(nowMs);
    if (this.fenceToken != null) {
      this.store.heartbeatCollectorLease(this.leaseName, this.ownerId, this.fenceToken, this.clock.nowMs(), this.leaseTtlMs);
    }
    return this.health();
  }

  async triggerNow(): Promise<CollectorHealth> {
    if (this.fenceToken == null) {
      try {
        this.start();
      } catch {
        return this.health();
      }
    }
    const nowMs = this.clock.nowMs();
    if (this.lastTickAt != null && nowMs - this.lastTickAt < 2000) {
      return this.health();
    }
    this.nextAttemptAtMs = 0;
    return this.tick();
  }

  private async runLiveTick(nowMs: number): Promise<void> {
    const existing = this.store.getCollectionJob(this.liveJobId);
    if (existing && existing.status === 'failed' && existing.attempts >= existing.maxAttempts) {
      this.lastTickAt = nowMs;
      return;
    }
    if (nowMs < this.nextAttemptAtMs) {
      this.lastTickAt = nowMs;
      return;
    }

    const checkpoint = this.store.getCheckpoint(this.sourceId);
    const cursor = checkpoint?.cursor ?? null;
    this.store.upsertCollectionJob(
      { jobId: this.liveJobId, tenantId: this.tenantId, sourceId: this.sourceId, kind: 'collect', maxAttempts: this.maxAttempts },
      nowMs,
    );
    this.store.markCollectionJobRunning(this.liveJobId, nowMs);

    try {
      const request: ProviderPullRequest = {
        tenantId: this.tenantId,
        sourceId: this.sourceId,
        cursor,
        kind: 'collect',
      };
      const pulled: ProviderPullResult = await this.provider!.pull(request);
      if (pulled.wallets?.length) this.wallets.ingest(this.tenantId, pulled.wallets as SmartMoneyWallet[]);
      if (pulled.signals.length) {
        await this.signals.ingest(this.tenantId, pulled.signals as SmartMoneySignal[]);
      }
      this.store.recordFeedState(this.tenantId, this.sourceId, pulled.observedAt, pulled.availableAt, nowMs);
      this.advanceCheckpoint(checkpoint, pulled, nowMs);
      this.store.markCollectionJobCompleted(this.liveJobId, pulled.cursor ?? cursor, nowMs);
      this.lastTickAt = nowMs;
      this.lastError = null;
      this.consecutiveFailures = 0;
      this.nextAttemptAtMs = 0;
    } catch (error) {
      this.recordLiveFailure(error, nowMs);
    }
  }

  private async runNextBackfillJob(nowMs: number): Promise<void> {
    if (!this.provider) return;
    const jobs = this.store
      .listCollectionJobs(this.tenantId)
      .filter(
        (job) =>
          job.sourceId === this.sourceId &&
          job.kind === 'backfill' &&
          (job.status === 'pending' ||
            (job.status === 'failed' && job.attempts < job.maxAttempts && job.nextAttemptAtMs <= nowMs)),
      )
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    const job = jobs[0];
    if (!job) return;

    this.store.markCollectionJobRunning(job.jobId, nowMs);
    try {
      const pulled = await this.provider.pull({
        tenantId: this.tenantId,
        sourceId: this.sourceId,
        cursor: job.cursor,
        kind: 'backfill',
        rangeStart: job.rangeStart,
        rangeEnd: job.rangeEnd,
      });
      if (pulled.wallets?.length) this.wallets.ingest(this.tenantId, pulled.wallets as SmartMoneyWallet[]);
      if (pulled.signals.length) {
        await this.signals.ingest(this.tenantId, pulled.signals as SmartMoneySignal[]);
      }
      const nextCursor = pulled.cursor ?? job.cursor;
      if (pulled.hasMore) {
        this.store.updateCollectionJobCursor(job.jobId, nextCursor, nowMs);
      } else {
        this.store.markCollectionJobCompleted(job.jobId, nextCursor, nowMs);
      }
    } catch (error) {
      const { message, nextAttemptAtMs } = this.computeBackoff(error, job.attempts, nowMs);
      this.store.markCollectionJobFailed(job.jobId, message, nextAttemptAtMs, nowMs);
      this.lastError = message;
      this.logger.warn('smart_money_backfill_job_failed', {
        ownerId: this.ownerId,
        jobId: job.jobId,
        attempts: job.attempts + 1,
        nextAttemptAtMs,
        error: message,
      });
    }
  }

  private advanceCheckpoint(previous: CollectionCheckpoint | null, pulled: ProviderPullResult, nowMs: number): void {
    // Checkpoints are monotonic high-water marks. Late/out-of-order events are still ingested (dedupe
    // by event identity), but must never move the resume mark backwards over already-seen data.
    const prevAvailableMs = previous?.lastAvailableAt ? Date.parse(previous.lastAvailableAt) : Number.NEGATIVE_INFINITY;
    const pulledAvailableMs = Date.parse(pulled.availableAt);
    const pulledObservedMs = Date.parse(pulled.observedAt);
    const nextAvailableMs = Math.max(prevAvailableMs, Number.isFinite(pulledAvailableMs) ? pulledAvailableMs : Number.NEGATIVE_INFINITY);
    const nextAvailableAt = Number.isFinite(nextAvailableMs) ? new Date(nextAvailableMs).toISOString().replace(/\.000Z$/, 'Z') : previous?.lastAvailableAt ?? null;
    const nextObservedAt = !Number.isFinite(pulledObservedMs)
      ? previous?.lastObservedAt ?? null
      : !previous?.lastObservedAt || pulledObservedMs >= Date.parse(previous.lastObservedAt)
        ? pulled.observedAt
        : previous.lastObservedAt;
    this.store.saveCheckpoint({
      sourceId: this.sourceId,
      tenantId: this.tenantId,
      cursor: pulled.cursor ?? previous?.cursor ?? null,
      lastAvailableAt: nextAvailableAt,
      lastEventMs: Number.isFinite(nextAvailableMs) ? nextAvailableMs : previous?.lastEventMs ?? null,
      lastObservedAt: nextObservedAt,
      updatedAtMs: nowMs,
    });
  }

  private computeBackoff(error: unknown, failuresSoFar: number, nowMs: number): { message: string; nextAttemptAtMs: number } {
    const message = error instanceof Error ? error.message : String(error);
    let retryAfterMs = 0;
    if (error instanceof ProviderRateLimitError) {
      retryAfterMs = error.retryAfterMs;
    } else {
      const exponential = this.baseBackoffMs * Math.pow(2, Math.min(failuresSoFar, 10));
      retryAfterMs = Math.min(this.maxBackoffMs, exponential);
    }
    retryAfterMs = Math.min(this.maxBackoffMs, Math.max(0, retryAfterMs));
    return { message, nextAttemptAtMs: nowMs + retryAfterMs };
  }

  private recordLiveFailure(error: unknown, nowMs: number): void {
    const { message, nextAttemptAtMs } = this.computeBackoff(error, this.consecutiveFailures, nowMs);
    this.consecutiveFailures += 1;
    this.nextAttemptAtMs = nextAttemptAtMs;
    this.lastError = message;
    this.lastTickAt = nowMs;
    const job = this.store.markCollectionJobFailed(this.liveJobId, message, this.nextAttemptAtMs, nowMs);
    this.logger.warn('smart_money_collector_tick_failed', {
      ownerId: this.ownerId,
      error: message,
      consecutiveFailures: this.consecutiveFailures,
      nextAttemptAtMs: this.nextAttemptAtMs,
      attempts: job?.attempts ?? null,
      rateLimited: error instanceof ProviderRateLimitError,
    });
  }

  private maybePrune(nowMs: number): void {
    if (this.retentionMs <= 0) return;
    if (nowMs - this.lastPruneAt < this.retentionSweepMs) return;
    this.lastPruneAt = nowMs;
    try {
      const cutoff = nowMs - this.retentionMs;
      const pruned = this.store.pruneBefore(cutoff);
      if (pruned.signals || pruned.alerts || pruned.jobs) {
        this.logger.info('smart_money_collector_pruned', { ownerId: this.ownerId, cutoff, ...pruned });
      }
    } catch (error) {
      this.logger.warn('smart_money_collector_prune_failed', {
        ownerId: this.ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  health(): CollectorHealth {
    const lease = this.store.getCollectorLease(this.leaseName);
    const checkpoint = this.store.getCheckpoint(this.sourceId);
    const jobs = this.store.listCollectionJobs(this.tenantId);
    const counts = { total: jobs.length, pending: 0, running: 0, failed: 0, completed: 0 };
    const failedJobs: FailedJobSummary[] = [];
    for (const job of jobs as CollectionJob[]) {
      counts[job.status] += 1;
      if (job.status === 'failed') {
        failedJobs.push({
          jobId: job.jobId,
          kind: job.kind,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          lastError: job.lastError,
          nextAttemptAtMs: job.nextAttemptAtMs,
          rangeStart: job.rangeStart,
          rangeEnd: job.rangeEnd,
          cursor: job.cursor,
        });
      }
    }
    return {
      active: this.fenceToken != null,
      ownerId: this.ownerId,
      fenceToken: this.fenceToken,
      leaseExpiresAt: lease?.expiresAtMs ?? null,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      nextAttemptAtMs: this.nextAttemptAtMs > 0 ? this.nextAttemptAtMs : null,
      degraded: this.fenceToken != null && (this.consecutiveFailures > 0 || this.lastError !== null || counts.failed > 0),
      checkpoint: checkpoint
        ? { sourceId: checkpoint.sourceId, cursor: checkpoint.cursor, lastAvailableAt: checkpoint.lastAvailableAt }
        : null,
      jobs: counts,
      failedJobs,
    };
  }
}
