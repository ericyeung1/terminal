# Wickline — Multi-Chart Synchronized Bar Replay & Live Terminal (Docker Edition)

Patched build of [keptaduona/wickline](https://github.com/keptaduona/wickline) (MIT License) with **multi-chart bar replay synchronized to the smallest timeframe**, exact price parity across `4H`/`1D`/`1W`/`1M` (with or without Extended Hours), Moomoo OAuth + Yahoo live extended-hours streaming, aligned multi-timeframe crosshairs, and a draggable replay control panel.

## Latest Updates (v0.1.24)

- **Watchlist Extended-Hours & Volume Parity (Yahoo + Moomoo):**
  - During US Regular Trading Hours (RTH), live ticks update `Last` and `Chg%`.
  - Outside US RTH, `Last` and `Chg%` lock to the regular-session close while live pre-market/after-hours prices stream to `Ext` and `Ext%` (relative to RTH close) along with daily `Vol`.
  - Enriched Moomoo Watchlist rows with live after-hours/pre-market `Ext`, `Ext%`, and `Vol`, plus a 10-second batch `/api/yahoo/quotes` refresh alongside WebSocket ticks so quieter after-hours stocks (`LITE`, `DELL`, `CRWD`, `SMMT`, `ANT`, etc.) stay current.
- **Chart Extended-Hours Price Line:**
  - Automatically seeds the dashed `Pre`/`Post` price line and legend readout on chart load for both Yahoo and Moomoo stock/ETF charts.
  - Ignores out-of-RTH `REGULAR_SESSION` heartbeat clears so the `Post`/`Pre` line no longer flickers or disappears.
- **Resizable Watchlist Panel:**
  - Replaced the fixed `310px` Watchlist grid column with `var(--wl-w, 420px)` and a left-edge drag splitter (`.wl-splitter`) that expands smoothly left into the chart and persists your preferred width in `localStorage`.
- **Bar Replay Clock Sync:**
  - Wired `_emitReplayClock` into `applyReplayClock()` and `syncReplayBar()` (`wickline-replay-change` event) so the Bar Replay date badge advances accurately on every step.
- **Moomoo OAuth Source:**
  - Added OAuth-based Moomoo integration alongside the existing API-key Moomoo source.

## Previous Highlights (v5)

- **Fixed `4H` vs `1D`/`1W` Price Mismatch (`54.25` vs `53.47`):**
  - Higher-timeframe panes consume open lower-timeframe panes of the same symbol directly (and match the driver's exact timeframe & session grid for other symbols), so `4H`, `1D`, and `1W` display the exact same price on every step.
  - Keeps the zero-lookahead OHLC consistency clamp (`clampToTemplate`) so pre-market/after-hours spikes can never exceed the official closed `1D`/`1W` bar's High/Low and shrink when the candle closes.

## Quick Start (Windows PowerShell)

1. Open PowerShell inside the `project\terminal` folder.
2. Rebuild and start the container:
   ```powershell
   docker compose up -d --build
   ```
3. Hard-refresh your browser (`Ctrl+Shift+R`) at **http://localhost:5173**.
4. *(Optional)* Run the unit tests inside the container:
   ```powershell
   docker exec wickline node test/multi-replay.test.mjs
   ```
