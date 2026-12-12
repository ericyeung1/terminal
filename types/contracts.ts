// Shared cross-platform domain contracts (Instrument, Bar, Signal, Bridge Envelope, Persistent Event)
// with runtime Zod validation, lookahead-safe signal filtering, and single time-adapter conversions.
import { z } from 'zod';
import { rfc3339ToEpochSeconds } from '../public/js/time-adapter.js';

const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/;
export const SAFE_INSTRUMENT_ID_RE = /^[a-z][a-z0-9_-]{0,15}:[a-z0-9._-]{1,32}:[A-Za-z0-9._:/^-]{1,64}$/;
const SAFE_INTERVAL_RE = /^[0-9]{1,3}[mhdwMDW]$/;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export const Rfc3339UtcSchema = z
  .string()
  .regex(RFC3339_UTC_RE, 'Timestamp must be an RFC3339 UTC string ending with Z or +00:00')
  .refine((s) => Number.isFinite(Date.parse(s)), 'Invalid RFC3339 UTC date');

export const AssetClassSchema = z.enum([
  'equity',
  'etf',
  'spot',
  'perpetual',
  'future',
  'forex',
  'index',
  'option',
  'token',
]);

export const CanonicalInstrumentSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE, 'Canonical instrumentId must follow <class>:<venue>:<id>'),
  assetClass: AssetClassSchema,
  venue: z.string().trim().min(1).max(32),
  providerSymbols: z.record(z.string().min(1).max(32), z.string().min(1).max(64)).refine(
    (map) => Object.keys(map).length > 0,
    'At least one provider symbol mapping is required',
  ),
  quoteCurrency: z.string().trim().min(1).max(16),
  priceScale: z.number().int().min(0).max(18),
  quantityScale: z.number().int().min(0).max(18),
  contractMultiplier: z.number().positive().default(1),
  displaySymbol: z.string().trim().min(1).max(48).optional(),
  exchangeSuffix: z.string().trim().max(16).optional(),
  chainId: z.string().trim().max(32).optional(),
  tokenAddress: z.string().trim().max(128).optional(),
});

export type CanonicalInstrument = z.infer<typeof CanonicalInstrumentSchema>;

export const CanonicalBarSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE),
    interval: z.string().regex(SAFE_INTERVAL_RE),
    openTime: Rfc3339UtcSchema,
    closeTime: Rfc3339UtcSchema,
    timeMeaning: z.enum(['bar-open', 'bar-close']).default('bar-open'),
    calendar: z.string().trim().min(1).max(32),
    exchangeTimezone: z.string().trim().min(1).max(64),
    sessionScope: z.enum(['rth', 'extended', '24x7']),
    adjustments: z.enum(['none', 'split', 'split+dividend']),
    status: z.enum(['final', 'partial']),
    provider: z.string().trim().min(1).max(32),
    retrievedAt: Rfc3339UtcSchema,
    open: z.number().finite(),
    high: z.number().finite(),
    low: z.number().finite(),
    close: z.number().finite(),
    volume: z.number().finite().nonnegative(),
  })
  .superRefine((bar, ctx) => {
    if (Date.parse(bar.closeTime) < Date.parse(bar.openTime)) {
      ctx.addIssue({ code: 'custom', path: ['closeTime'], message: 'closeTime must be >= openTime' });
    }
    if (bar.high < Math.max(bar.open, bar.close) || bar.high < bar.low) {
      ctx.addIssue({ code: 'custom', path: ['high'], message: 'high must be >= max(open, close, low)' });
    }
    if (bar.low > Math.min(bar.open, bar.close)) {
      ctx.addIssue({ code: 'custom', path: ['low'], message: 'low must be <= min(open, close)' });
    }
  });

export type CanonicalBar = z.infer<typeof CanonicalBarSchema>;

export const SignalConfidenceSchema = z.object({
  score: z.number().finite().min(0).max(1),
  semantics: z.enum(['calibrated_probability', 'heuristic_score', 'inferred_positioning']),
});

export const CanonicalSignalSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  sourceEventId: z.string().trim().min(1).max(128),
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE),
  observedAt: Rfc3339UtcSchema,
  availableAt: Rfc3339UtcSchema,
  eventTime: Rfc3339UtcSchema.optional(),
  algorithmVersion: z.string().trim().min(1).max(64),
  rawSourceRef: z.string().trim().min(1).max(256),
  revision: z.number().int().min(1),
  confidence: SignalConfidenceSchema,
  direction: z.enum(['long', 'short', 'neutral']).optional(),
  label: z.string().trim().max(80).optional(),
  color: z.string().regex(SAFE_COLOR_RE).optional(),
  shape: z.enum(['arrowUp', 'arrowDown', 'circle', 'square']).optional(),
  position: z.enum(['aboveBar', 'belowBar', 'inBar']).optional(),
  strategyId: z.string().trim().max(64).optional(),
  backtestId: z.string().trim().max(64).optional(),
  datasetId: z.string().trim().max(64).optional(),
});

