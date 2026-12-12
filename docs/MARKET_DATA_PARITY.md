# Market-Data Parity & StratLab Contract Alignment (Stage T07)

This document records Terminal's market-data normalization guarantees, fixture coverage (`types/fixtures/market-data-parity-v1.json`, `test/t07-market-data-parity.test.ts`), and known differences compared to StratLab's canonical research bar contract (`CanonicalBarSchema` in `types/contracts.ts`).

## Verified Parity Invariants

1. **Calendars & DST (`lib/market-data-parity.ts`, `lib/tz.ts`, `public/js/time-adapter.js`):**
   - US equities/ETFs map to `XNYS` (`America/New_York`) with historical per-bar DST offsets (`-18000` EST, `-14400` EDT).
   - HK equities map to `XHKG` (`Asia/Hong_Kong`, `+28800`).
   - Crypto spot/perpetuals map to `24X7` (`UTC`, `0`).
   - Forex maps to `FX24X5`.
2. **Partial vs. Final Bars (`classifyBarStatus`):**
   - A bar opening at `openUtcSec` with width `spacingSec` is classified as `partial` while `openUtcSec + spacingSec > nowUtcSec` and `final` once `nowUtcSec >= openUtcSec + spacingSec`.
   - `services/history.mjs` (`noteYahoo`) never persists forming (`partial`) bars to local disk history.
3. **Corporate Actions & Adjustment Safety (`stitchBarSeries`, `AdjustmentMismatchError`):**
   - Provider adjustment modes are explicitly tagged on every chart response (`meta.adjustments`):
     - Yahoo equities/ETFs (`indicators.quote[0]`): `'split'`
     - Alpaca US equity history (`adjustment=split`): `'split'`
     - Moomoo equities (`autype=1`, forward-adjusted): `'split+dividend'`
     - Crypto / Forex: `'none'`
   - `stitchBarSeries()` refuses by default (`AdjustmentMismatchError`) to stitch histories with different adjustment modes. Combining mismatched histories requires explicit opt-in (`allowMixed: true`), which sets `adjustments: 'mixed'`, `mixedAdjustments: true`, and emits a disclosure warning naming both providers and modes.
4. **Session Scope (`inferSessionScope`):**
   - Intraday equities without extended hours -> `'rth'`
   - Intraday equities with `prepost=1` -> `'extended'`
   - Daily equities -> `'rth'` (Yahoo daily bars represent regular session even when `prepost=1` is requested)
   - Crypto & Forex -> `'24x7'`
5. **Time Units (`assertChartBarSeconds`, `public/js/time-adapter.js`):**
   - Chart bar timestamps (`time`, `utcTime`) are strictly integer Unix epoch **seconds** (`< 1e11`). Passing Unix epoch milliseconds (`>= 1e11`) throws a `RangeError`.
   - Moomoo millisecond `time_key` values are explicitly converted to integer Unix seconds before bar construction.
   - Canonical cross-platform `CanonicalBar` wire objects use RFC3339 UTC strings (`openTime`, `closeTime`, `retrievedAt`).
6. **Provider Fallback Provenance (`resolveProviderWithFallback`, `services/history.mjs`):**
   - Any fallback records the actual serving `provider`, the `requestedProvider`, `fallbackUsed`, `fallbackChain` (provider + failure reason), `adjustments`, and `retrievedAt`.
   - When `yahooOlder` falls back from Alpaca (e.g., `alpaca-auth`) to Yahoo cached history, the response explicitly records `source: 'yahoo'`, `fallbackFrom: 'alpaca'`, `fallbackUsed: true`, and `adjustments: 'split'`.

## Documented Differences from StratLab Output

Because Terminal serves interactive Lightweight Charts while StratLab runs deterministic research backtests, the following deliberate differences remain and are documented at the adapter boundary (`toCanonicalBar` in `lib/market-data-parity.ts`):

1. **Chart `time` vs. Canonical `openTime`:**
   - Terminal chart responses keep `bar.time` shifted by exchange offset for Lightweight Charts rendering while carrying exact UTC epoch seconds in `bar.utcTime`.
   - StratLab consumes `CanonicalBar` with UTC RFC3339 `openTime`/`closeTime` (`toCanonicalBar()` converts from `bar.utcTime`, never shifted `bar.time`).
2. **Moomoo vs. Yahoo Corporate-Action Adjustment:**
   - Moomoo uses `autype=1` (`split+dividend` forward-adjusted), whereas Yahoo `quote[0]` and Alpaca use `'split'` adjustment. Terminal never silently stitches Moomoo bars onto Yahoo/Alpaca history; cross-provider comparisons must account for cash dividends.
3. **Overnight Candles:**
   - Moomoo US charts with `EXT` enabled merge overnight (`extended_time=2`, 20:00–04:00 ET) candles on `cur-kline` and history pages; Yahoo chart endpoints stop at 20:00 ET (no overnight candles, only live `t.m === 3` ticks).
4. **Bad-Print Spike Clipping & FX Repair:**
   - Terminal's Yahoo intraday pipeline runs `cleanSpikes()` and `fixFxDailyCloses()`/`fixFxIntradayBars()` for visual chart legibility; StratLab research datasets should read canonical unclipped vendor feeds or snapshot exports when auditing raw print anomalies.
