// Portable alert planning and idempotency-key construction. No delivery side effects here.
import type { SmartMoneySignal } from '../../../types/smart-money.ts';
import { venueOfInstrumentId } from './signals.ts';

export type SmartMoneyAlertChannel = 'in_app' | 'webhook' | 'email';

export interface SmartMoneyAlertRule {
  id: string;
  channel: SmartMoneyAlertChannel;
  minConfidence: number;
  directions?: Array<'long' | 'short' | 'neutral'>;
}

export interface SmartMoneyAlertCandidate {
  tenantId: string;
  ruleId: string;
  channel: SmartMoneyAlertChannel;
  sourceEventId: string;
  venue: string;
  instrumentId: string;
  idempotencyKey: string;
  availableAt: string;
  payload: {
    title: string;
    body: string;
    direction: string | null;
    confidence: number;
    semantics: string;
  };
}

export const DEFAULT_ALERT_RULES: readonly SmartMoneyAlertRule[] = Object.freeze([
  { id: 'high-confidence-directional', channel: 'in_app', minConfidence: 0.7, directions: ['long', 'short'] },
]);

/** Deterministic key: same tenant + event + rule + channel can only ever deliver once. */
export function alertIdempotencyKey(
  tenantId: string,
  signal: Pick<SmartMoneySignal, 'sourceEventId' | 'instrumentId'>,
  rule: Pick<SmartMoneyAlertRule, 'id' | 'channel'>,
): string {
  const venue = venueOfInstrumentId(signal.instrumentId);
  return `${tenantId}|${rule.channel}|${rule.id}|${venue}|${signal.sourceEventId}`;
}

/** Pure rule evaluation; returns candidates only (delivery/idempotency belongs to the application layer). */
export function planAlerts(
  tenantId: string,
  signal: SmartMoneySignal,
  rules: readonly SmartMoneyAlertRule[] = DEFAULT_ALERT_RULES,
): SmartMoneyAlertCandidate[] {
  const confidence = Number(signal.confidence?.score ?? 0);
  const direction = signal.direction ?? null;
  const out: SmartMoneyAlertCandidate[] = [];
  for (const rule of rules) {
    if (confidence < rule.minConfidence) continue;
    if (rule.directions && direction && !rule.directions.includes(direction)) continue;
    if (rule.directions && !direction) continue;
    out.push({
      tenantId,
      ruleId: rule.id,
      channel: rule.channel,
      sourceEventId: signal.sourceEventId,
      venue: venueOfInstrumentId(signal.instrumentId),
      instrumentId: signal.instrumentId,
      idempotencyKey: alertIdempotencyKey(tenantId, signal, rule),
      availableAt: signal.availableAt,
      payload: {
        title: signal.label || `${direction ? direction.toUpperCase() : 'SIGNAL'} ${signal.instrumentId}`,
        body: `${signal.instrumentId} · ${Math.round(confidence * 100)}% ${signal.confidence.semantics}`,
        direction,
        confidence,
        semantics: signal.confidence.semantics,
      },
    });
  }
  return out;
}
