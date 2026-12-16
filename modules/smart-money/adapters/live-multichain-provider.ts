// Free zero-key multi-chain Smart Money SignalProvider (Option 4).
// Aggregates live public feeds across:
//   - Hyperliquid Perps (OI, funding, basis, clearinghouse whale positions)
//   - OKX Top-Trader vs Retail L/S ratio
//   - DeFiLlama All-Chain TVL & Stablecoin flows (200+ chains)
//   - DexScreener All-Chain DEX pulse (Solana, Base, ETH, BSC, ARB, SUI, TON, TRON, etc.)
//   - Direct multi-chain wallet balance polling (13 chains: BTC, ETH, BASE, ARB, OP, POLYGON, AVAX, BSC, SOL, HYPERLIQUID, SUI, TON, TRON)
// Plus optional keyed enrichers from ./enrichers.ts when configured in .env.
import {
  SmartMoneyFlowMetricSchema,
  SmartMoneySignalSchema,
  SmartMoneyWalletSchema,
  type SmartMoneyFlowMetric,
  type SmartMoneySignal,
  type SmartMoneyWallet,
} from '../../../types/smart-money.ts';
import type { Logger, ProviderPullRequest, ProviderPullResult, SignalProvider } from '../application/ports.ts';
import { listEnricherStatuses, runConfiguredEnrichers, type SmartMoneyEnricherStatus } from './enrichers.ts';
import { HistoricalExchangeReplayProvider, type HistoricalReplaySnapshot } from './historical-replay-provider.ts';

export const SUPPORTED_WALLET_CHAINS = [
  'BTC',
  'ETH',
  'BASE',
  'ARB',
  'OP',
  'POLYGON',
  'AVAX',
  'BSC',
  'SOL',
  'HYPERLIQUID',
  'SUI',
  'TON',
  'TRON',
] as const;

export type WalletChain = (typeof SUPPORTED_WALLET_CHAINS)[number];

export interface TrackedWalletSpec {
  walletId: string;
  chain: WalletChain;
  address: string;
  label: string;
  category: string;
  isDefault?: boolean;
}

