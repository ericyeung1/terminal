// Application composition root: wires DI ports to concrete services for the module.
import { SMART_MONEY_ALGORITHM_VERSION } from '../domain/signals.ts';
import { AlertService } from './alerts.ts';
import type { AlertDispatcher, Clock, Logger, SignalProvider, SmartMoneyStore } from './ports.ts';
import { RankingService } from './ranking.ts';
import { SignalsService } from './signals.ts';
import { SnapshotService } from './snapshots.ts';
import { WalletsService } from './wallets.ts';
import { WatchlistsService } from './watchlists.ts';

export class SmartMoneyApplication {
  readonly signals: SignalsService;
  readonly wallets: WalletsService;
  readonly ranking: RankingService;
  readonly watchlists: WatchlistsService;
  readonly alerts: AlertService;
  readonly snapshots: SnapshotService;

  constructor({
    store,
    clock,
    logger,
    dispatcher = null,
    provider = null,
    algorithmVersion = SMART_MONEY_ALGORITHM_VERSION,
  }: {
    store: SmartMoneyStore;
    clock: Clock;
    logger: Logger;
    dispatcher?: AlertDispatcher | null;
    provider?: SignalProvider | null;
    algorithmVersion?: string;
  }) {
    this.alerts = new AlertService({ store, clock, logger, dispatcher });
    this.signals = new SignalsService({ store, clock, logger, alerts: this.alerts });
    this.wallets = new WalletsService({ store, clock, logger });
    this.ranking = new RankingService({ store, clock });
    this.watchlists = new WatchlistsService({ store, clock });
    this.snapshots = new SnapshotService({ store, clock, logger, algorithmVersion });
    void provider;
  }
}
