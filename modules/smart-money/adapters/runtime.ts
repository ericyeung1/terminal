// Runtime adapters for injectable application ports.
import type { Clock, Logger, ProviderPullResult, Scheduler, SignalProvider } from '../application/ports.ts';

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }
  nowIso(): string {
    return new Date(this.nowMs()).toISOString().replace(/\.000Z$/, 'Z');
  }
}

export class IntervalScheduler implements Scheduler {
  every(ms: number, task: () => void | Promise<void>): () => void {
    const timer = setInterval(() => { void task(); }, Math.max(100, Math.floor(ms)));
    timer.unref?.();
    return () => clearInterval(timer);
  }
}

/** No-op provider used until T05b supplies the real StratLab/on-chain feed. */
export class NullSignalProvider implements SignalProvider {
  readonly sourceId = 'smart-money-null';
  async pull(): Promise<ProviderPullResult> {
    const now = new Date().toISOString().replace(/\.000Z$/, 'Z');
    return { signals: [], wallets: [], observedAt: now, availableAt: now };
  }
}

export function asDomainLogger(logger: Logger): Logger {
  return logger;
}
