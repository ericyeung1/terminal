// Point-in-time Smart Money snapshot export for StratLab research.
// Pure serialization/digest logic plus a thin read service over the durable store.
//
// Guarantees:
// - `availableAt <= decisionTime` is enforced by the store query (append-only revision history),
//   so future-revised labels never leak into historical snapshots.
// - `contentDigest` is SHA-256 over canonical, sorted records only. Identical inputs always yield
//   an identical digest regardless of retrieval metadata (generatedAt/provenance are excluded).
import { createHash } from 'node:crypto';
import type { SmartMoneySignal, SmartMoneyWallet } from '../../../types/smart-money.ts';
import { venueOfInstrumentId } from '../domain/signals.ts';
import type { Clock, Logger, SmartMoneyStore } from './ports.ts';

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SNAPSHOT_KIND = 'smart-money-snapshot';

export interface SnapshotExportParams {
  decisionTime?: string | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
  includeWallets?: boolean;
  gapThresholdMs?: number;
  synthetic?: boolean;
  sourceId?: string;
}

export interface SnapshotRequestedRange {
  from: string | null;
  to: string | null;
  decisionTime: string;
}

export interface SnapshotCoverageGap {
  from: string;
  to: string;
  durationMs: number;
}

export interface SnapshotCoverage {
  requested: SnapshotRequestedRange;
  actual: { from: string | null; to: string | null };
  gaps: SnapshotCoverageGap[];
  gapThresholdMs: number;
  instrumentCount: number;
  signalCount: number;
  walletCount: number;
}

export interface SnapshotProvenance {
  generatedAt: string;
  sourceProviders: string[];
  retrievalTimestamps: string[];
  synthetic: boolean;
  sources: Array<{ sourceId: string; lastAvailableAt: string | null; lastObservedAt: string | null }>;
}

export interface SmartMoneySnapshot {
  schemaVersion: number;
  kind: typeof SNAPSHOT_KIND;
  algorithmVersion: string;
  contentDigest: string;
  decisionTime: string;
  coverage: SnapshotCoverage;
  provenance: SnapshotProvenance;
  records: {
    signals: SmartMoneySignal[];
    wallets: SmartMoneyWallet[];
  };
}

export class SnapshotRequestError extends Error {
  readonly code: string;
  readonly status = 400;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SnapshotRequestError';
    this.code = code;
  }
}

