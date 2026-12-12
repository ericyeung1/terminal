// T04 Smart Money contracts (frozen surface for the temporary read-only StratLab adapter).
// Timestamps are RFC3339 UTC on the wire; chart epoch-second conversion happens via the single
// time adapter. Signals always carry `availableAt` (availability) separately from `eventTime`
// (display), and positioning/confidence is explicitly labelled as inferred where applicable.
import { z } from 'zod';
import {
  CanonicalSignalSchema,
  Rfc3339UtcSchema,
  SAFE_INSTRUMENT_ID_RE,
  SignalConfidenceSchema,
} from './contracts.ts';

export const SMART_MONEY_VIEWS = ['wallets', 'signals', 'flow', 'ranking'] as const;
export type SmartMoneyView = (typeof SMART_MONEY_VIEWS)[number];

export const SMART_MONEY_METRICS = [
  'net_flow_usd',
  'open_interest',
  'funding_rate',
  'long_short_ratio',
  'put_call_ratio',
  'perp_basis',
] as const;

export const SMART_MONEY_WINDOWS = ['5m', '15m', '1h', '4h', '1d', '1w'] as const;

export const SAFE_WALLET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
export const SAFE_VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const SmartMoneySourceStatusSchema = z.enum(['ok', 'degraded', 'stale', 'unavailable']);
export type SmartMoneySourceStatus = z.infer<typeof SmartMoneySourceStatusSchema>;

export const SmartMoneySourceSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(120),
  status: SmartMoneySourceStatusSchema,
  /** When the returned snapshot is valid as of (RFC3339 UTC). */
  asOf: Rfc3339UtcSchema,
  /** When the Terminal adapter fetched/served it (RFC3339 UTC). */
  fetchedAt: Rfc3339UtcSchema,
  stale: z.boolean(),
  latencyMs: z.number().int().nonnegative().optional(),
  /** Human-readable degraded/unavailable reason; never contains secrets. */
  reason: z.string().trim().max(240).optional(),
});

export const SmartMoneyFiltersSchema = z.object({
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE).optional(),
  window: z.enum(SMART_MONEY_WINDOWS).optional(),
  direction: z.enum(['long', 'short', 'neutral']).optional(),
  metric: z.enum(SMART_MONEY_METRICS).optional(),
  minScore: z.number().min(0).max(1).optional(),
  pinnedOnly: z.boolean().optional(),
  savedViewId: z.string().regex(SAFE_VIEW_ID_RE).optional(),
});

export const SmartMoneySavedViewSchema = z.object({
  id: z.string().regex(SAFE_VIEW_ID_RE),
  name: z.string().trim().min(1).max(80),
  view: z.enum(SMART_MONEY_VIEWS),
  filters: SmartMoneyFiltersSchema.default({}),
});

export const SmartMoneyPreferencesSchema = z.object({
  pinnedWallets: z.array(z.string().regex(SAFE_WALLET_ID_RE)).max(100).default([]),
  savedViews: z.array(SmartMoneySavedViewSchema).max(50).default([]),
  alertPreferences: z
    .object({
      enabled: z.boolean(),
      minScore: z.number().min(0).max(1).optional(),
      channels: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
    })
    .optional(),
});

export const SmartMoneyPaginationSchema = z.object({
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export const SmartMoneyWalletSchema = z.object({
  sourceEventId: z.string().trim().min(1).max(128),
  walletId: z.string().regex(SAFE_WALLET_ID_RE),
  label: z.string().trim().max(80).optional(),
  chain: z.string().trim().max(32).optional(),
  address: z.string().trim().max(128).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default([]),
  pinned: z.boolean().optional(),
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE).optional(),
  equityUsd: z.number().finite().optional(),
  pnl24hUsd: z.number().finite().optional(),
  netFlowUsd: z.number().finite().optional(),
  winRate: z.number().min(0).max(1).optional(),
  lastActivityAt: Rfc3339UtcSchema.optional(),
  observedAt: Rfc3339UtcSchema,
  availableAt: Rfc3339UtcSchema,
  /** Optional inferred read on the wallet's stance (never a certainty claim). */
  positioning: z
    .object({
      label: z.string().trim().min(1).max(80),
      confidence: SignalConfidenceSchema,
    })
    .optional(),
});

export const SmartMoneySignalSchema = CanonicalSignalSchema.extend({
  category: z
    .enum(['wallet_activity', 'options_flow', 'derivatives', 'onchain_transfer', 'liquidity'])
    .optional(),
});

export const SmartMoneyFlowMetricSchema = z.object({
  sourceEventId: z.string().trim().min(1).max(128),
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE),
  observedAt: Rfc3339UtcSchema,
  availableAt: Rfc3339UtcSchema,
  eventTime: Rfc3339UtcSchema.optional(),
  metric: z.enum(SMART_MONEY_METRICS),
  value: z.number().finite(),
  unit: z.string().trim().min(1).max(16),
  window: z.enum(SMART_MONEY_WINDOWS),
  changePct: z.number().finite().optional(),
  confidence: SignalConfidenceSchema,
});

export const SmartMoneyRankingEntrySchema = z.object({
  rank: z.number().int().positive(),
  instrumentId: z.string().regex(SAFE_INSTRUMENT_ID_RE),
  displaySymbol: z.string().trim().min(1).max(48).optional(),
  score: z.number().finite(),
  scoreSemantics: z.enum(['calibrated_probability', 'heuristic_score', 'inferred_positioning']),
  netFlowUsd: z.number().finite().optional(),
  changePct: z.number().finite().optional(),
  observedAt: Rfc3339UtcSchema,
  availableAt: Rfc3339UtcSchema,
  sourceEventId: z.string().trim().min(1).max(128),
});

export const SmartMoneyEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  view: z.enum(SMART_MONEY_VIEWS),
  source: SmartMoneySourceSchema,
  filters: SmartMoneyFiltersSchema,
  pagination: SmartMoneyPaginationSchema,
  preferences: SmartMoneyPreferencesSchema.optional(),
  wallets: z.array(SmartMoneyWalletSchema).max(100).optional(),
  signals: z.array(SmartMoneySignalSchema).max(100).optional(),
  flow: z.array(SmartMoneyFlowMetricSchema).max(100).optional(),
  ranking: z.array(SmartMoneyRankingEntrySchema).max(100).optional(),
  warnings: z.array(z.string().trim().max(240)).max(8).default([]),
});

export type SmartMoneySource = z.infer<typeof SmartMoneySourceSchema>;
export type SmartMoneyFilters = z.infer<typeof SmartMoneyFiltersSchema>;
export type SmartMoneySavedView = z.infer<typeof SmartMoneySavedViewSchema>;
export type SmartMoneyPreferences = z.infer<typeof SmartMoneyPreferencesSchema>;
export type SmartMoneyPagination = z.infer<typeof SmartMoneyPaginationSchema>;
export type SmartMoneyWallet = z.infer<typeof SmartMoneyWalletSchema>;
export type SmartMoneySignal = z.infer<typeof SmartMoneySignalSchema>;
export type SmartMoneyFlowMetric = z.infer<typeof SmartMoneyFlowMetricSchema>;
export type SmartMoneyRankingEntry = z.infer<typeof SmartMoneyRankingEntrySchema>;
export type SmartMoneyEnvelope = z.infer<typeof SmartMoneyEnvelopeSchema>;
