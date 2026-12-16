// Point-in-time historical exchange replay engine for Smart Money (Bar Replay).
// Pulls real historical derivatives & on-chain metrics from public exchange APIs
// (Hyperliquid fundingHistory + candleSnapshot, OKX open-interest + top-trader L/S ratio,
// and DefiLlama historicalChainTvl) with strict <= asOfMs no-lookahead filtering.
import {
  SmartMoneyFlowMetricSchema,
  SmartMoneySignalSchema,
  type SmartMoneyFlowMetric,
  type SmartMoneySignal,
} from '../../../types/smart-money.ts';
import type { Logger } from '../application/ports.ts';

const FETCH_TIMEOUT_MS = 6000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const OKX_MAX_AGE_MS = 45 * DAY_MS;
const HL_HOURLY_MAX_AGE_MS = 180 * DAY_MS;
const SNAPSHOT_CACHE_TTL_MS = 10 * 60_000;
const SNAPSHOT_CACHE_MAX = 64;
const TVL_CACHE_TTL_MS = 15 * 60_000;

const DEFAULT_REPLAY_COINS = [
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'SUI', 'AVAX', 'ARB', 'LINK',
] as const;

const DEFILLAMA_REPLAY_CHAINS: ReadonlyArray<{ chain: string; symbol: string; instrumentId: string }> = [
  { chain: 'Ethereum', symbol: 'ETH', instrumentId: 'perp:binancef:ETHUSDT' },
  { chain: 'Solana', symbol: 'SOL', instrumentId: 'perp:binancef:SOLUSDT' },
  { chain: 'Arbitrum', symbol: 'ARB', instrumentId: 'perp:binancef:ARBUSDT' },
  { chain: 'Base', symbol: 'ETH', instrumentId: 'perp:binancef:ETHUSDT' },
  { chain: 'Sui', symbol: 'SUI', instrumentId: 'perp:binancef:SUIUSDT' },
  { chain: 'BSC', symbol: 'BNB', instrumentId: 'perp:binancef:BNBUSDT' },
];

const SAFE_COIN_RE = /^[A-Z0-9]{2,12}$/;

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, Number(n.toFixed(3))));
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** Extracts a safe base crypto coin (e.g. BTC, SOL, PEPE) from an instrumentId or chartSymbol. */
export function extractReplayCoin(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let token = raw.trim().toUpperCase();
  if (!token) return null;
  // Strip canonical prefix (perp:binancef:BTCUSDT) or provider prefix (BINANCE:BTCUSDT)
  const lastColon = token.lastIndexOf(':');
  if (lastColon >= 0) token = token.slice(lastColon + 1);
  token = token.replace(/^US\./, '').replace(/^1000(?=[A-Z]{2,})/, '');
  token = token.replace(/[-/]?(USDT|USDC|USD|PERP|SWAP)$/i, '');
  if (!SAFE_COIN_RE.test(token)) return null;
  return token;
}

/** Extracts a crypto coin symbol for derivatives series (returns null for equities like YAHOO:NVDA). */
export function extractSeriesCoin(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  const isEquityPrefix = /^(YAHOO|MOOMOO|TWELVE|EQ):|^US\./.test(upper);
  const hasCryptoQuote = /[-/]?(USDT|USDC|USD|PERP|SWAP)$/.test(upper);
  if (isEquityPrefix && !hasCryptoQuote) return null;
  return extractReplayCoin(upper);
}

