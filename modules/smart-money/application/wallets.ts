// Wallet application service: contract validation + scoped transactional upsert.
import { SmartMoneyWalletSchema, type SmartMoneyWallet } from '../../../types/smart-money.ts';
import type { Clock, Logger, Page, SmartMoneyStore, WalletFilters } from './ports.ts';

export class WalletsService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor({ store, clock, logger }: { store: SmartMoneyStore; clock: Clock; logger: Logger }) {
    this.store = store;
    this.clock = clock;
    this.logger = logger;
  }

  ingest(tenantId: string, inputs: readonly unknown[]): { accepted: number; inserted: number; changed: number; skipped: number } {
    const accepted: SmartMoneyWallet[] = [];
    let skipped = 0;
    for (const input of inputs) {
      try {
        accepted.push(SmartMoneyWalletSchema.parse(input));
      } catch (error) {
        skipped += 1;
        this.logger.warn('smart_money_wallet_rejected', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    let inserted = 0;
    let changed = 0;
    this.store.transaction(() => {
      for (const wallet of accepted) {
        const result = this.store.upsertWallet(tenantId, wallet, this.clock.nowMs());
        if (result.inserted) inserted += 1;
        if (result.changed) changed += 1;
      }
    });
    return { accepted: accepted.length, inserted, changed, skipped };
  }

  list(tenantId: string, filters: WalletFilters): Page<SmartMoneyWallet> {
    return this.store.listWallets(tenantId, filters);
  }
}
