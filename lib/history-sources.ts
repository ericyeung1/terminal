// Where downloaded history comes from (lib/history.mjs keeps it in lib/history-store.ts):
//  - Binance and Binance Futures: Binance's public archive (data.binance.vision), one zip per symbol,
//    interval and finished month, with a SHA-256 checksum; the current month from the REST API.
//  - Alpaca (US stocks and ETFs, with the user's own free key): 1-minute bars since 2016.

import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import type { OHLCVBar } from '../types/market.ts';
import { monthBounds } from './history-store.ts';
import { tzOffset } from './tz.ts';

const UA = 'Wickline (https://github.com/keptaduona/wickline)';

export type BinanceProvider = 'binance' | 'binancef';

export interface FetchOptions {
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  now?: number;
}

export interface MonthDownloadResult {
  bars: OHLCVBar[];
  complete: boolean;
  bytes: number;
}

export interface AlpacaKeys {
  keyId: string;
  secret: string;
}

export function unzipFirst(buf: Buffer): Buffer {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('Not a zip file');
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('Bad zip directory');
  const method = buf.readUInt16LE(cd + 10);
  const size = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('Bad zip entry');
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return zlib.inflateRawSync(data);
  throw new Error(`Unsupported zip compression ${method}`);
}

interface BinanceConfig {
  archive: string;
  rest: string[];
  klines: string;
}

const BINANCE: Record<BinanceProvider, BinanceConfig> = {
  binance: { archive: 'spot', rest: ['https://data-api.binance.vision', 'https://api.binance.com'], klines: '/api/v3/klines' },
  binancef: { archive: 'futures/um', rest: ['https://fapi.binance.com'], klines: '/fapi/v1/klines' },
};

export const isBinanceProvider = (p: string): p is BinanceProvider => Object.hasOwn(BINANCE, p);

export function binanceArchiveUrl(provider: BinanceProvider, symbol: string, interval: string, ym: string): string {
  return `https://data.binance.vision/data/${BINANCE[provider].archive}/monthly/klines/${symbol}/${interval}/${symbol}-${interval}-${ym}.zip`;
}

export function parseBinanceCsv(text: string): OHLCVBar[] {
  const out: OHLCVBar[] = [];
  for (const line of String(text).split('\n')) {
    const f = line.split(',');
    const t = Number(f[0]);
    if (!Number.isFinite(t) || f.length < 6) continue;
    out.push({ time: Math.floor(t > 1e14 ? t / 1e6 : t / 1e3), open: +f[1], high: +f[2], low: +f[3], close: +f[4], volume: +f[5] });
  }
  return out;
}

const UNIT_SEC: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 };

const intervalSec = (iv: string): number => {
  const m = /^(\d+)([mhdw])$/.exec(iv);
  return m ? +m[1] * UNIT_SEC[m[2]] : 0;
};

