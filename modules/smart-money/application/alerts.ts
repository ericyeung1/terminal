// Alert orchestration: transactional idempotency before any external delivery attempt.
import type { SmartMoneySignal } from '../../../types/smart-money.ts';
import { planAlerts, type SmartMoneyAlertRule } from '../domain/alerts.ts';
import type { AlertDispatcher, Clock, Logger, SmartMoneyStore } from './ports.ts';

export class AlertService {
  private readonly store: SmartMoneyStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly dispatcher: AlertDispatcher | null;
  private readonly rules: readonly SmartMoneyAlertRule[] | undefined;

  constructor({
    store,
    clock,
    logger,
    dispatcher = null,
    rules,
  }: {
    store: SmartMoneyStore;
    clock: Clock;
    logger: Logger;
    dispatcher?: AlertDispatcher | null;
    rules?: readonly SmartMoneyAlertRule[];
  }) {
    this.store = store;
    this.clock = clock;
    this.logger = logger;
    this.dispatcher = dispatcher;
    this.rules = rules;
  }

  async handleSignals(tenantId: string, signals: readonly SmartMoneySignal[]): Promise<number> {
    let enqueued = 0;
    for (const signal of signals) {
      const candidates = planAlerts(tenantId, signal, this.rules);
      for (const candidate of candidates) {
        const nowMs = this.clock.nowMs();
        const { inserted } = this.store.recordAlertDelivery(
          {
            tenantId,
            idempotencyKey: candidate.idempotencyKey,
            alertId: candidate.ruleId,
            channel: candidate.channel,
            payload: candidate.payload as unknown as Record<string, unknown>,
            availableAt: candidate.availableAt,
          },
          nowMs,
        );
        if (!inserted) continue;
        enqueued += 1;
        if (!this.dispatcher) continue;
        try {
          await this.dispatcher.deliver(candidate);
          this.store.markAlertDelivered(tenantId, candidate.idempotencyKey, this.clock.nowMs());
        } catch (error) {
          this.logger.warn('smart_money_alert_delivery_failed', {
            tenantId,
            ruleId: candidate.ruleId,
            channel: candidate.channel,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return enqueued;
  }
}