const BTC_ADDRESS_RE = /^(bc1[a-zA-HJ-NP-Z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/;
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SOL_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SUI_ADDRESS_RE = /^0x[a-fA-F0-9]{64}$/;
const TON_ADDRESS_RE = /^([EU]Q[A-Za-z0-9_-]{46}|-?\d+:[a-fA-F0-9]{64})$/;
const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export function isValidChainAddress(chain: string, address: string): boolean {
  const c = String(chain || '').trim().toUpperCase();
  const a = String(address || '').trim();
  if (!a) return false;
  if (c === 'BTC') return BTC_ADDRESS_RE.test(a);
  if (c === 'ETH' || c === 'BASE' || c === 'ARB' || c === 'OP' || c === 'POLYGON' || c === 'AVAX' || c === 'BSC' || c === 'HYPERLIQUID') {
    return EVM_ADDRESS_RE.test(a);
  }
  if (c === 'SOL') return SOL_ADDRESS_RE.test(a);
  if (c === 'SUI') return SUI_ADDRESS_RE.test(a);
  if (c === 'TON') return TON_ADDRESS_RE.test(a);
  if (c === 'TRON') return TRON_ADDRESS_RE.test(a);
  return false;
}

export function buildChainExplorerUrl(chain: string, address: string): string {
  const safe = encodeURIComponent(String(address || '').trim());
  switch (String(chain || '').toUpperCase()) {
    case 'BTC': return `https://mempool.space/address/${safe}`;
    case 'ETH': return `https://eth.blockscout.com/address/${safe}`;
    case 'BASE': return `https://base.blockscout.com/address/${safe}`;
    case 'ARB': return `https://arbitrum.blockscout.com/address/${safe}`;
    case 'OP': return `https://optimism.blockscout.com/address/${safe}`;
    case 'POLYGON': return `https://polygon.blockscout.com/address/${safe}`;
    case 'AVAX': return `https://snowtrace.io/address/${safe}`;
    case 'BSC': return `https://bscscan.com/address/${safe}`;
    case 'HYPERLIQUID': return `https://app.hyperliquid.xyz/explorer/address/${safe}`;
    case 'SOL': return `https://solscan.io/account/${safe}`;
    case 'SUI': return `https://suivision.xyz/account/${safe}`;
    case 'TON': return `https://tonviewer.com/${safe}`;
    case 'TRON': return `https://tronscan.org/#/address/${safe}`;
    default: return `https://eth.blockscout.com/address/${safe}`;
  }
}

export const DEFAULT_MULTICHAIN_WALLETS: TrackedWalletSpec[] = [
  {
    walletId: 'btc-binance-cold',
    chain: 'BTC',
    address: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo',
    label: 'Binance Cold Reserve (BTC)',
    category: 'Exchange Reserve',
    isDefault: true,
  },
  {
    walletId: 'btc-bitfinex-cold',
    chain: 'BTC',
    address: 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97',
    label: 'Bitfinex Cold Reserve (BTC)',
    category: 'Exchange Reserve',
    isDefault: true,
  },
  {
    walletId: 'eth-beacon-deposit',
    chain: 'ETH',
    address: '0x00000000219ab540356cBB839Cbe05303d7705Fa',
    label: 'Ethereum Beacon Staking',
    category: 'Fund / Treasury',
    isDefault: true,
  },
  {
    walletId: 'eth-binance-14',
    chain: 'ETH',
    address: '0x28C6c06298d514Db089934071355E5743bf21d60',
    label: 'Binance 14 Hot Wallet (ETH)',
    category: 'Exchange Reserve',
    isDefault: true,
  },
  {
    walletId: 'hl-hlp-vault',
    chain: 'HYPERLIQUID',
    address: '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303',
    label: 'Hyperliquid HLP Liquidity Vault',
    category: 'Market Maker',
    isDefault: true,
  },
  {
    walletId: 'sol-binance-hot',
    chain: 'SOL',
    address: '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9',
    label: 'Solana Exchange Liquidity Vault',
    category: 'Exchange Reserve',
    isDefault: true,
  },
  {
    walletId: 'base-bridge-escrow',
    chain: 'BASE',
    address: '0x4200000000000000000000000000000000000010',
    label: 'Base L2 Bridge Escrow',
    category: 'Fund / Treasury',
    isDefault: true,
  },
  {
    walletId: 'arb-treasury',
    chain: 'ARB',
    address: '0xF3FC178157fb3c87548bAA86F9d24BA38E649B58',
    label: 'Arbitrum DAO Treasury',
    category: 'Fund / Treasury',
    isDefault: true,
  },
  {
    walletId: 'op-bridge',
    chain: 'OP',
    address: '0x4200000000000000000000000000000000000010',
    label: 'Optimism L2 Standard Bridge',
    category: 'Fund / Treasury',
    isDefault: true,
  },
  {
    walletId: 'poly-pos-bridge',
    chain: 'POLYGON',
    address: '0x0000000000000000000000000000000000001010',
    label: 'Polygon PoS Native Vault',
    category: 'Fund / Treasury',
    isDefault: true,
  },
  {
    walletId: 'bsc-binance-hot',
    chain: 'BSC',
    address: '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3',
    label: 'Binance Hot Vault (BSC)',
    category: 'Exchange Reserve',
    isDefault: true,
  },
  {
    walletId: 'tron-binance-hot',
    chain: 'TRON',
    address: 'TMuA6YqfCeX8EhbfYEg5y7S4DqzSJireY9',
    label: 'Binance Cold/Hot Reserve (TRON)',
    category: 'Exchange Reserve',
    isDefault: true,
  },
];

const CHAIN_NATIVE_ASSET: Record<WalletChain, { symbol: string; instrumentId: string }> = {
  BTC: { symbol: 'BTC', instrumentId: 'spot:binance:BTCUSDT' },
  ETH: { symbol: 'ETH', instrumentId: 'spot:binance:ETHUSDT' },
  BASE: { symbol: 'ETH', instrumentId: 'spot:binance:ETHUSDT' },
  ARB: { symbol: 'ETH', instrumentId: 'spot:binance:ETHUSDT' },
  OP: { symbol: 'ETH', instrumentId: 'spot:binance:ETHUSDT' },
  POLYGON: { symbol: 'POL', instrumentId: 'spot:binance:POLUSDT' },
  AVAX: { symbol: 'AVAX', instrumentId: 'spot:binance:AVAXUSDT' },
  BSC: { symbol: 'BNB', instrumentId: 'spot:binance:BNBUSDT' },
  SOL: { symbol: 'SOL', instrumentId: 'spot:binance:SOLUSDT' },
  HYPERLIQUID: { symbol: 'HYPE', instrumentId: 'perp:binancef:BTCUSDT' },
  SUI: { symbol: 'SUI', instrumentId: 'spot:binance:SUIUSDT' },
  TON: { symbol: 'TON', instrumentId: 'spot:binance:TONUSDT' },
  TRON: { symbol: 'TRX', instrumentId: 'spot:binance:TRXUSDT' },
};

const EVM_RPC_BY_CHAIN: Partial<Record<WalletChain, string>> = {
  ETH: 'https://ethereum-rpc.publicnode.com',
  BASE: 'https://base-rpc.publicnode.com',
  ARB: 'https://arbitrum-one-rpc.publicnode.com',
  OP: 'https://optimism-rpc.publicnode.com',
  POLYGON: 'https://polygon-bor-rpc.publicnode.com',
  AVAX: 'https://avalanche-c-chain-rpc.publicnode.com',
  BSC: 'https://bsc-rpc.publicnode.com',
};

const TRACKED_COINS = new Set([
  'BTC', 'ETH', 'SOL', 'XRP', 'AVAX', 'LINK', 'SUI', 'AAVE', 'HYPE',
  'DOGE', 'PEPE', 'SHIB', 'WIF', 'BONK', 'FLOKI', 'POPCAT', 'FARTCOIN',
  'PENGU', 'TRUMP', 'SPX', 'BRETT', 'ARB', 'OP', 'TON', 'TRX', 'BNB', 'POL',
]);

const HL_1000X_MAP: Record<string, string> = {
  KPEPE: 'PEPE',
  KSHIB: 'SHIB',
  KBONK: 'BONK',
  KFLOKI: 'FLOKI',
  KNEIRO: 'NEIRO',
};

const DEFILLAMA_TOKEN_MAP: Record<string, string> = {
  ETH: 'ETH',
  SOL: 'SOL',
  BNB: 'BNB',
  TRX: 'TRX',
  AVAX: 'AVAX',
  SUI: 'SUI',
  TON: 'TON',
  ARB: 'ARB',
  OP: 'OP',
  POL: 'POL',
  MATIC: 'POL',
  HYPE: 'HYPE',
  APT: 'APT',
  NEAR: 'NEAR',
  BTC: 'BTC',
};

function rfc3339Now(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z');
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = 6500,
): Promise<T | null> {
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Wickline-SmartMoney/1.0',
        ...(init.headers || {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export class MultiChainLiveSignalProvider implements SignalProvider {
  readonly sourceId = 'smart-money-multichain-live';
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger | null;
  private readonly getCustomWallets: () => TrackedWalletSpec[];
  private readonly replayProvider: HistoricalExchangeReplayProvider;

  private latestFlow: SmartMoneyFlowMetric[] = [];
  private flowHistory: Array<{ capturedAtMs: number; rows: SmartMoneyFlowMetric[] }> = [];
  private latestWarnings: string[] = [];
  private activeSources: string[] = [];

  constructor({
    env = process.env,
    fetchImpl = fetch,
    logger = null,
    getCustomWallets = () => [],
  }: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    logger?: Logger | null;
    getCustomWallets?: () => TrackedWalletSpec[];
  } = {}) {
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.getCustomWallets = getCustomWallets;
    this.replayProvider = new HistoricalExchangeReplayProvider({ fetchImpl, logger });
  }

  pullAt(
    asOfMs: number,
    options: { instrumentId?: string; chartSymbol?: string } = {},
  ): Promise<HistoricalReplaySnapshot> {
    return this.replayProvider.pullAt(asOfMs, options);
  }

  pullSeries(
    symbol: string,
    options: { fromMs?: number; toMs?: number } = {},
  ) {
    return this.replayProvider.pullSeries(symbol, options);
  }

  getFlowMetrics(filters: {
    instrumentId?: string;
    metric?: string;
    window?: string;
    asOfMs?: number;
    limit?: number;
    offset?: number;
  } = {}): { rows: SmartMoneyFlowMetric[]; total: number } {
    let rows = this.latestFlow;
    if (filters.asOfMs !== undefined) {
      let matched: SmartMoneyFlowMetric[] | null = null;
      for (let i = this.flowHistory.length - 1; i >= 0; i -= 1) {
        if (this.flowHistory[i].capturedAtMs <= filters.asOfMs) {
          matched = this.flowHistory[i].rows;
          break;
        }
      }
      const sourceRows = matched ?? this.latestFlow;
      rows = sourceRows.filter((r) => {
        const ms = Date.parse(r.availableAt);
        return Number.isFinite(ms) && ms <= filters.asOfMs!;
      });
    }
    if (filters.instrumentId) rows = rows.filter((r) => r.instrumentId === filters.instrumentId);
    if (filters.metric) rows = rows.filter((r) => r.metric === filters.metric);
    if (filters.window) rows = rows.filter((r) => r.window === filters.window);
    const total = rows.length;
    const offset = Math.max(0, filters.offset ?? 0);
    const limit = Math.max(1, Math.min(100, filters.limit ?? 25));
    return { rows: rows.slice(offset, offset + limit), total };
  }

  getWarnings(): string[] {
    return [...this.latestWarnings];
  }

  getSourcesInfo(): {
    sourceId: string;
    supportedChains: readonly WalletChain[];
    activeFreeSources: string[];
    enrichers: SmartMoneyEnricherStatus[];
  } {
    return {
      sourceId: this.sourceId,
      supportedChains: SUPPORTED_WALLET_CHAINS,
      activeFreeSources: [...this.activeSources],
      enrichers: listEnricherStatuses(this.env),
    };
  }

  async pull(_request: ProviderPullRequest): Promise<ProviderPullResult> {
    const nowMs = Date.now();
    const nowIso = rfc3339Now(nowMs);
    const signals: SmartMoneySignal[] = [];
    const wallets: SmartMoneyWallet[] = [];
    const flow: SmartMoneyFlowMetric[] = [];
    const warnings: string[] = [];
    const activeSources: string[] = [];
    const spotPrices: Record<string, number> = {
      BTC: 90000,
      ETH: 3200,
      SOL: 180,
      BNB: 620,
      AVAX: 35,
      SUI: 3.5,
      TON: 5.5,
      TRX: 0.25,
      POL: 0.5,
    };

    // 1. Hyperliquid Perps Radar (also populates live spotPrices)
    const hlPromise = (async () => {
      const data = await fetchJson<
        [
          { universe?: Array<{ name: string }> },
          Array<{
            funding?: string;
            openInterest?: string;
            prevDayPx?: string;
            dayNtlVlm?: string;
            oraclePx?: string;
            markPx?: string;
          }>,
        ]
      >(this.fetchImpl, 'https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
      });
      if (!Array.isArray(data) || !Array.isArray(data[0]?.universe) || !Array.isArray(data[1])) {
        warnings.push('Hyperliquid perps feed unavailable.');
        return;
      }
      activeSources.push('hyperliquid');
      const universe = data[0].universe;
      const ctxs = data[1];
      for (let i = 0; i < universe.length && i < ctxs.length; i += 1) {
        const rawName = String(universe[i]?.name || '').toUpperCase();
        const base = HL_1000X_MAP[rawName] || rawName;
        const divisor = HL_1000X_MAP[rawName] ? 1000 : 1;
        const ctx = ctxs[i];
        const markPx = Number(ctx?.markPx || 0) / divisor;
        const oraclePx = Number(ctx?.oraclePx || markPx) / divisor;
        const prevPx = Number(ctx?.prevDayPx || markPx) / divisor;
        const oiCoins = Number(ctx?.openInterest || 0) * divisor;
        const oiUsd = oiCoins * markPx;
        const funding = Number(ctx?.funding || 0);
        const dayVlm = Number(ctx?.dayNtlVlm || 0);
        if (markPx > 0 && Number.isFinite(markPx)) {
          spotPrices[base] = markPx;
        }
        if (!TRACKED_COINS.has(base) || markPx <= 0) continue;

        const instrumentId = `perp:binancef:${base}USDT`;
        const change24hPct = prevPx > 0 ? ((markPx - prevPx) / prevPx) * 100 : 0;
        const basisBps = oraclePx > 0 ? ((markPx - oraclePx) / oraclePx) * 10000 : 0;
        const fundingAprPct = funding * 24 * 365 * 100;

        // Only emit genuine directional signals (skip neutral "balanced flow" noise;
        // raw OI and funding metrics are still published to the Derivatives & flow tab).
        let score = 0;
        let direction: 'long' | 'short' | null = null;
        let label = '';
        if (fundingAprPct < -5 && change24hPct > -2) {
          direction = 'long';
          score = 0.78;
          label = `${base} Short Squeeze Setup`;
        } else if (change24hPct > 2 && fundingAprPct > 0 && fundingAprPct < 35) {
          direction = 'long';
          score = 0.72;
          label = `${base} Smart Perp Accumulation`;
        } else if (fundingAprPct > 45) {
          direction = 'short';
          score = 0.68;
          label = `${base} Crowded Longs`;
        } else if (change24hPct < -3 && dayVlm > 5_000_000) {
          direction = 'short';
          score = 0.64;
          label = `${base} Distribution Pressure`;
        }

        if (direction) {
          const sig = SmartMoneySignalSchema.safeParse({
            schemaVersion: 1,
            sourceEventId: `hl-perp-${base}-${Math.floor(nowMs / 60_000)}`,
            instrumentId,
            observedAt: nowIso,
            availableAt: nowIso,
            eventTime: nowIso,
            algorithmVersion: 't05a-smart-money-v1',
            rawSourceRef: `hyperliquid:perp:${rawName}`,
            revision: 1,
            confidence: { score: clamp01(score), semantics: 'inferred_positioning' },
            direction,
            label,
            category: 'derivatives',
          });
          if (sig.success) signals.push(sig.data);
        }

        const oiMetric = SmartMoneyFlowMetricSchema.safeParse({
          sourceEventId: `hl-oi-${base}`,
          instrumentId,
          observedAt: nowIso,
          availableAt: nowIso,
          eventTime: nowIso,
          metric: 'open_interest',
          value: Math.round(oiUsd),
          unit: 'usd',
          window: '1d',
          changePct: Number(change24hPct.toFixed(2)),
          confidence: { score: 0.85, semantics: 'inferred_positioning' },
        });
        if (oiMetric.success) flow.push(oiMetric.data);

        const fundMetric = SmartMoneyFlowMetricSchema.safeParse({
          sourceEventId: `hl-funding-${base}`,
          instrumentId,
          observedAt: nowIso,
          availableAt: nowIso,
          eventTime: nowIso,
          metric: 'funding_rate',
          value: Number((funding * 100).toFixed(5)),
          unit: 'pct',
          window: '1h',
          changePct: Number(basisBps.toFixed(2)),
          confidence: { score: 0.85, semantics: 'inferred_positioning' },
        });
        if (fundMetric.success) flow.push(fundMetric.data);
      }
    })();

    // 2. OKX Top-Trader L/S Ratio
    const okxPromise = (async () => {
      const okxCoins = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'SUI'];
      let okCount = 0;
      await Promise.allSettled(
        okxCoins.map(async (ccy) => {
          const res = await fetchJson<{ data?: Array<[string, string]> }>(
            this.fetchImpl,
            `https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio-contract-top-trader?ccy=${ccy}&period=1H`,
          );
          const ratio = Number(res?.data?.[0]?.[1]);
          if (!Number.isFinite(ratio) || ratio <= 0) return;
          okCount += 1;
          const m = SmartMoneyFlowMetricSchema.safeParse({
            sourceEventId: `okx-top-ls-${ccy}`,
            instrumentId: `perp:binancef:${ccy}USDT`,
            observedAt: nowIso,
            availableAt: nowIso,
            eventTime: nowIso,
            metric: 'long_short_ratio',
            value: Number(ratio.toFixed(3)),
            unit: 'ratio',
            window: '1h',
            confidence: { score: 0.78, semantics: 'inferred_positioning' },
          });
          if (m.success) flow.push(m.data);
          if (ratio >= 1.45 || ratio <= 0.85) {
            const isLong = ratio >= 1.45;
            const s = SmartMoneySignalSchema.safeParse({
              schemaVersion: 1,
              sourceEventId: `okx-top-ls-sig-${ccy}-${Math.floor(nowMs / 300_000)}`,
              instrumentId: `perp:binancef:${ccy}USDT`,
              observedAt: nowIso,
              availableAt: nowIso,
              eventTime: nowIso,
              algorithmVersion: 't05a-smart-money-v1',
              rawSourceRef: `okx:top-trader-ls:${ccy}`,
              revision: 1,
              confidence: {
                score: clamp01(isLong ? 0.64 + Math.min(0.24, (ratio - 1.4) * 0.2) : 0.64 + Math.min(0.24, (0.9 - ratio) * 0.4)),
                semantics: 'inferred_positioning',
              },
              direction: isLong ? 'long' : 'short',
              label: `${ccy} Top-Trader ${isLong ? 'Long' : 'Short'} Bias (${ratio.toFixed(2)}x)`,
              category: 'derivatives',
            });
            if (s.success) signals.push(s.data);
          }
        }),
      );
      if (okCount > 0) activeSources.push('okx');
    })();

    // 3. DeFiLlama All-Chain TVL & Capital Flows
    const llamaPromise = (async () => {
      const chains = await fetchJson<
        Array<{ name?: string; tokenSymbol?: string; tvl?: number; change_1d?: number }>
      >(this.fetchImpl, 'https://api.llama.fi/v2/chains');
      if (!Array.isArray(chains) || chains.length === 0) {
        warnings.push('DeFiLlama chain flow feed unavailable.');
        return;
      }
      activeSources.push('defillama');
      const topChains = chains
        .filter((c) => (c.tvl ?? 0) > 100_000_000 && c.tokenSymbol && DEFILLAMA_TOKEN_MAP[c.tokenSymbol.toUpperCase()])
        .sort((a, b) => (b.tvl ?? 0) - (a.tvl ?? 0))
        .slice(0, 12);

      for (const ch of topChains) {
        const sym = DEFILLAMA_TOKEN_MAP[String(ch.tokenSymbol || '').toUpperCase()];
        if (!sym) continue;
        const instrumentId = `spot:binance:${sym}USDT`;
        const chg1d = Number(ch.change_1d ?? 0);
        const tvl = Number(ch.tvl ?? 0);
        const m = SmartMoneyFlowMetricSchema.safeParse({
          sourceEventId: `llama-tvl-${String(ch.name || sym).toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
          instrumentId,
          observedAt: nowIso,
          availableAt: nowIso,
          eventTime: nowIso,
          metric: 'net_flow_usd',
          value: Math.round(tvl),
          unit: 'usd',
          window: '1d',
          changePct: Number.isFinite(chg1d) ? Number(chg1d.toFixed(2)) : undefined,
          confidence: { score: 0.8, semantics: 'inferred_positioning' },
        });
        if (m.success) flow.push(m.data);

        if (Math.abs(chg1d) >= 1.5) {
          const s = SmartMoneySignalSchema.safeParse({
            schemaVersion: 1,
            sourceEventId: `llama-flow-${String(ch.name || sym).toLowerCase().replace(/[^a-z0-9]/g, '-')}-${Math.floor(nowMs / 300_000)}`,
            instrumentId,
            observedAt: nowIso,
            availableAt: nowIso,
            eventTime: nowIso,
            algorithmVersion: 't05a-smart-money-v1',
            rawSourceRef: `defillama:chain:${ch.name || sym}`,
            revision: 1,
            confidence: { score: clamp01(0.6 + Math.min(0.3, Math.abs(chg1d) / 20)), semantics: 'inferred_positioning' },
            direction: chg1d > 0 ? 'long' : 'short',
            label: `${ch.name} TVL ${chg1d > 0 ? 'Inflow' : 'Outflow'} (${chg1d > 0 ? '+' : ''}${chg1d.toFixed(1)}%)`,
            category: 'liquidity',
          });
          if (s.success) signals.push(s.data);
        }
      }
    })();

    // 4. DexScreener All-Chain DEX Pulse
    const dexPromise = (async () => {
      const boosts = await fetchJson<
        Array<{ chainId?: string; tokenAddress?: string; amount?: number }>
      >(this.fetchImpl, 'https://api.dexscreener.com/token-boosts/top/v1');
      if (!Array.isArray(boosts) || boosts.length === 0) return;
      activeSources.push('dexscreener');
      const byChain = new Map<string, string[]>();
      for (const b of boosts.slice(0, 20)) {
        const cid = String(b.chainId || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const addr = String(b.tokenAddress || '').trim();
        if (!cid || !addr) continue;
        const arr = byChain.get(cid) || [];
        if (arr.length < 5) arr.push(addr);
        byChain.set(cid, arr);
      }
      await Promise.allSettled(
        [...byChain.entries()].slice(0, 4).map(async ([chainId, addrs]) => {
          const pairs = await fetchJson<
            Array<{
              baseToken?: { symbol?: string };
              txns?: { h24?: { buys?: number; sells?: number } };
              volume?: { h24?: number };
              liquidity?: { usd?: number };
            }>
          >(this.fetchImpl, `https://api.dexscreener.com/tokens/v1/${chainId}/${addrs.join(',')}`);
          if (!Array.isArray(pairs)) return;
          for (const p of pairs.slice(0, 3)) {
            const sym = String(p.baseToken?.symbol || '').toUpperCase().replace(/[^A-Z0-9._-]/g, '');
            const liq = Number(p.liquidity?.usd || 0);
            const vol = Number(p.volume?.h24 || 0);
            if (!sym || liq < 250_000 || vol < 500_000) continue;
            const buys = Number(p.txns?.h24?.buys || 0);
            const sells = Number(p.txns?.h24?.sells || 0);
            const buyRatio = buys + sells > 0 ? buys / (buys + sells) : 0.5;
            if (buyRatio < 0.60 && buyRatio > 0.40) continue;
            const s = SmartMoneySignalSchema.safeParse({
              schemaVersion: 1,
              sourceEventId: `dex-${chainId}-${sym}-${Math.floor(nowMs / 300_000)}`,
              instrumentId: `token:${chainId}:${sym}`,
              observedAt: nowIso,
              availableAt: nowIso,
              eventTime: nowIso,
              algorithmVersion: 't05a-smart-money-v1',
              rawSourceRef: `dexscreener:${chainId}:${sym}`,
              revision: 1,
              confidence: { score: clamp01(0.60 + Math.abs(buyRatio - 0.5)), semantics: 'heuristic_score' },
              direction: buyRatio >= 0.60 ? 'long' : 'short',
              label: `${sym} (${chainId}) DEX ${Math.round(buyRatio * 100)}% buys`,
              category: 'liquidity',
            });
            if (s.success) signals.push(s.data);
          }
        }),
      );
    })();

    await Promise.allSettled([hlPromise, okxPromise, llamaPromise, dexPromise]);

    // 5. Multi-Chain Live Whale & Smart-Wallet Poller (uses live spotPrices from step 1)
    const tracked = this.mergeTrackedWallets();
    const walletResults = await Promise.allSettled(
      tracked.map((spec) => this.pollWallet(spec, spotPrices, nowIso)),
    );
    for (const r of walletResults) {
      if (r.status === 'fulfilled' && r.value) {
        wallets.push(r.value);
      }
    }
    if (wallets.length > 0) activeSources.push('onchain-wallets');

    // 6. Optional Keyed Enrichers (when .env keys exist)
    const enriched = await runConfiguredEnrichers({
      env: this.env,
      wallets,
      fetchImpl: this.fetchImpl,
      nowIso,
    });
    for (const s of enriched.signals) {
      const parsed = SmartMoneySignalSchema.safeParse(s);
      if (parsed.success) signals.push(parsed.data);
    }
    for (const w of enriched.wallets) {
      const parsed = SmartMoneyWalletSchema.safeParse(w);
      if (parsed.success) wallets.push(parsed.data);
    }
    warnings.push(...enriched.warnings);

    this.latestFlow = flow;
    if (flow.length > 0) {
      this.flowHistory.push({ capturedAtMs: nowMs, rows: flow });
      if (this.flowHistory.length > 240) this.flowHistory.shift();
    }
    this.latestWarnings = warnings.slice(0, 8);
    this.activeSources = [...new Set(activeSources)];

    if (signals.length === 0 && wallets.length === 0) {
      this.logger?.warn('smart_money_multichain_empty_pull', { warnings });
    }

    return {
      signals,
      wallets,
      observedAt: nowIso,
      availableAt: nowIso,
      cursor: String(nowMs),
    };
  }

  private mergeTrackedWallets(): TrackedWalletSpec[] {
    const custom = this.getCustomWallets();
    const map = new Map<string, TrackedWalletSpec>();
    for (const w of DEFAULT_MULTICHAIN_WALLETS) map.set(w.walletId, w);
    for (const w of custom) map.set(w.walletId, w);
    return [...map.values()];
  }

  private async pollWallet(
    spec: TrackedWalletSpec,
    spotPrices: Record<string, number>,
    nowIso: string,
  ): Promise<SmartMoneyWallet | null> {
    const asset = CHAIN_NATIVE_ASSET[spec.chain];
    const unitPrice = spotPrices[asset.symbol] || 0;
    let equityUsd: number | undefined;
    let pnl24hUsd: number | undefined;
    let positioning: SmartMoneyWallet['positioning'] | undefined;

    if (spec.chain === 'BTC') {
      const d = await fetchJson<{
        chain_stats?: { funded_txo_sum?: number; spent_txo_sum?: number };
        mempool_stats?: { funded_txo_sum?: number; spent_txo_sum?: number };
      }>(this.fetchImpl, `https://mempool.space/api/address/${encodeURIComponent(spec.address)}`);
      if (d?.chain_stats) {
        const sats = (d.chain_stats.funded_txo_sum ?? 0) - (d.chain_stats.spent_txo_sum ?? 0)
          + (d.mempool_stats?.funded_txo_sum ?? 0) - (d.mempool_stats?.spent_txo_sum ?? 0);
        const btc = Math.max(0, sats / 1e8);
        equityUsd = Math.round(btc * unitPrice);
      }
    } else if (spec.chain === 'HYPERLIQUID') {
      const d = await fetchJson<{
        marginSummary?: { accountValue?: string };
        assetPositions?: Array<{ position?: { unrealizedPnl?: string; szi?: string } }>;
      }>(this.fetchImpl, 'https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'clearinghouseState', user: spec.address }),
      });
      if (d?.marginSummary?.accountValue !== undefined) {
        equityUsd = Math.round(Number(d.marginSummary.accountValue) || 0);
        const positions = d.assetPositions || [];
        const uPnl = positions.reduce((s, p) => s + (Number(p.position?.unrealizedPnl) || 0), 0);
        pnl24hUsd = Math.round(uPnl);
        positioning = {
          label: `${positions.length} open perps`,
          confidence: { score: 0.9, semantics: 'inferred_positioning' },
        };
      }
    } else if (spec.chain === 'SOL') {
      const d = await fetchJson<{ result?: { value?: number } }>(
        this.fetchImpl,
        'https://api.mainnet-beta.solana.com',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [spec.address] }),
        },
      );
      if (typeof d?.result?.value === 'number') {
        equityUsd = Math.round((d.result.value / 1e9) * unitPrice);
      }
    } else if (spec.chain === 'SUI') {
      const d = await fetchJson<{ result?: { totalBalance?: string } }>(
        this.fetchImpl,
        'https://fullnode.mainnet.sui.io:443',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getBalance', params: [spec.address] }),
        },
      );
      if (d?.result?.totalBalance) {
        equityUsd = Math.round((Number(d.result.totalBalance) / 1e9) * unitPrice);
      }
    } else if (spec.chain === 'TON') {
      const d = await fetchJson<{ result?: string }>(
        this.fetchImpl,
        `https://toncenter.com/api/v2/getAddressBalance?address=${encodeURIComponent(spec.address)}`,
      );
      if (d?.result) {
        equityUsd = Math.round((Number(d.result) / 1e9) * unitPrice);
      }
    } else if (spec.chain === 'TRON') {
      const d = await fetchJson<{ data?: Array<{ balance?: number }> }>(
        this.fetchImpl,
        `https://api.trongrid.io/v1/accounts/${encodeURIComponent(spec.address)}`,
      );
      const bal = d?.data?.[0]?.balance;
      if (typeof bal === 'number') {
        equityUsd = Math.round((bal / 1e6) * unitPrice);
      }
    } else {
      const rpcUrl = EVM_RPC_BY_CHAIN[spec.chain];
      if (rpcUrl) {
        const d = await fetchJson<{ result?: string }>(this.fetchImpl, rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [spec.address, 'latest'] }),
        });
        if (d?.result && /^0x[0-9a-fA-F]+$/.test(d.result)) {
          const wei = BigInt(d.result);
          const eth = Number(wei / 10n ** 14n) / 1e4;
          equityUsd = Math.round(eth * unitPrice);
        }
      }
    }

    const parsed = SmartMoneyWalletSchema.safeParse({
      sourceEventId: `wallet-${spec.walletId}`,
      walletId: spec.walletId,
      label: spec.label,
      chain: spec.chain,
      address: spec.address,
      tags: [spec.category, spec.chain],
      pinned: Boolean(spec.isDefault),
      instrumentId: asset.instrumentId,
      ...(equityUsd !== undefined ? { equityUsd } : {}),
      ...(pnl24hUsd !== undefined ? { pnl24hUsd } : {}),
      ...(positioning ? { positioning } : {}),
      observedAt: nowIso,
      availableAt: nowIso,
    });
    return parsed.success ? parsed.data : null;
  }
}
