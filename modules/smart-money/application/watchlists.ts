// Watchlist application service: durable per-tenant lists with pure validation rules.
import { normalizeWatchlist } from '../domain/watchlists.ts';
import type { Clock, SmartMoneyStore } from './ports.ts';

export class WatchlistsService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;

  constructor({ store, clock }: { store: SmartMoneyStore; clock: Clock }) {
    this.store = store;
    this.clock = clock;
  }

  save(tenantId: string, name: string, instrumentIds: readonly string[]): void {
    const normalized = normalizeWatchlist(name, instrumentIds, this.clock.nowIso());
    this.store.upsertWatchlist(
      tenantId,
      normalized.name,
      normalized.entries.map((entry) => entry.instrumentId),
      this.clock.nowMs(),
    );
  }

  list(tenantId: string): Array<{ name: string; instrumentIds: string[]; updatedAt: string }> {
    return this.store.listWatchlists(tenantId);
  }
}