const withTimeout = (signal: AbortSignal | undefined, ms: number): AbortSignal =>
  (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((res, rej) => {
  if (signal?.aborted) { rej(signal.reason); return; }
  const onAbort = (): void => { clearTimeout(t); rej(signal?.reason); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); res(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

async function getJsonFrom<T>(fetchFn: typeof fetch, urls: string[], signal?: AbortSignal): Promise<T> {
  let last: unknown;
  for (const url of urls) {
    try {
      const r = await fetchFn(url, { headers: { 'User-Agent': UA }, signal: withTimeout(signal, 20000) });
      if (r.ok) return (await r.json()) as T;
      last = Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
      if (r.status === 400) break;
    } catch (e) {
      if (signal?.aborted) throw e;
      last = e;
    }
  }
  throw last;
}

type BinanceKlineRow = [number, string | number, string | number, string | number, string | number, string | number, ...unknown[]];

export async function binanceRest(
  provider: BinanceProvider,
  symbol: string,
  interval: string,
  startSec: number,
  endSec: number,
  { fetchFn = fetch, signal }: FetchOptions = {},
): Promise<OHLCVBar[]> {
  const cfg = BINANCE[provider];
  const step = intervalSec(interval);
  const out: OHLCVBar[] = [];
  let from = startSec;
  while (from < endSec) {
    const q = `${cfg.klines}?symbol=${symbol}&interval=${interval}&startTime=${from * 1000}&endTime=${endSec * 1000 - 1}&limit=1000`;
    const rows = await getJsonFrom<BinanceKlineRow[]>(fetchFn, cfg.rest.map((h) => h + q), signal);
    for (const k of rows) out.push({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] });
    if (rows.length < 1000) break;
    from = Math.floor(rows[rows.length - 1][0] / 1000) + step;
  }
  return out;
}

export async function binanceFirstBar(
  provider: BinanceProvider,
  symbol: string,
  interval: string,
  opts: FetchOptions = {},
): Promise<number | null> {
  const cfg = BINANCE[provider];
  const rows = await getJsonFrom<BinanceKlineRow[]>(
    opts.fetchFn || fetch,
    cfg.rest.map((h) => `${h}${cfg.klines}?symbol=${symbol}&interval=${interval}&startTime=0&limit=1`),
    opts.signal,
  );
  return rows.length ? Math.floor(rows[0][0] / 1000) : null;
}

export async function binanceMonth(
  provider: BinanceProvider,
  symbol: string,
  interval: string,
  ym: string,
  { fetchFn = fetch, now = Date.now() / 1000, signal }: FetchOptions = {},
): Promise<MonthDownloadResult> {
  const { start, end } = monthBounds(ym);
  if (end > now - 3600) {
    const bars = await binanceRest(provider, symbol, interval, start, Math.min(end, Math.floor(now)), { fetchFn, signal });
    return { bars, complete: end <= now - intervalSec(interval), bytes: bars.length * 60 };
  }
  const url = binanceArchiveUrl(provider, symbol, interval, ym);
  const r = await fetchFn(url, { headers: { 'User-Agent': UA }, signal: withTimeout(signal, 120000) });
  if (r.status === 404) {
    const bars = await binanceRest(provider, symbol, interval, start, end, { fetchFn, signal });
    return { bars, complete: true, bytes: bars.length * 60 };
  }
  if (!r.ok) throw Object.assign(new Error(`Binance archive: HTTP ${r.status}`), { status: r.status });
  const zip = Buffer.from(await r.arrayBuffer());
  const sum = await fetchFn(`${url}.CHECKSUM`, { headers: { 'User-Agent': UA }, signal: withTimeout(signal, 20000) })
    .then((x) => (x.ok ? x.text() : ''))
    .catch(() => '');
  const want = /^[0-9a-f]{64}/i.exec(sum.trim())?.[0];
  if (want && createHash('sha256').update(zip).digest('hex') !== want.toLowerCase()) throw new Error('Binance archive: checksum mismatch');
  return { bars: parseBinanceCsv(unzipFirst(zip).toString('utf8')), complete: true, bytes: zip.length };
}

export const nyOffset = (t: number): number => tzOffset('America/New_York', t) ?? -18000;

export function inUsSession(t: number, ext = false): boolean {
  const local = (((t + nyOffset(t)) % 86400) + 86400) % 86400;
  return ext ? local >= 4 * 3600 && local < 20 * 3600 : local >= 9.5 * 3600 && local < 16 * 3600;
}

export const ALPACA_SINCE = Date.UTC(2016, 0, 1) / 1000;

export function alpacaSymbol(yahoo: string): string | null {
  return /^[A-Z]{1,5}(-[A-Z])?$/.test(yahoo) ? yahoo.replace('-', '.') : null;
}

const alpacaCalls: number[] = [];
async function alpacaPace(signal?: AbortSignal): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (alpacaCalls.length && now - alpacaCalls[0] > 60000) alpacaCalls.shift();
    if (alpacaCalls.length < 190) { alpacaCalls.push(now); return; }
    await sleep(60000 - (now - alpacaCalls[0]) + 50, signal);
  }
}

interface AlpacaResponse {
  bars?: Array<{ t: string; o: number; h: number; l: number; c: number; v: number }>;
  next_page_token?: string | null;
}

export async function alpacaBars(
  symbol: string,
  startSec: number,
  endSec: number,
  keys: AlpacaKeys,
  { fetchFn = fetch, now = Date.now() / 1000, signal }: FetchOptions = {},
): Promise<OHLCVBar[]> {
  const end = Math.min(endSec, Math.floor(now - 16 * 60));
  const out: OHLCVBar[] = [];
  if (end <= startSec) return out;
  let page: string | null = null;
  for (let k = 0; k < 500; k++) {
    const q = new URLSearchParams({
      timeframe: '1Min',
      start: new Date(startSec * 1000).toISOString(),
      end: new Date(end * 1000).toISOString(),
      limit: '10000',
      adjustment: 'split',
      feed: 'sip',
      sort: 'asc',
    });
    if (page) q.set('page_token', page);
    await alpacaPace(signal);
    const r = await fetchFn(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol)}/bars?${q}`, {
      headers: { 'APCA-API-KEY-ID': keys.keyId, 'APCA-API-SECRET-KEY': keys.secret, 'User-Agent': UA },
      signal: withTimeout(signal, 30000),
    });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('Alpaca refused the key'), { code: 'alpaca-auth', status: r.status });
    if (r.status === 429) { await sleep(5000, signal); k--; continue; }
    if (r.status === 422 || r.status === 404) return out;
    if (!r.ok) throw Object.assign(new Error(`Alpaca: HTTP ${r.status}`), { status: r.status });
    const j = (await r.json()) as AlpacaResponse;
    for (const b of j.bars || []) out.push({ time: Math.floor(Date.parse(b.t) / 1000), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
    page = j.next_page_token || null;
    if (!page) break;
  }
  return out;
}

export async function alpacaMonth(
  symbol: string,
  ym: string,
  keys: AlpacaKeys,
  opts: FetchOptions = {},
): Promise<MonthDownloadResult> {
  const now = opts.now ?? Date.now() / 1000;
  const { start, end } = monthBounds(ym);
  const bars = await alpacaBars(symbol, start, end, keys, { ...opts, now });
  return { bars, complete: end <= now - 16 * 60, bytes: bars.length * 60 };
}
