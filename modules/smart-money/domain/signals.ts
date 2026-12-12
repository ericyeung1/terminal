// Portable Smart Money domain: pure signal normalization, identity, and scoring.
// No server, database, session, scheduler, or UI imports are allowed in this layer.
import {
  SmartMoneySignalSchema,
  type SmartMoneySignal,
} from '../../../types/smart-money.ts';

/** Versioned calculation identity stored with every derived signal/ranking row. */
export const SMART_MONEY_ALGORITHM_VERSION = 't05a-smart-money-v1';

/** Extracts the venue segment from a canonical `<class>:<venue>:<id>` instrumentId. */
export function venueOfInstrumentId(instrumentId: string): string {
  const text = String(instrumentId || '').trim();
  const first = text.indexOf(':');
  const second = text.indexOf(':', first + 1);
  if (first <= 0 || second <= first + 1) return 'unknown';
  return text.slice(first + 1, second).toLowerCase();
}

/** Stable event identity: sourceEventId + venue (never bare symbol text). */
export function signalEventKey(signal: Pick<SmartMoneySignal, 'sourceEventId' | 'instrumentId'>): string {
  return `${venueOfInstrumentId(signal.instrumentId)}:${signal.sourceEventId}`;
}

/** Validates untrusted provider input against the frozen canonical contract. */
export function normalizeSignal(input: unknown): SmartMoneySignal {
  return SmartMoneySignalSchema.parse(input);
}

/**
 * Deterministic confidence/precision-aware signal score used for live ranking.
 * Recency decay is explicit and versioned so stored rankings always name their semantics.
 */
export function scoreSignal(
  signal: SmartMoneySignal,
  nowMs: number,
  { halfLifeMs = 6 * 60 * 60 * 1000 }: { halfLifeMs?: number } = {},
): number {
  const base = Number(signal.confidence?.score);
  if (!Number.isFinite(base)) return 0;
  const availableMs = Date.parse(signal.availableAt);
  const ageMs = Number.isFinite(availableMs) ? Math.max(0, nowMs - availableMs) : 0;
  const hl = halfLifeMs > 0 ? halfLifeMs : 1;
  const decay = Math.pow(0.5, ageMs / hl);
  return Math.max(0, Math.min(1, base * decay));
}

/** True when the signal was available by the decision instant (no lookahead). */
export function isSignalAvailableAt(signal: SmartMoneySignal, decisionMs: number): boolean {
  const availableMs = Date.parse(signal.availableAt);
  return Number.isFinite(availableMs) && availableMs <= decisionMs;
}
