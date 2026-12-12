// Portable live-ranking calculation. Pure functions only; callers inject the clock instant.
import type { SmartMoneyRankingEntry, SmartMoneySignal } from '../../../types/smart-money.ts';
import { scoreSignal, SMART_MONEY_ALGORITHM_VERSION } from './signals.ts';

export const RANKING_ALGORITHM_VERSION = `${SMART_MONEY_ALGORITHM_VERSION}:ranking`;

export function computeLiveRanking(
  signals: readonly SmartMoneySignal[],
  {
    nowMs,
    halfLifeMs = 6 * 60 * 60 * 1000,
    minScore = 0,
    limit = 25,
  }: { nowMs: number; halfLifeMs?: number; minScore?: number; limit?: number },
): SmartMoneyRankingEntry[] {
  const grouped = new Map<string, { signal: SmartMoneySignal; score: number; count: number }>();
  for (const signal of signals) {
    const availableMs = Date.parse(signal.availableAt);
    if (!Number.isFinite(availableMs) || availableMs > nowMs) continue;
    const score = scoreSignal(signal, nowMs, { halfLifeMs });
    if (score < minScore) continue;
    const current = grouped.get(signal.instrumentId);
    if (!current) {
      grouped.set(signal.instrumentId, { signal, score, count: 1 });
    } else {
      current.count += 1;
      if (score > current.score || (score === current.score && signal.availableAt > current.signal.availableAt)) {
        current.signal = signal;
        current.score = score;
      }
    }
  }

  return [...grouped.values()]
    .sort((a, b) => b.score - a.score || a.signal.instrumentId.localeCompare(b.signal.instrumentId))
    .slice(0, Math.max(0, limit))
    .map((entry, index) => ({
      rank: index + 1,
      instrumentId: entry.signal.instrumentId,
      displaySymbol: entry.signal.instrumentId.split(':').pop() || undefined,
      score: Number(entry.score.toFixed(6)),
      scoreSemantics: 'heuristic_score',
      changePct: undefined,
      observedAt: entry.signal.observedAt,
      availableAt: entry.signal.availableAt,
      sourceEventId: entry.signal.sourceEventId,
    }));
}
