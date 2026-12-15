// Live ranking application service: reads durable signals and applies the pure ranking rule.
import type { SmartMoneyRankingEntry } from '../../../types/smart-money.ts';
import { computeLiveRanking } from '../domain/ranking.ts';
import type { Clock, SmartMoneyStore } from './ports.ts';

export class RankingService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;

  constructor({ store, clock }: { store: SmartMoneyStore; clock: Clock }) {
    this.store = store;
    this.clock = clock;
  }

  live(tenantId: string, {
    limit = 25,
    minScore = 0,
    lookbackMs = 7 * 24 * 60 * 60 * 1000,
    asOfMs,
  }: { limit?: number; minScore?: number; lookbackMs?: number; asOfMs?: number } = {}): SmartMoneyRankingEntry[] {
    const refMs = Number.isFinite(asOfMs) ? (asOfMs as number) : this.clock.nowMs();
    const signals = Number.isFinite(asOfMs)
      ? this.store.listSignalsForSnapshot(tenantId, {
          decisionTimeMs: refMs,
          fromMs: refMs - lookbackMs,
          toMs: refMs,
          limit: 1000,
        })
      : this.store.listSignalsSince(tenantId, refMs - lookbackMs, 1000);
    return computeLiveRanking(signals, { nowMs: refMs, minScore, limit });
  }
}