/** Recursively serializes a value with object keys sorted for stable hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

/** Deterministic SHA-256 digest over schema/algorithm identity and canonical sorted records. */
export function computeContentDigest(input: {
  schemaVersion: number;
  algorithmVersion: string;
  signals: readonly SmartMoneySignal[];
  wallets: readonly SmartMoneyWallet[];
}): string {
  const canonical = canonicalJson({
    schemaVersion: input.schemaVersion,
    algorithmVersion: input.algorithmVersion,
    signals: input.signals,
    wallets: input.wallets,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

function parseInstant(value: string | null | undefined, field: string): number | null {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new SnapshotRequestError('invalid_time', `${field} must be an RFC3339 UTC timestamp.`);
  return ms;
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

function sortSignals(rows: readonly SmartMoneySignal[]): SmartMoneySignal[] {
  return [...rows].sort((a, b) => {
    const byAvailable = Date.parse(a.availableAt) - Date.parse(b.availableAt);
    if (byAvailable !== 0) return byAvailable;
    const byVenue = venueOfInstrumentId(a.instrumentId).localeCompare(venueOfInstrumentId(b.instrumentId));
    if (byVenue !== 0) return byVenue;
    return a.sourceEventId.localeCompare(b.sourceEventId);
  });
}

function sortWallets(rows: readonly SmartMoneyWallet[]): SmartMoneyWallet[] {
  return [...rows].sort((a, b) => {
    const byChain = String(a.chain || '').localeCompare(String(b.chain || ''));
    if (byChain !== 0) return byChain;
    return a.walletId.localeCompare(b.walletId);
  });
}

function computeGaps(signals: readonly SmartMoneySignal[], thresholdMs: number): SnapshotCoverageGap[] {
  if (signals.length < 2 || thresholdMs <= 0) return [];
  const gaps: SnapshotCoverageGap[] = [];
  for (let i = 1; i < signals.length; i += 1) {
    const prev = Date.parse(signals[i - 1].availableAt);
    const next = Date.parse(signals[i].availableAt);
    if (!Number.isFinite(prev) || !Number.isFinite(next)) continue;
    const delta = next - prev;
    if (delta > thresholdMs) gaps.push({ from: signals[i - 1].availableAt, to: signals[i].availableAt, durationMs: delta });
  }
  return gaps;
}

export class SnapshotService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly algorithmVersion: string;

  constructor({ store, clock, logger, algorithmVersion }: {
    store: SmartMoneyStore;
    clock: Clock;
    logger: Logger;
    algorithmVersion: string;
  }) {
    this.store = store;
    this.clock = clock;
    this.logger = logger;
    this.algorithmVersion = algorithmVersion;
  }

  export(tenantId: string, params: SnapshotExportParams = {}): SmartMoneySnapshot {
    const nowMs = this.clock.nowMs();
    const decisionMs = parseInstant(params.decisionTime, 'decisionTime') ?? nowMs;
    const fromMs = parseInstant(params.from, 'from');
    const toMs = parseInstant(params.to, 'to');
    if (fromMs !== null && fromMs > decisionMs) {
      throw new SnapshotRequestError('invalid_range', 'from must be on or before decisionTime.');
    }
    const effectiveToMs = toMs !== null ? Math.min(toMs, decisionMs) : null;
    if (fromMs !== null && effectiveToMs !== null && fromMs > effectiveToMs) {
      throw new SnapshotRequestError('invalid_range', 'from must be on or before to.');
    }
    const limit = Math.min(5000, Math.max(1, params.limit ?? 1000));
    const gapThresholdMs = Math.max(0, params.gapThresholdMs ?? 5 * 60 * 1000);
    const sourceId = String(params.sourceId || 'smart-money-null');

    const signals = sortSignals(this.store.listSignalsForSnapshot(tenantId, {
      decisionTimeMs: decisionMs,
      fromMs,
      toMs: effectiveToMs,
      limit,
    }));
    const wallets = params.includeWallets === false
      ? []
      : sortWallets(this.store.listWalletsForSnapshot(tenantId, { decisionTimeMs: decisionMs, limit }));

    const instrumentCount = new Set(signals.map((signal) => signal.instrumentId)).size;
    const firstAvailable = signals.length ? Date.parse(signals[0].availableAt) : null;
    const lastAvailable = signals.length ? Date.parse(signals[signals.length - 1].availableAt) : null;
    const coverage: SnapshotCoverage = {
      requested: {
        from: fromMs === null ? null : isoFromMs(fromMs),
        to: effectiveToMs === null ? null : isoFromMs(effectiveToMs),
        decisionTime: isoFromMs(decisionMs),
      },
      actual: {
        from: firstAvailable === null ? null : isoFromMs(firstAvailable),
        to: lastAvailable === null ? null : isoFromMs(lastAvailable),
      },
      gaps: computeGaps(signals, gapThresholdMs),
      gapThresholdMs,
      instrumentCount,
      signalCount: signals.length,
      walletCount: wallets.length,
    };

    const feed = this.store.getFeedState(sourceId);
    const checkpoints = this.store.listCheckpoints(tenantId).filter((checkpoint) => checkpoint.sourceId === sourceId);
    const sourceProviders = [...new Set([sourceId, ...checkpoints.map((checkpoint) => checkpoint.sourceId)])];
    const provenance: SnapshotProvenance = {
      generatedAt: this.clock.nowIso(),
      sourceProviders,
      retrievalTimestamps: [this.clock.nowIso()],
      synthetic: Boolean(params.synthetic),
      sources: sourceProviders.map((id) => ({
        sourceId: id,
        lastAvailableAt: feed?.sourceId === id ? feed.lastAvailableAt : null,
        lastObservedAt: feed?.sourceId === id ? feed.lastObservedAt : null,
      })),
    };

    const contentDigest = computeContentDigest({
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      algorithmVersion: this.algorithmVersion,
      signals,
      wallets,
    });

    this.logger.info('smart_money_snapshot_exported', {
      tenantId,
      decisionTime: isoFromMs(decisionMs),
      signalCount: signals.length,
      walletCount: wallets.length,
      contentDigest,
    });

    return {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      kind: SNAPSHOT_KIND,
      algorithmVersion: this.algorithmVersion,
      contentDigest,
      decisionTime: isoFromMs(decisionMs),
      coverage,
      provenance,
      records: { signals, wallets },
    };
  }
}
