// Signal application service: validate, transactionally persist (dedupe), then schedule alerts.
import type { SmartMoneySignal } from '../../../types/smart-money.ts';
import { normalizeSignal } from '../domain/signals.ts';
import type { AlertService } from './alerts.ts';
import type { Clock, Logger, Page, SignalFilters, SmartMoneyStore, UpsertResult } from './ports.ts';

export interface IngestResult {
  accepted: number;
  inserted: number;
  changed: number;
  skipped: number;
  alerts: number;
}

export class SignalsService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly alerts: AlertService;

  constructor({ store, clock, logger, alerts }: {
    store: SmartMoneyStore;
    clock: Clock;
    logger: Logger;
    alerts: AlertService;
  }) {
    this.store = store;
    this.clock = clock;
    this.logger = logger;
    this.alerts = alerts;
  }

  async ingest(tenantId: string, inputs: readonly unknown[]): Promise<IngestResult> {
    const accepted: SmartMoneySignal[] = [];
    let skipped = 0;
    for (const input of inputs) {
      try {
        accepted.push(normalizeSignal(input));
      } catch (error) {
        skipped += 1;
        this.logger.warn('smart_money_signal_rejected', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let inserted = 0;
    let changed = 0;
    const changedSignals = this.store.transaction(() => {
      const out: SmartMoneySignal[] = [];
      for (const signal of accepted) {
        const result: UpsertResult = this.store.upsertSignal(tenantId, signal, this.clock.nowMs());
        if (result.inserted) inserted += 1;
        if (result.changed) {
          changed += 1;
          out.push(signal);
        }
      }
      return out;
    });

    const alerts = await this.alerts.handleSignals(tenantId, changedSignals);
    return { accepted: accepted.length, inserted, changed, skipped, alerts };
  }

  list(tenantId: string, filters: SignalFilters): Page<SmartMoneySignal> {
    return this.store.listSignals(tenantId, filters);
  }

  listSince(tenantId: string, afterMs: number, limit: number): SmartMoneySignal[] {
    return this.store.listSignalsSince(tenantId, afterMs, limit);
  }
}
