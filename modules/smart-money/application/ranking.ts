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
  }: { limit?: number; minScore?: number; lookbackMs?: number } = {}): SmartMoneyRankingEntry[] {
    const nowMs = this.clock.nowMs();
    const signals = this.store.listSignalsSince(tenantId, nowMs - lookbackMs, 1000);
    return computeLiveRanking(signals, { nowMs, minScore, limit });
  }
}