export type CanonicalSignal = z.infer<typeof CanonicalSignalSchema>;

export const PersistentEventSchema = z.object({
  eventId: z.string().trim().min(1).max(128),
  eventType: z.string().trim().min(1).max(64),
  schemaVersion: z.number().int().min(1),
  aggregateId: z.string().trim().min(1).max(128),
  occurredAt: Rfc3339UtcSchema,
  availableAt: Rfc3339UtcSchema,
  payload: z.record(z.string(), z.unknown()),
});

export type PersistentEvent = z.infer<typeof PersistentEventSchema>;

export const BridgeEnvelopeSchema = z.object({
  version: z.literal(1),
  requestId: z.string().trim().min(1).max(64),
  type: z.string().trim().min(1).max(64),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export type BridgeEnvelope = z.infer<typeof BridgeEnvelopeSchema>;

const PROVIDER_PREFIX_ORDER = ['yahoo', 'moomoo', 'binancef', 'binance', 'coinbase', 'bybit', 'okx', 'oanda'] as const;

/**
 * Resolves a canonical instrument contract into Wickline's provider-qualified chart symbol
 * without relying on ambiguous bare symbol text.
 */
export function resolveInstrumentToChartSymbol(
  instrument: CanonicalInstrument,
  preferredProviders: readonly string[] = PROVIDER_PREFIX_ORDER,
): string {
  const parsed = CanonicalInstrumentSchema.parse(instrument);
  const map = parsed.providerSymbols;
  for (const prov of preferredProviders) {
    if (map[prov]) return `${prov.toUpperCase()}:${map[prov]}`;
  }
  const firstEntry = Object.entries(map)[0];
  return `${firstEntry[0].toUpperCase()}:${firstEntry[1]}`;
}

/**
 * Historical lookahead protection: filters signals strictly by `availableAt <= decisionTime`,
 * NOT merely `eventTime <= decisionTime`, preventing backfilled or revised records from leaking.
 */
export function filterAvailableSignals(
  signals: readonly CanonicalSignal[],
  decisionTimeRfc3339: string,
): CanonicalSignal[] {
  const decisionMs = Date.parse(Rfc3339UtcSchema.parse(decisionTimeRfc3339));
  return signals.filter((sig) => {
    const valid = CanonicalSignalSchema.parse(sig);
    return Date.parse(valid.availableAt) <= decisionMs;
  });
}

/**
 * Converts a canonical signal into a chart bridge marker:
 * - Uses `eventTime ?? observedAt` for display `time` (Unix epoch SECONDS via single time adapter).
 * - Preserves `availableAt`, `eventTime`, `instrumentId`, and research IDs so UI never conflates
 *   display time with data availability time.
 */
export function signalToChartMarker(signal: CanonicalSignal) {
  const s = CanonicalSignalSchema.parse(signal);
  const displayInstant = s.eventTime || s.observedAt;
  const time = rfc3339ToEpochSeconds(displayInstant);
  const defaultPos = s.direction === 'long' ? 'belowBar' : s.direction === 'short' ? 'aboveBar' : 'inBar';
  const defaultShape = s.direction === 'long' ? 'arrowUp' : s.direction === 'short' ? 'arrowDown' : 'circle';
  const defaultColor = s.direction === 'long' ? '#26a69a' : s.direction === 'short' ? '#ef5350' : '#2962ff';

  return {
    id: s.sourceEventId,
    instrumentId: s.instrumentId,
    time,
    eventTime: s.eventTime || s.observedAt,
    availableAt: s.availableAt,
    position: s.position || defaultPos,
    shape: s.shape || defaultShape,
    color: s.color || defaultColor,
    text: s.label || `${s.direction ? s.direction.toUpperCase() : 'SIGNAL'} (${Math.round(s.confidence.score * 100)}%)`,
    ...(s.strategyId ? { strategyId: s.strategyId } : {}),
    ...(s.backtestId ? { backtestId: s.backtestId } : {}),
    ...(s.datasetId ? { datasetId: s.datasetId } : {}),
  };
}
