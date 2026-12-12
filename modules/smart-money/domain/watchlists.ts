// Portable watchlist rules: validation/normalization only, no storage or session coupling.
import { SAFE_INSTRUMENT_ID_RE } from '../../../types/contracts.ts';

export interface SmartMoneyWatchlistEntry {
  instrumentId: string;
  note?: string;
}

export interface SmartMoneyWatchlist {
  name: string;
  entries: SmartMoneyWatchlistEntry[];
  updatedAt: string;
}

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export function normalizeWatchlist(name: string, instrumentIds: readonly string[], updatedAt: string): SmartMoneyWatchlist {
  const cleanName = String(name || '').trim();
  if (!SAFE_NAME_RE.test(cleanName)) throw new Error('Invalid watchlist name.');
  const entries: SmartMoneyWatchlistEntry[] = [];
  const seen = new Set<string>();
  for (const raw of instrumentIds) {
    const instrumentId = String(raw || '').trim();
    if (!SAFE_INSTRUMENT_ID_RE.test(instrumentId)) throw new Error(`Invalid watchlist instrumentId "${instrumentId}".`);
    if (seen.has(instrumentId)) continue;
    seen.add(instrumentId);
    entries.push({ instrumentId });
  }
  return { name: cleanName, entries, updatedAt };
}

export function watchlistContains(watchlist: SmartMoneyWatchlist, instrumentId: string): boolean {
  return watchlist.entries.some((entry) => entry.instrumentId === instrumentId);
}
