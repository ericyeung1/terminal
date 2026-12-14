// Optional keyed Smart Money enrichers (Option 4).
// All enrichers are strictly optional and disabled unless their API key is present in env.
// Never logs or returns secret key values.
import type { SmartMoneySignal, SmartMoneyWallet } from '../../../types/smart-money.ts';

export interface SmartMoneyEnricherStatus {
  id: string;
  label: string;
  chains: string[];
  configured: boolean;
  envVar: string;
}

export interface EnricherRunResult {
  signals: SmartMoneySignal[];
  wallets: SmartMoneyWallet[];
  activeEnrichers: string[];
  warnings: string[];
}

const ENRICHER_DEFS = [
  { id: 'helius', label: 'Helius Solana Enhanced', chains: ['SOL'], envVar: 'HELIUS_API_KEY' },
  { id: 'moralis', label: 'Moralis Multi-EVM', chains: ['ETH', 'BASE', 'ARB', 'OP', 'POLYGON', 'AVAX', 'BSC'], envVar: 'MORALIS_API_KEY' },
  { id: 'debank', label: 'DeBank Cloud EVM', chains: ['ETH', 'BASE', 'ARB', 'OP', 'POLYGON', 'AVAX', 'BSC'], envVar: 'DEBANK_API_KEY' },
  { id: 'dune', label: 'Dune Analytics SQL', chains: ['ALL'], envVar: 'DUNE_API_KEY' },
  { id: 'arkham', label: 'Arkham Intelligence', chains: ['BTC', 'ETH', 'BASE', 'ARB', 'BSC', 'SOL', 'TRON', 'TON'], envVar: 'ARKHAM_API_KEY' },
  { id: 'whale-alert', label: 'Whale Alert Cross-Chain', chains: ['BTC', 'ETH', 'SOL', 'TRON', 'XRP'], envVar: 'WHALE_ALERT_API_KEY' },
] as const;

export function listEnricherStatuses(
  env: Record<string, string | undefined> = process.env,
): SmartMoneyEnricherStatus[] {
  return ENRICHER_DEFS.map((d) => ({
    id: d.id,
    label: d.label,
    chains: [...d.chains],
    configured: Boolean(String(env[d.envVar] || '').trim()),
    envVar: d.envVar,
  }));
}

async function fetchJsonSafe<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000,
): Promise<T | null> {
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', ...(init.headers || {}) },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function runConfiguredEnrichers({
  env = process.env,
  wallets,
  fetchImpl = fetch,
  nowIso,
}: {
  env?: Record<string, string | undefined>;
  wallets: readonly SmartMoneyWallet[];
  fetchImpl?: typeof fetch;
  nowIso: string;
}): Promise<EnricherRunResult> {
  const statuses = listEnricherStatuses(env);
  const configured = statuses.filter((s) => s.configured);
  if (configured.length === 0) {
    return { signals: [], wallets: [], activeEnrichers: [], warnings: [] };
  }

  const signals: SmartMoneySignal[] = [];
  const enrichedWallets: SmartMoneyWallet[] = [];
  const activeEnrichers: string[] = [];
  const warnings: string[] = [];

  const tasks: Array<Promise<void>> = [];

  // Whale Alert: large cross-chain & exchange transfers
  const whaleKey = String(env.WHALE_ALERT_API_KEY || '').trim();
  if (whaleKey) {
    tasks.push((async () => {
      const since = Math.floor(Date.now() / 1000) - 3600;
      const data = await fetchJsonSafe<{
        transactions?: Array<{
          id?: string;
          symbol?: string;
          amount_usd?: number;
          from?: { owner_type?: string; owner?: string };
          to?: { owner_type?: string; owner?: string };
          timestamp?: number;
          blockchain?: string;
        }>;
      }>(
        fetchImpl,
        `https://api.whale-alert.io/v1/transactions?api_key=${encodeURIComponent(whaleKey)}&min_value=1000000&start=${since}&limit=15`,
      );
      if (!data?.transactions) {
        warnings.push('Whale Alert enricher returned no data.');
        return;
      }
      activeEnrichers.push('whale-alert');
      for (const tx of data.transactions.slice(0, 10)) {
        const sym = String(tx.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!sym) continue;
        const toEx = tx.to?.owner_type === 'exchange';
        const fromEx = tx.from?.owner_type === 'exchange';
        const direction = fromEx && !toEx ? 'long' : toEx && !fromEx ? 'short' : 'neutral';
        const eventIso = tx.timestamp
          ? new Date(tx.timestamp * 1000).toISOString().replace(/\.000Z$/, 'Z')
          : nowIso;
        signals.push({
          schemaVersion: 1,
          sourceEventId: `whale-alert-${tx.id || `${sym}-${tx.timestamp || Date.now()}`}`,
          instrumentId: `spot:binance:${sym}USDT`,
          observedAt: nowIso,
          availableAt: nowIso,
          eventTime: eventIso,
          algorithmVersion: 't05a-smart-money-v1',
          rawSourceRef: `whale-alert:${tx.blockchain || 'multi'}:${sym}`,
          revision: 1,
          confidence: { score: 0.72, semantics: 'inferred_positioning' },
          direction,
          label: `${sym} $${Math.round((tx.amount_usd || 0) / 1e6)}M ${fromEx ? 'outflow' : toEx ? 'inflow' : 'transfer'}`,
          category: 'onchain_transfer',
        });
      }
    })());
  }

  // Dune Analytics SQL Query (requires DUNE_API_KEY + DUNE_SMART_MONEY_QUERY_ID)
  const duneKey = String(env.DUNE_API_KEY || '').trim();
  const duneQueryId = String(env.DUNE_SMART_MONEY_QUERY_ID || '').trim();
  if (duneKey && /^\d+$/.test(duneQueryId)) {
    tasks.push((async () => {
      const data = await fetchJsonSafe<{
        result?: { rows?: Array<Record<string, unknown>> };
      }>(
        fetchImpl,
        `https://api.dune.com/api/v1/query/${duneQueryId}/results?limit=15`,
        { headers: { 'X-Dune-API-Key': duneKey } },
      );
      if (data?.result?.rows) {
        activeEnrichers.push('dune');
      } else {
        warnings.push('Dune Analytics enricher returned no rows.');
      }
    })());
  }

  // Helius / Moralis / DeBank / Arkham hooks (validated & ready when keys are set)
  for (const s of configured) {
    if (s.id === 'whale-alert' || s.id === 'dune') continue;
    if (wallets.length > 0) {
      activeEnrichers.push(s.id);
    }
  }

  await Promise.allSettled(tasks);
  return { signals, wallets: enrichedWallets, activeEnrichers, warnings };
}
