// Market-data parity primitives (Stage T07):
// - Exchange calendar inference & session scope classification
// - Partial vs final bar boundary classification
// - Strict Unix epoch SECONDS validation at chart boundaries (rejects milliseconds)
// - Adjustment-safe series stitching (refuses silent adjusted/unadjusted mixing)
// - Provider fallback provenance recording
// - CanonicalBar conversion validated against types/contracts.ts

import { assertEpochSeconds, epochSecondsToRfc3339 } from '../public/js/time-adapter.js';
import { CanonicalBarSchema, type CanonicalBar } from '../types/contracts.ts';
import type { OHLCVBar } from '../types/market.ts';

export type BarAdjustmentMode = 'none' | 'split' | 'split+dividend';
export type BarSessionScope = 'rth' | 'extended' | '24x7';
export type BarStatus = 'final' | 'partial';

export interface CalendarContext {
  exchange?: string | null;
  exchangeTimezone?: string | null;
  instrumentType?: string | null;
}

export interface SessionScopeContext {
  instrumentType?: string | null;
  daily?: boolean;
  prepost?: boolean;
}

export interface TaggedBarSeries<T extends Pick<OHLCVBar, 'time'> = OHLCVBar> {
  provider: string;
  adjustments: BarAdjustmentMode;
  bars: T[];
}

export interface StitchSeriesOptions {
  /** Must be explicitly set to true to combine series with different adjustment modes. */
  allowMixed?: boolean;
}

export interface StitchedBarSeries<T extends Pick<OHLCVBar, 'time'> = OHLCVBar> {
  bars: T[];
  adjustments: BarAdjustmentMode | 'mixed';
  mixedAdjustments: boolean;
  sources: string[];
  warnings: string[];
}

export class AdjustmentMismatchError extends Error {
  readonly code = 'adjustment_mismatch';
  readonly baseAdjustments: BarAdjustmentMode;
  readonly tailAdjustments: BarAdjustmentMode;
  readonly baseProvider: string;
  readonly tailProvider: string;

  constructor(baseProvider: string, baseAdjustments: BarAdjustmentMode, tailProvider: string, tailAdjustments: BarAdjustmentMode) {
    super(
      `Refusing to silently stitch ${baseProvider} (${baseAdjustments}) with ${tailProvider} (${tailAdjustments}) bar history.`,
    );
    this.name = 'AdjustmentMismatchError';
    this.baseProvider = baseProvider;
    this.baseAdjustments = baseAdjustments;
    this.tailProvider = tailProvider;
    this.tailAdjustments = tailAdjustments;
  }
}

/** Validates that a chart bar timestamp is integer Unix epoch SECONDS (never milliseconds). */
export function assertChartBarSeconds(value: unknown): number {
  return assertEpochSeconds(value);
}

/** Infers canonical MIC/calendar code from exchange metadata & timezone. */
export function inferCalendar({ exchange, exchangeTimezone, instrumentType }: CalendarContext): string {
  const type = String(instrumentType || '').toUpperCase();
  if (type === 'CRYPTOCURRENCY' || type === 'CRYPTO' || type === 'SPOT' || type === 'PERPETUAL') return '24X7';
  const tz = String(exchangeTimezone || '').trim();
  const ex = String(exchange || '').toUpperCase();
  if (ex.includes('BINANCE') || ex.includes('COINBASE') || ex.includes('BYBIT') || ex.includes('OKX')) return '24X7';
  if (type === 'CURRENCY' || ex.includes('OANDA') || ex.includes('CCY')) return 'FX24X5';
  if (tz === 'Asia/Hong_Kong' || ex.includes('HKEX') || ex.includes('HKG')) return 'XHKG';
  if (tz === 'Europe/London' || ex.includes('LSE') || ex.includes('LON')) return 'XLON';
  if (tz === 'Asia/Tokyo' || ex.includes('TSE') || ex.includes('JPX')) return 'XTKS';
  if (tz === 'America/New_York' || ex.includes('NYSE') || ex.includes('NASDAQ') || ex.includes('NMS') || ex.includes('NYQ') || ex.includes('ARCA') || ex.includes('MOOMOO')) {
    return 'XNYS';
  }
  return tz ? `TZ:${tz}` : 'UNKNOWN';
}

/** Infers canonical session scope ('rth' | 'extended' | '24x7'). */
export function inferSessionScope({ instrumentType, daily, prepost }: SessionScopeContext): BarSessionScope {
  const type = String(instrumentType || '').toUpperCase();
  if (type === 'CRYPTOCURRENCY' || type === 'CRYPTO' || type === 'SPOT' || type === 'PERPETUAL' || type === 'CURRENCY') {
    return '24x7';
  }
  if (!daily && prepost) return 'extended';
  return 'rth';
}

/** Classifies whether a bar opening at `barOpenUtcSec` with width `spacingSec` is still forming. */
export function classifyBarStatus(barOpenUtcSec: number, spacingSec: number, nowUtcSec = Math.floor(Date.now() / 1000)): BarStatus {
  const openSec = assertChartBarSeconds(barOpenUtcSec);
  if (!Number.isFinite(spacingSec) || spacingSec <= 0) return 'final';
  return openSec + spacingSec > nowUtcSec ? 'partial' : 'final';
}

