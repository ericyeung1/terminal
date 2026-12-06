# Wickline — Multi-Chart Synchronized Bar Replay & Live Terminal (Docker Edition)

Patched build of [keptaduona/wickline](https://github.com/keptaduona/wickline) (MIT License) with **multi-chart bar replay synchronized to the smallest timeframe**, exact price parity across `4H`/`1D`/`1W`/`1M` (with or without Extended Hours), Moomoo OAuth + Yahoo live extended-hours streaming, aligned multi-timeframe crosshairs, and a draggable replay control panel.

## Latest Updates (v0.1.24)

- **Watchlist Extended-Hours & Volume Parity (Yahoo + Moomoo):**
  - During US Regular Trading Hours (RTH), live ticks update `Last` and `Chg%`.
  - Outside US RTH, `Last` and `Chg%` lock to the regular-session close while live pre-market/after-hours prices stream to `Ext` and `Ext%` (relative to RTH close) along with daily `Vol`.
  - Enriched Moomoo Watchlist rows with live after-hours/pre-market `Ext`, `Ext%`, and `Vol`, plus a 10-second batch `/api/yahoo/quotes` refresh alongside WebSocket ticks so quieter after-hours stocks (`LITE`, `DELL`, `CRWD`, `SMMT`, `ANT`, etc.) stay current.
- **Dynamic Chart Price Line & Extended-Hours Line:**
  - Live/RTH price line automatically switches **green** (`CANDLES.up`) when the active bar is up (`close >= open`) and **red** (`CANDLES.down`) when dropping (`close < open`), across both stock/ETF and crypto charts.
  - Automatically seeds the dashed `Pre`/`Post` price line and legend readout on chart load for both Yahoo and Moomoo stock/ETF charts, ignoring out-of-RTH `REGULAR_SESSION` heartbeat clears so the line no longer flickers or disappears.
- **Full Bar Replay Suite (Resolved):**
  - **Clock Sync:** `_emitReplayClock` broadcasts `wickline-replay-change` from `applyReplayClock()` and `syncReplayBar()`.
  - **Watchlist Replay Sync:** Pauses live ticks during replay, displays `.wl-replay-badge`, and fetches point-in-time quotes via `/api/yahoo/quotes?asOf=<clock>` (with `US.` prefix normalization for Moomoo symbols).
  - **Point-in-Time News & Calendar:** Filters headlines and economic/earnings releases to `<= replayTimestamp` via `asOf` and anchors relative timestamps to `window.__wicklineReplayClock`.
  - **Screener Point-in-Time Replay:** Evaluates screener rows and technicals as of the active replay date via `/api/screener?asOf=<clock>`.
  - **Replay Reports Panel:** Bottom panel with Current/Saved tabs, performance stats grid, CSV/JSON export, clickable trade rows, and an empty-session guard.
- **Resizable Watchlist Panel:**
  - Replaced the fixed `310px` Watchlist grid column with `var(--wl-w, 420px)` and a left-edge drag splitter (`.wl-splitter`) that expands smoothly left into the chart and persists width in `localStorage`. Removed legacy inline-width resize handler.
- **Moomoo OAuth & Server Reliability (`server.mjs`):**
  - Added OAuth-based Moomoo integration alongside the existing API-key Moomoo source.
  - Allowed `POST /api/moomoo-oauth/logout` in `routeRequest()`, wrapped all OAuth routes in `handleApi()` error handling, added a connection lock to `MoomooOAuthStreamer.connect()`, decoupled extended-hours pushes from `last_price`, fixed SSE disconnect race conditions in `handleStream()`, and added size caps to in-memory caches.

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
