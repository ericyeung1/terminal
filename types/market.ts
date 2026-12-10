// Shared domain contracts for Wickline Terminal.
// Time units are always stated explicitly:
// - `time` / `utcTime` / `timeSec`: Unix epoch seconds (integer).
// - `timestampMs` / `updatedMs`: Unix epoch milliseconds (integer).

export type ProviderId =
  | 'yahoo'
  | 'moomoo'
  | 'moomoo-oauth'
  | 'binance'
  | 'binancef'
  | 'coinbase'
  | 'alpaca'
  | 'twelvedata'
  | 'oanda';

export type Session = 'pre' | 'rth' | 'post' | 'overnight' | 'closed' | '24x7';

export type TimeframeUnit = 'm' | 'h' | 'D' | 'W' | 'M';

export interface Timeframe {
  /** Canonical identifier, e.g. "1m", "5m", "1h", "4h", "1D", "1W", "1M". */
  id: string;
  /** Duration of one bar in seconds (exact for intraday, nominal for D/W/M). */
  sec: number;
  unit?: TimeframeUnit;
  mult?: number;
}

export interface Instrument {
  /** Qualified symbol, e.g. "YAHOO:AAPL", "MOOMOO:NVDA", "BINANCE:BTCUSDT". */
  symbol: string;
  /** Raw ticker without provider prefix, e.g. "AAPL", "BTCUSDT". */
  ticker: string;
  provider: ProviderId;
  name?: string;
  exchange?: string;
  currency?: string;
  assetClass?: 'equity' | 'etf' | 'crypto' | 'forex' | 'index' | 'future' | 'option';
  /** Exchange IANA timezone, e.g. "America/New_York". */
  timezone?: string;
}

export interface OHLCVBar {
  /** Bar open timestamp in Unix seconds (exchange-shifted on chart axis, or UTC in raw history stores). */
  time: number;
  /** Exact provider bar-open instant in UTC Unix seconds, when available. */
  utcTime?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Quote {
  symbol: string;
  provider?: ProviderId;
  price: number;
  prevClose?: number | null;
  change?: number | null;
  changePct?: number | null;
  volume?: number | null;
  extPrice?: number | null;
  extChange?: number | null;
  extChangePct?: number | null;
  extVolume?: number | null;
  session?: Session;
  marketState?: string;
  precision?: number;
  /** Quote observation time in Unix milliseconds. */
  timestampMs?: number;
}

export interface EmbedMarker {
  id?: string;
  /** Bar timestamp in Unix seconds. */
  time: number;
  position: 'aboveBar' | 'belowBar' | 'inBar';
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square';
  color: string;
  text?: string;
  size?: number;
}

export interface RegisteredModuleSummary {
  name: string;
  routes: string[];
  markers: boolean;
}

export interface HealthResponse {
  app: 'wickline';
  version: string | null;
  apiVersion: 'v1';
  features: string[];
  modules: RegisteredModuleSummary[];
}