async function fetchJson<T>(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Wickline-Terminal/1.0',
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface HistoricalReplaySnapshot {
  asOfMs: number;
  signals: SmartMoneySignal[];
  flow: SmartMoneyFlowMetric[];
  warnings: string[];
  activeSources: string[];
}

export interface SmartMoneySeriesPoint {
  /** UTC timestamp in seconds. */
  time: number;
  fundingRate: number | null;
  fundingApr: number | null;
  basisBps: number | null;
  oiUsd: number | null;
  oiChangePct: number | null;
  topTraderRatio: number | null;
  smBias: number;
}

export interface SmartMoneySeriesResult {
  coin: string | null;
  supported: boolean;
  sources: string[];
  fromSec: number;
  toSec: number;
  points: SmartMoneySeriesPoint[];
}

interface HlFundingRow {
  coin?: string;
  fundingRate?: string;
  premium?: string;
  time?: number;
}

interface HlCandleRow {
  t?: number;
  T?: number;
  o?: string;
  h?: string;
  l?: string;
  c?: string;
  v?: string;
  n?: number;
}

interface OkxResponse {
  code?: string;
  data?: Array<string[]>;
}

interface DefiLlamaPoint {
  date?: number;
  tvl?: number;
}

export class HistoricalExchangeReplayProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger | null;
  private readonly snapshotCache = new Map<string, { expiresAt: number; data: HistoricalReplaySnapshot }>();
  private readonly inflight = new Map<string, Promise<HistoricalReplaySnapshot>>();
  private readonly seriesCache = new Map<string, { expiresAt: number; data: SmartMoneySeriesResult }>();
  private readonly seriesInflight = new Map<string, Promise<SmartMoneySeriesResult>>();
  private readonly tvlCache = new Map<string, { expiresAt: number; points: Array<{ ms: number; tvl: number }> }>();

  constructor({
    fetchImpl = fetch,
    logger = null,
  }: {
    fetchImpl?: typeof fetch;
    logger?: Logger | null;
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.logger = logger;
  }

  async pullAt(
    asOfMs: number,
    options: { instrumentId?: string; chartSymbol?: string } = {},
  ): Promise<HistoricalReplaySnapshot> {
    const nowMs = Date.now();
    const clampedAsOfMs = Math.min(Math.floor(asOfMs), nowMs);
    const hourBucketMs = Math.floor(clampedAsOfMs / HOUR_MS) * HOUR_MS;
    const extraCoins: string[] = [];
    const fromInst = extractReplayCoin(options.instrumentId);
    const fromChart = extractReplayCoin(options.chartSymbol);
    if (fromInst) extraCoins.push(fromInst);
    if (fromChart && !extraCoins.includes(fromChart)) extraCoins.push(fromChart);

    const coins = fromInst
      ? [fromInst]
      : [...new Set([...extraCoins, ...DEFAULT_REPLAY_COINS])].slice(0, 11);

    const cacheKey = `${hourBucketMs}|${coins.join(',')}`;
    const cached = this.snapshotCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return this.filterStrictAsOf(cached.data, clampedAsOfMs);
    }

    const existing = this.inflight.get(cacheKey);
    if (existing) {
      const result = await existing;
      return this.filterStrictAsOf(result, clampedAsOfMs);
    }

    const promise = this.fetchSnapshot(clampedAsOfMs, coins, fromInst || fromChart || null)
      .then((snap) => {
        this.snapshotCache.set(cacheKey, { expiresAt: Date.now() + SNAPSHOT_CACHE_TTL_MS, data: snap });
        if (this.snapshotCache.size > SNAPSHOT_CACHE_MAX) {
          const oldest = this.snapshotCache.keys().next().value;
          if (oldest) this.snapshotCache.delete(oldest);
        }
        return snap;
      })
      .finally(() => {
        this.inflight.delete(cacheKey);
      });

    this.inflight.set(cacheKey, promise);
    const result = await promise;
    return this.filterStrictAsOf(result, clampedAsOfMs);
  }

  private filterStrictAsOf(snap: HistoricalReplaySnapshot, asOfMs: number): HistoricalReplaySnapshot {
    return {
      asOfMs,
      signals: snap.signals.filter((s) => {
        const ms = Date.parse(s.availableAt);
        return Number.isFinite(ms) && ms <= asOfMs;
      }),
      flow: snap.flow.filter((f) => {
        const ms = Date.parse(f.availableAt);
        return Number.isFinite(ms) && ms <= asOfMs;
      }),
      warnings: [...snap.warnings],
      activeSources: [...snap.activeSources],
    };
  }

  private async fetchSnapshot(
    asOfMs: number,
    coins: string[],
    focusCoin: string | null,
  ): Promise<HistoricalReplaySnapshot> {
    const signals: SmartMoneySignal[] = [];
    const flow: SmartMoneyFlowMetric[] = [];
    const warnings: string[] = [];
    const activeSources = new Set<string>();
    const ageMs = Math.max(0, Date.now() - asOfMs);
    const useOkx = ageMs <= OKX_MAX_AGE_MS;

    // 1. Exchange derivatives history per coin (Hyperliquid + OKX) in parallel
    const coinTasks = coins.map(async (coin) => {
      const isFocus = focusCoin === coin;
      const result = await this.pullCoinAt(coin, asOfMs, { useOkx, ageMs, includeHistoryTrail: isFocus });
      for (const s of result.signals) signals.push(s);
      for (const f of result.flow) flow.push(f);
      for (const src of result.sources) activeSources.add(src);
    });

    // 2. DefiLlama historical chain TVL (cached full daily history per chain)
    const tvlTask = this.pullDefiLlamaAt(asOfMs, coins).then((res) => {
      for (const s of res.signals) signals.push(s);
      for (const f of res.flow) flow.push(f);
      if (res.ok) activeSources.add('defillama');
    });

    await Promise.allSettled([...coinTasks, tvlTask]);

    if (signals.length === 0 && flow.length === 0) {
      warnings.push('No historical exchange signals found for the selected replay timestamp.');
      this.logger?.warn('smart_money_replay_empty', { asOfMs, coins });
    }

    signals.sort((a, b) => Date.parse(b.availableAt) - Date.parse(a.availableAt));

    return {
      asOfMs,
      signals,
      flow,
      warnings,
      activeSources: [...activeSources],
    };
  }

  private async pullCoinAt(
    coin: string,
    asOfMs: number,
    opts: { useOkx: boolean; ageMs: number; includeHistoryTrail: boolean },
  ): Promise<{ signals: SmartMoneySignal[]; flow: SmartMoneyFlowMetric[]; sources: string[] }> {
    const signals: SmartMoneySignal[] = [];
    const flow: SmartMoneyFlowMetric[] = [];
    const sources: string[] = [];
    const instrumentId = `perp:binancef:${coin}USDT`;
    const lookbackStart = asOfMs - DAY_MS;
    const useHourlyCandles = opts.ageMs <= HL_HOURLY_MAX_AGE_MS;
    const candleInterval = useHourlyCandles ? '1h' : '1d';
    const candleStart = useHourlyCandles ? asOfMs - 26 * HOUR_MS : asOfMs - 7 * DAY_MS;

    const hlFundingPromise = fetchJson<HlFundingRow[]>(this.fetchImpl, 'https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'fundingHistory',
        coin,
        startTime: lookbackStart,
        endTime: asOfMs,
      }),
    });

    const hlCandlesPromise = fetchJson<HlCandleRow[]>(this.fetchImpl, 'https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'candleSnapshot',
        req: { coin, interval: candleInterval, startTime: candleStart, endTime: asOfMs },
      }),
    });

    const okxInst = `${coin}-USDT-SWAP`;
    const okxOiPromise = opts.useOkx
      ? fetchJson<OkxResponse>(
          this.fetchImpl,
          `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(okxInst)}&period=1H&end=${asOfMs}&limit=24`,
        )
      : Promise.resolve(null);

    const okxLsPromise = opts.useOkx
      ? fetchJson<OkxResponse>(
          this.fetchImpl,
          `https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio-contract-top-trader?instId=${encodeURIComponent(okxInst)}&period=1H&end=${asOfMs}&limit=24`,
        )
      : Promise.resolve(null);

    const [rawFunding, rawCandles, rawOi, rawLs] = await Promise.all([
      hlFundingPromise,
      hlCandlesPromise,
      okxOiPromise,
      okxLsPromise,
    ]);

    // Filter all exchange rows strictly <= asOfMs (zero lookahead)
    const fundingRows = (Array.isArray(rawFunding) ? rawFunding : [])
      .map((r) => ({
        time: Number(r.time),
        fundingRate: Number(r.fundingRate),
        premium: Number(r.premium),
      }))
      .filter((r) => Number.isFinite(r.time) && r.time <= asOfMs && Number.isFinite(r.fundingRate))
      .sort((a, b) => a.time - b.time);

    const candleRows = (Array.isArray(rawCandles) ? rawCandles : [])
      .map((c) => ({
        openMs: Number(c.t),
        closeMs: Number(c.T),
        open: Number(c.o),
        close: Number(c.c),
        vol: Number(c.v),
      }))
      .filter((c) => Number.isFinite(c.closeMs) && c.closeMs <= asOfMs && Number.isFinite(c.close) && c.close > 0)
      .sort((a, b) => a.closeMs - b.closeMs);

    const oiRows = (rawOi?.code === '0' && Array.isArray(rawOi.data) ? rawOi.data : [])
      .map((row) => ({
        time: Number(row[0]),
        oiUsd: Number(row[3] ?? row[2] ?? 0),
      }))
      .filter((r) => Number.isFinite(r.time) && r.time <= asOfMs && Number.isFinite(r.oiUsd) && r.oiUsd > 0)
      .sort((a, b) => a.time - b.time);

    const lsRows = (rawLs?.code === '0' && Array.isArray(rawLs.data) ? rawLs.data : [])
      .map((row) => ({
        time: Number(row[0]),
        ratio: Number(row[1]),
      }))
      .filter((r) => Number.isFinite(r.time) && r.time <= asOfMs && Number.isFinite(r.ratio) && r.ratio > 0)
      .sort((a, b) => a.time - b.time);

    if (fundingRows.length > 0 || candleRows.length > 0) sources.push('hyperliquid');
    if (oiRows.length > 0 || lsRows.length > 0) sources.push('okx');

    if (fundingRows.length === 0 && candleRows.length === 0 && oiRows.length === 0 && lsRows.length === 0) {
      return { signals, flow, sources };
    }

    const latestFunding = fundingRows[fundingRows.length - 1] ?? null;
    const latestCandle = candleRows[candleRows.length - 1] ?? null;
    const firstCandle = candleRows[0] ?? null;
    const latestOi = oiRows[oiRows.length - 1] ?? null;
    const firstOi = oiRows[0] ?? null;
    const latestLs = lsRows[lsRows.length - 1] ?? null;
    const earlierLs = lsRows.length >= 6 ? lsRows[lsRows.length - 6] : lsRows[0] ?? null;

    const signalTimeMs = Math.max(
      latestFunding?.time ?? 0,
      latestCandle?.closeMs ?? 0,
      latestOi?.time ?? 0,
      latestLs?.time ?? 0,
    );
    const signalIso = isoOf(signalTimeMs > 0 ? signalTimeMs : asOfMs);

    const fundingRate = latestFunding?.fundingRate ?? 0;
    const fundingAprPct = fundingRate * 24 * 365 * 100;
    const basisBps = Number.isFinite(latestFunding?.premium) ? (latestFunding!.premium * 10000) : 0;
    const change24hPct = latestCandle && firstCandle && firstCandle.open > 0
      ? ((latestCandle.close - firstCandle.open) / firstCandle.open) * 100
      : 0;
    const dayVlmUsd = candleRows.reduce((sum, c) => sum + (Number.isFinite(c.vol) ? c.vol * c.close : 0), 0);
    const oiChangePct = latestOi && firstOi && firstOi.oiUsd > 0
      ? ((latestOi.oiUsd - firstOi.oiUsd) / firstOi.oiUsd) * 100
      : 0;
    const topLsRatio = latestLs?.ratio ?? null;
    const lsDeltaPct = latestLs && earlierLs && earlierLs.ratio > 0
      ? ((latestLs.ratio - earlierLs.ratio) / earlierLs.ratio) * 100
      : 0;

    // Emit point-in-time historical flow metrics
    if (latestFunding) {
      const fIso = isoOf(latestFunding.time);
      const fundMetric = SmartMoneyFlowMetricSchema.safeParse({
        sourceEventId: `replay-hl-fund-${coin}-${Math.floor(latestFunding.time / HOUR_MS)}`,
        instrumentId,
        observedAt: fIso,
        availableAt: fIso,
        eventTime: fIso,
        metric: 'funding_rate',
        value: Number(fundingRate.toFixed(6)),
        unit: 'rate_1h',
        window: '1h',
        changePct: Number(fundingAprPct.toFixed(2)),
        confidence: { score: 0.9, semantics: 'inferred_positioning' },
      });
      if (fundMetric.success) flow.push(fundMetric.data);

      if (Number.isFinite(latestFunding.premium)) {
        const basisMetric = SmartMoneyFlowMetricSchema.safeParse({
          sourceEventId: `replay-hl-basis-${coin}-${Math.floor(latestFunding.time / HOUR_MS)}`,
          instrumentId,
          observedAt: fIso,
          availableAt: fIso,
          eventTime: fIso,
          metric: 'perp_basis',
          value: Number(basisBps.toFixed(2)),
          unit: 'bps',
          window: '1h',
          confidence: { score: 0.85, semantics: 'inferred_positioning' },
        });
        if (basisMetric.success) flow.push(basisMetric.data);
      }
    }

    if (latestOi) {
      const oiIso = isoOf(latestOi.time);
      const oiMetric = SmartMoneyFlowMetricSchema.safeParse({
        sourceEventId: `replay-okx-oi-${coin}-${Math.floor(latestOi.time / HOUR_MS)}`,
        instrumentId,
        observedAt: oiIso,
        availableAt: oiIso,
        eventTime: oiIso,
        metric: 'open_interest',
        value: Math.round(latestOi.oiUsd),
        unit: 'usd',
        window: '1d',
        changePct: Number(oiChangePct.toFixed(2)),
        confidence: { score: 0.88, semantics: 'inferred_positioning' },
      });
      if (oiMetric.success) flow.push(oiMetric.data);
    }

    if (latestLs) {
      const lsIso = isoOf(latestLs.time);
      const lsMetric = SmartMoneyFlowMetricSchema.safeParse({
        sourceEventId: `replay-okx-ls-${coin}-${Math.floor(latestLs.time / HOUR_MS)}`,
        instrumentId,
        observedAt: lsIso,
        availableAt: lsIso,
        eventTime: lsIso,
        metric: 'long_short_ratio',
        value: Number(latestLs.ratio.toFixed(3)),
        unit: 'ratio',
        window: '6h',
        changePct: Number(lsDeltaPct.toFixed(2)),
        confidence: { score: 0.9, semantics: 'inferred_positioning' },
      });
      if (lsMetric.success) flow.push(lsMetric.data);
    }

    // Synthesize point-in-time Smart Money signal only when a real directional setup exists
    // (neutral balanced markets remain visible in Derivatives & flow without polluting Signals).
    let score = 0;
    let direction: 'long' | 'short' | null = null;
    let label = '';

    if (fundingAprPct < -5 && change24hPct > -2) {
      direction = 'long';
      score = 0.78 + (topLsRatio && topLsRatio > 1.3 ? 0.06 : 0) + (oiChangePct > 2 ? 0.04 : 0);
      label = `${coin} Short Squeeze Setup`;
    } else if (topLsRatio !== null && topLsRatio >= 1.55 && (lsDeltaPct >= 3 || oiChangePct >= 1.5)) {
      direction = 'long';
      score = 0.76 + Math.min(0.1, (topLsRatio - 1.5) * 0.1);
      label = `${coin} Top-Trader Long Surge`;
    } else if (change24hPct > 1.8 && fundingAprPct >= 0 && fundingAprPct < 35) {
      direction = 'long';
      score = 0.72 + (oiChangePct > 2 ? 0.06 : 0);
      label = `${coin} Smart Perp Accumulation`;
    } else if (fundingAprPct > 40 || (topLsRatio !== null && topLsRatio > 2.4 && change24hPct < -1)) {
      direction = 'short';
      score = 0.70 + (fundingAprPct > 60 ? 0.08 : 0);
      label = `${coin} Crowded Longs`;
    } else if (
      (change24hPct < -2.5 && (dayVlmUsd > 5_000_000 || !useHourlyCandles))
      || (topLsRatio !== null && topLsRatio < 0.85 && oiChangePct > 1)
    ) {
      direction = 'short';
      score = 0.66 + (oiChangePct > 2 ? 0.07 : 0);
      label = `${coin} Distribution Pressure`;
    } else if (topLsRatio !== null && topLsRatio >= 1.35) {
      direction = 'long';
      score = 0.63;
      label = `${coin} Whale Long Bias (${topLsRatio.toFixed(2)}x)`;
    } else if (topLsRatio !== null && topLsRatio <= 0.92) {
      direction = 'short';
      score = 0.62;
      label = `${coin} Whale Short Bias (${topLsRatio.toFixed(2)}x)`;
    }

    if (direction) {
      const primarySig = SmartMoneySignalSchema.safeParse({
        schemaVersion: 1,
        sourceEventId: `replay-exch-${coin}-${Math.floor(signalTimeMs / HOUR_MS)}`,
        instrumentId,
        observedAt: signalIso,
        availableAt: signalIso,
        eventTime: signalIso,
        algorithmVersion: 't05a-smart-money-v1',
        rawSourceRef: `replay:${sources.join('+') || 'exchange'}:${coin}`,
        revision: 1,
        confidence: { score: clamp01(score), semantics: 'inferred_positioning' },
        direction,
        label,
        category: 'derivatives',
      });
      if (primarySig.success) signals.push(primarySig.data);
    }

    // For the active/focused chart coin, emit earlier completed-hour inflection signals within the trailing 24h
    // so chart markers trace historical Smart Money positioning leading up to the Bar Replay candle.
    if (opts.includeHistoryTrail && fundingRows.length >= 6) {
      const seenHours = new Set<number>([Math.floor(signalTimeMs / HOUR_MS)]);
      const step = Math.max(1, Math.floor(fundingRows.length / 6));
      for (let i = fundingRows.length - 1 - step; i >= 0 && signals.length < 5; i -= step) {
        const f = fundingRows[i];
        const hourId = Math.floor(f.time / HOUR_MS);
        if (seenHours.has(hourId)) continue;
        const apr = f.fundingRate * 24 * 365 * 100;
        const matchedLs = lsRows.find((r) => Math.abs(r.time - f.time) <= HOUR_MS);
        let histDir: 'long' | 'short' | 'neutral' = 'neutral';
        let histScore = 0.56;
        let histLabel = `${coin} Perp Positioning Check`;
        if (apr < -5) {
          histDir = 'long';
          histScore = 0.76;
          histLabel = `${coin} Short Squeeze Funding`;
        } else if (apr > 35) {
          histDir = 'short';
          histScore = 0.70;
          histLabel = `${coin} Elevated Long Funding`;
        } else if (matchedLs && matchedLs.ratio >= 1.5) {
          histDir = 'long';
          histScore = 0.72;
          histLabel = `${coin} Top-Trader Long (${matchedLs.ratio.toFixed(2)}x)`;
        } else if (matchedLs && matchedLs.ratio <= 0.9) {
          histDir = 'short';
          histScore = 0.68;
          histLabel = `${coin} Top-Trader Short (${matchedLs.ratio.toFixed(2)}x)`;
        } else {
          continue;
        }
        seenHours.add(hourId);
        const hIso = isoOf(f.time);
        const histSig = SmartMoneySignalSchema.safeParse({
          schemaVersion: 1,
          sourceEventId: `replay-exch-${coin}-${hourId}`,
          instrumentId,
          observedAt: hIso,
          availableAt: hIso,
          eventTime: hIso,
          algorithmVersion: 't05a-smart-money-v1',
          rawSourceRef: `replay:hyperliquid:${coin}:hist`,
          revision: 1,
          confidence: { score: clamp01(histScore), semantics: 'inferred_positioning' },
          direction: histDir,
          label: histLabel,
          category: 'derivatives',
        });
        if (histSig.success) signals.push(histSig.data);
      }
    }

    return { signals, flow, sources };
  }

  private async pullDefiLlamaAt(
    asOfMs: number,
    coins: string[],
  ): Promise<{ signals: SmartMoneySignal[]; flow: SmartMoneyFlowMetric[]; ok: boolean }> {
    const signals: SmartMoneySignal[] = [];
    const flow: SmartMoneyFlowMetric[] = [];
    let ok = false;
    const coinSet = new Set(coins);
    const targetChains = DEFILLAMA_REPLAY_CHAINS.filter((c) => coinSet.has(c.symbol));
    if (targetChains.length === 0) return { signals, flow, ok };

    await Promise.allSettled(
      targetChains.map(async (entry) => {
        const points = await this.getDefiLlamaChainSeries(entry.chain);
        if (!points.length) return;
        ok = true;
        // Strict point-in-time: find latest daily point <= asOfMs
        let latestIdx = -1;
        for (let i = points.length - 1; i >= 0; i -= 1) {
          if (points[i].ms <= asOfMs) {
            latestIdx = i;
            break;
          }
        }
        if (latestIdx < 1) return;
        const latest = points[latestIdx];
        const prev = points[latestIdx - 1];
        if (prev.tvl <= 0 || latest.tvl <= 0) return;
        const change1d = ((latest.tvl - prev.tvl) / prev.tvl) * 100;
        const pointIso = isoOf(latest.ms);
        const dayKey = Math.floor(latest.ms / DAY_MS);

        const metric = SmartMoneyFlowMetricSchema.safeParse({
          sourceEventId: `replay-tvl-${entry.chain.toLowerCase()}-${dayKey}`,
          instrumentId: entry.instrumentId,
          observedAt: pointIso,
          availableAt: pointIso,
          eventTime: pointIso,
          metric: 'net_flow_usd',
          value: Math.round(latest.tvl),
          unit: 'usd',
          window: '1d',
          changePct: Number(change1d.toFixed(2)),
          confidence: { score: 0.85, semantics: 'observed_onchain_transfer' },
        });
        if (metric.success) flow.push(metric.data);

        if (Math.abs(change1d) >= 1.2) {
          const sig = SmartMoneySignalSchema.safeParse({
            schemaVersion: 1,
            sourceEventId: `replay-tvl-sig-${entry.chain.toLowerCase()}-${dayKey}`,
            instrumentId: entry.instrumentId,
            observedAt: pointIso,
            availableAt: pointIso,
            eventTime: pointIso,
            algorithmVersion: 't05a-smart-money-v1',
            rawSourceRef: `replay:defillama:chain:${entry.chain}`,
            revision: 1,
            confidence: {
              score: clamp01(0.60 + Math.min(0.3, Math.abs(change1d) / 18)),
              semantics: 'observed_onchain_transfer',
            },
            direction: change1d > 0 ? 'long' : 'short',
            label: `${entry.chain} TVL ${change1d > 0 ? 'Inflow' : 'Outflow'} ${change1d > 0 ? '+' : ''}${change1d.toFixed(1)}%`,
            category: 'onchain',
          });
          if (sig.success) signals.push(sig.data);
        }
      }),
    );

    return { signals, flow, ok };
  }

  private async getDefiLlamaChainSeries(chain: string): Promise<Array<{ ms: number; tvl: number }>> {
    const nowMs = Date.now();
    const cached = this.tvlCache.get(chain);
    if (cached && cached.expiresAt > nowMs) return cached.points;
    const raw = await fetchJson<DefiLlamaPoint[]>(
      this.fetchImpl,
      `https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(chain)}`,
    );
    if (!Array.isArray(raw)) return cached?.points ?? [];
    const points = raw
      .map((p) => ({ ms: Number(p.date) * 1000, tvl: Number(p.tvl) }))
      .filter((p) => Number.isFinite(p.ms) && p.ms > 0 && Number.isFinite(p.tvl) && p.tvl >= 0)
      .sort((a, b) => a.ms - b.ms);
    this.tvlCache.set(chain, { expiresAt: nowMs + TVL_CACHE_TTL_MS, points });
    return points;
  }

  /**
   * Fetches point-in-time historical Smart Money derivatives series (Hyperliquid funding/basis +
   * OKX open interest & top-trader L/S ratio) for YAML/JSON strategy backtesting and Bar Replay.
   * Strictly enforces <= toMs (zero lookahead) and returns supported=false immediately for equities.
   */
  async pullSeries(
    symbol: string,
    options: { fromMs?: number; toMs?: number } = {},
  ): Promise<SmartMoneySeriesResult> {
    const nowMs = Date.now();
    const toMs = Math.min(Math.floor(options.toMs ?? nowMs), nowMs);
    const defaultSpanMs = 90 * DAY_MS;
    const maxSpanMs = 180 * DAY_MS;
    const rawFromMs = options.fromMs != null ? Math.floor(options.fromMs) : toMs - defaultSpanMs;
    const fromMs = Math.max(toMs - maxSpanMs, Math.min(rawFromMs, toMs));
    const fromSec = Math.floor(fromMs / 1000);
    const toSec = Math.floor(toMs / 1000);

    const coin = extractSeriesCoin(symbol);
    if (!coin) {
      return { coin: null, supported: false, sources: [], fromSec, toSec, points: [] };
    }

    const fromBucket = Math.floor(fromMs / (6 * HOUR_MS));
    const toBucket = Math.floor(toMs / HOUR_MS);
    const cacheKey = `${coin}|${fromBucket}|${toBucket}`;
    const cached = this.seriesCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return {
        ...cached.data,
        fromSec,
        toSec,
        points: cached.data.points.filter((p) => p.time <= toSec),
      };
    }

    const existing = this.seriesInflight.get(cacheKey);
    if (existing) {
      const result = await existing;
      return {
        ...result,
        fromSec,
        toSec,
        points: result.points.filter((p) => p.time <= toSec),
      };
    }

    const promise = this.fetchCoinSeries(coin, fromMs, toMs)
      .then((res) => {
        this.seriesCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, data: res });
        if (this.seriesCache.size > SNAPSHOT_CACHE_MAX) {
          const oldest = this.seriesCache.keys().next().value;
          if (oldest) this.seriesCache.delete(oldest);
        }
        return res;
      })
      .finally(() => {
        this.seriesInflight.delete(cacheKey);
      });

    this.seriesInflight.set(cacheKey, promise);
    const result = await promise;
    return {
      ...result,
      fromSec,
      toSec,
      points: result.points.filter((p) => p.time <= toSec),
    };
  }

  private async fetchCoinSeries(
    coin: string,
    fromMs: number,
    toMs: number,
  ): Promise<SmartMoneySeriesResult> {
    const warmupFromMs = fromMs - 24 * HOUR_MS;
    const sources: string[] = [];

    const [fundingRows, oiRows, lsRows] = await Promise.all([
      this.fetchHlFundingRange(coin, warmupFromMs, toMs),
      this.fetchOkxRange(coin, 'open-interest-history', warmupFromMs, toMs, (row) => Number(row[3] ?? row[2] ?? 0)),
      this.fetchOkxRange(coin, 'long-short-account-ratio-contract-top-trader', warmupFromMs, toMs, (row) => Number(row[1])),
    ]);

    if (fundingRows.length > 0) sources.push('hyperliquid');
    if (oiRows.length > 0 || lsRows.length > 0) sources.push('okx');

    if (fundingRows.length === 0 && oiRows.length === 0 && lsRows.length === 0) {
      return {
        coin,
        supported: false,
        sources,
        fromSec: Math.floor(fromMs / 1000),
        toSec: Math.floor(toMs / 1000),
        points: [],
      };
    }

    // Collect all unique timestamps in seconds across sources (sorted ascending, <= toMs)
    const timeSet = new Set<number>();
    for (const r of fundingRows) timeSet.add(Math.floor(r.time / 1000));
    for (const r of oiRows) timeSet.add(Math.floor(r.time / 1000));
    for (const r of lsRows) timeSet.add(Math.floor(r.time / 1000));
    const times = [...timeSet].sort((a, b) => a - b);

    const STALE_SEC = 48 * 3600;
    const points: SmartMoneySeriesPoint[] = [];
    let fi = -1;
    let oi = -1;
    let oiPrev = -1;
    let li = -1;
    const fromSec = Math.floor(fromMs / 1000);
    const toSec = Math.floor(toMs / 1000);

    for (const tSec of times) {
      if (tSec > toSec) break;
      const tMs = tSec * 1000 + 999;
      while (fi + 1 < fundingRows.length && fundingRows[fi + 1].time <= tMs) fi += 1;
      while (oi + 1 < oiRows.length && oiRows[oi + 1].time <= tMs) oi += 1;
      while (li + 1 < lsRows.length && lsRows[li + 1].time <= tMs) li += 1;
      const targetPrevMs = tSec * 1000 - 24 * HOUR_MS;
      while (oiPrev + 1 < oiRows.length && oiRows[oiPrev + 1].time <= targetPrevMs) oiPrev += 1;

      if (tSec < fromSec) continue;

      const fRow = fi >= 0 && (tSec - Math.floor(fundingRows[fi].time / 1000)) <= STALE_SEC ? fundingRows[fi] : null;
      const oRow = oi >= 0 && (tSec - Math.floor(oiRows[oi].time / 1000)) <= STALE_SEC ? oiRows[oi] : null;
      const lRow = li >= 0 && (tSec - Math.floor(lsRows[li].time / 1000)) <= STALE_SEC ? lsRows[li] : null;

      const fundingRate = fRow ? Number(fRow.fundingRate.toFixed(7)) : null;
      const fundingApr = fRow ? Number((fRow.fundingRate * 24 * 365 * 100).toFixed(2)) : null;
      const basisBps = fRow && Number.isFinite(fRow.premium) ? Number((fRow.premium * 10000).toFixed(2)) : null;
      const oiUsd = oRow ? Math.round(oRow.val) : null;
      let oiChangePct: number | null = null;
      if (oRow && oiPrev >= 0 && oiRows[oiPrev].val > 0) {
        const agePrevSec = tSec - Math.floor(oiRows[oiPrev].time / 1000);
        if (agePrevSec >= 12 * 3600 && agePrevSec <= 72 * 3600) {
          oiChangePct = Number((((oRow.val - oiRows[oiPrev].val) / oiRows[oiPrev].val) * 100).toFixed(2));
        }
      }
      const topTraderRatio = lRow ? Number(lRow.val.toFixed(3)) : null;

      // Composite directional Smart Money bias in [-1, +1] computed strictly from point-in-time metrics
      let bias = 0;
      if (fundingApr !== null) {
        if (fundingApr <= -15) bias += 0.55;
        else if (fundingApr <= -5) bias += 0.35;
        else if (fundingApr >= 60) bias -= 0.60;
        else if (fundingApr >= 30) bias -= 0.40;
        else if (fundingApr >= 18) bias -= 0.15;
        else if (fundingApr >= -5 && fundingApr <= 12) bias += 0.10;
      }
      if (topTraderRatio !== null) {
        if (topTraderRatio >= 1.65) bias += 0.35;
        else if (topTraderRatio >= 1.30) bias += 0.22;
        else if (topTraderRatio <= 0.78) bias -= 0.35;
        else if (topTraderRatio <= 0.92) bias -= 0.22;
      }
      if (oiChangePct !== null) {
        if (oiChangePct >= 2.0) bias += bias >= 0 ? 0.15 : -0.10;
        else if (oiChangePct <= -4.0) bias -= 0.12;
      }
      const smBias = Number(Math.max(-1, Math.min(1, bias)).toFixed(3));

      points.push({
        time: tSec,
        fundingRate,
        fundingApr,
        basisBps,
        oiUsd,
        oiChangePct,
        topTraderRatio,
        smBias,
      });
    }

    return {
      coin,
      supported: points.length > 0,
      sources,
      fromSec,
      toSec,
      points,
    };
  }

  private async fetchHlFundingRange(
    coin: string,
    fromMs: number,
    toMs: number,
  ): Promise<Array<{ time: number; fundingRate: number; premium: number }>> {
    const chunkMs = 20 * DAY_MS; // ~480 hourly points per chunk (< 500 HL limit)
    const windows: Array<{ start: number; end: number }> = [];
    for (let s = fromMs; s < toMs && windows.length < 9; s += chunkMs) {
      windows.push({ start: s, end: Math.min(toMs, s + chunkMs) });
    }
    const pages = await Promise.all(
      windows.map((w) =>
        fetchJson<HlFundingRow[]>(this.fetchImpl, 'https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'fundingHistory',
            coin,
            startTime: w.start,
            endTime: w.end,
          }),
        }),
      ),
    );
    const byTime = new Map<number, { time: number; fundingRate: number; premium: number }>();
    for (const page of pages) {
      if (!Array.isArray(page)) continue;
      for (const r of page) {
        const t = Number(r.time);
        const fr = Number(r.fundingRate);
        const prem = Number(r.premium);
        if (!Number.isFinite(t) || t > toMs || !Number.isFinite(fr)) continue;
        byTime.set(t, { time: t, fundingRate: fr, premium: Number.isFinite(prem) ? prem : NaN });
      }
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
  }

  private async fetchOkxRange(
    coin: string,
    endpoint: 'open-interest-history' | 'long-short-account-ratio-contract-top-trader',
    fromMs: number,
    toMs: number,
    extractVal: (row: string[]) => number,
  ): Promise<Array<{ time: number; val: number }>> {
    const instId = encodeURIComponent(`${coin}-USDT-SWAP`);
    const baseUrl = `https://www.okx.com/api/v5/rubik/stat/contracts/${endpoint}?instId=${instId}`;
    const byTime = new Map<number, number>();
    const addRows = (raw: OkxResponse | null) => {
      if (!raw || raw.code !== '0' || !Array.isArray(raw.data)) return 0;
      let oldest = Infinity;
      for (const row of raw.data) {
        const t = Number(row[0]);
        const val = extractVal(row);
        if (!Number.isFinite(t) || t > toMs || !Number.isFinite(val) || val <= 0) continue;
        byTime.set(t, val);
        if (t < oldest) oldest = t;
      }
      return oldest;
    };

    const spanMs = toMs - fromMs;
    const dailyTask = spanMs > 20 * DAY_MS
      ? fetchJson<OkxResponse>(this.fetchImpl, `${baseUrl}&period=1D&end=${toMs}&limit=100`).then(addRows)
      : Promise.resolve(Infinity);

    // Fetch up to 8 hourly pages backwards from toMs (covers up to ~33 days of 1H data)
    const hourlyTask = (async () => {
      let cursorEnd = toMs;
      for (let page = 0; page < 8; page += 1) {
        const res = await fetchJson<OkxResponse>(
          this.fetchImpl,
          `${baseUrl}&period=1H&end=${cursorEnd}&limit=100`,
        );
        const oldest = addRows(res);
        if (!Number.isFinite(oldest) || oldest <= fromMs || oldest >= cursorEnd) break;
        cursorEnd = oldest - 1;
      }
    })();

    await Promise.all([dailyTask, hourlyTask]);
    return [...byTime.entries()]
      .map(([time, val]) => ({ time, val }))
      .sort((a, b) => a.time - b.time);
  }
}