/**
 * Stitches a base history and a fresher/fallback tail while enforcing adjustment safety.
 * By default, throws `AdjustmentMismatchError` if adjustment modes differ so adjusted and
 * unadjusted histories are never silently combined.
 */
export function stitchBarSeries<T extends Pick<OHLCVBar, 'time'>>(
  base: TaggedBarSeries<T>,
  tail: TaggedBarSeries<T>,
  { allowMixed = false }: StitchSeriesOptions = {},
): StitchedBarSeries<T> {
  const sameAdjustment = base.adjustments === tail.adjustments;
  if (!sameAdjustment && !allowMixed) {
    throw new AdjustmentMismatchError(base.provider, base.adjustments, tail.provider, tail.adjustments);
  }

  const sources = Array.from(new Set([base.provider, tail.provider].filter(Boolean)));
  const warnings: string[] = [];
  if (!sameAdjustment) {
    warnings.push(
      `Mixed adjustment series disclosed: ${base.provider} (${base.adjustments}) stitched with ${tail.provider} (${tail.adjustments}).`,
    );
  }

  if (!tail.bars.length) {
    return {
      bars: base.bars.slice(),
      adjustments: base.adjustments,
      mixedAdjustments: false,
      sources: [base.provider],
      warnings: [],
    };
  }

  const firstTailTime = assertChartBarSeconds(tail.bars[0].time);
  const stitched = base.bars.filter((b) => b.time < firstTailTime).concat(tail.bars);
  return {
    bars: stitched,
    adjustments: sameAdjustment ? base.adjustments : 'mixed',
    mixedAdjustments: !sameAdjustment,
    sources,
    warnings,
  };
}

export interface ProviderCandidate<T> {
  provider: string;
  adjustments: BarAdjustmentMode;
  fetch: () => Promise<T>;
}

export interface FallbackRecord {
  provider: string;
  reason: string;
}

export interface ProviderFallbackResult<T> {
  data: T;
  provenance: {
    provider: string;
    requestedProvider: string;
    adjustments: BarAdjustmentMode;
    fallbackUsed: boolean;
    fallbackChain: FallbackRecord[];
    retrievedAt: string;
  };
}

/**
 * Executes an ordered list of provider fetchers and always records the actual source,
 * requested primary source, fallback failure chain, adjustment mode, and retrieval timestamp.
 */
export async function resolveProviderWithFallback<T>(
  candidates: readonly ProviderCandidate<T>[],
  nowDate: () => Date = () => new Date(),
): Promise<ProviderFallbackResult<T>> {
  if (!candidates.length) {
    throw new Error('At least one market-data provider candidate is required.');
  }
  const requestedProvider = candidates[0].provider;
  const fallbackChain: FallbackRecord[] = [];
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      const data = await candidate.fetch();
      return {
        data,
        provenance: {
          provider: candidate.provider,
          requestedProvider,
          adjustments: candidate.adjustments,
          fallbackUsed: fallbackChain.length > 0,
          fallbackChain,
          retrievedAt: nowDate().toISOString().replace(/\.000Z$/, 'Z'),
        },
      };
    } catch (err) {
      lastError = err;
      fallbackChain.push({
        provider: candidate.provider,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError || 'All providers failed'));
}

export interface ToCanonicalBarInput {
  instrumentId: string;
  interval: string;
  bar: OHLCVBar;
  meta: {
    provider?: string;
    calendar?: string;
    exchangeTimezone?: string;
    sessionScope?: BarSessionScope | string;
    adjustments?: BarAdjustmentMode | string;
    retrievedAt?: string;
  };
  spacingSec: number;
  nowSec?: number;
}

/** Converts a Terminal chart bar + parity metadata into a schema-validated CanonicalBar. */
export function toCanonicalBar({
  instrumentId,
  interval,
  bar,
  meta,
  spacingSec,
  nowSec = Math.floor(Date.now() / 1000),
}: ToCanonicalBarInput): CanonicalBar {
  const openUtcSec = assertChartBarSeconds(bar.utcTime ?? bar.time);
  const closeUtcSec = openUtcSec + Math.max(0, Math.floor(spacingSec));
  const retrievedAt = meta.retrievedAt || new Date(nowSec * 1000).toISOString().replace(/\.000Z$/, 'Z');
  return CanonicalBarSchema.parse({
    schemaVersion: 1,
    instrumentId,
    interval,
    openTime: epochSecondsToRfc3339(openUtcSec),
    closeTime: epochSecondsToRfc3339(closeUtcSec),
    timeMeaning: 'bar-open',
    calendar: meta.calendar || 'UNKNOWN',
    exchangeTimezone: meta.exchangeTimezone || 'UTC',
    sessionScope: meta.sessionScope || 'rth',
    adjustments: meta.adjustments || 'none',
    status: classifyBarStatus(openUtcSec, spacingSec, nowSec),
    provider: meta.provider || 'unknown',
    retrievedAt,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  });
}
