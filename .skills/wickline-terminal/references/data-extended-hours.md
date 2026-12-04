# Datafeeds & Extended-Hours Behavior

## Session Rules (US Equities & ETFs)
- **US Regular Trading Hours (RTH):** Mon–Fri, 09:30–16:00 `America/New_York` (`mins >= 570 && mins < 960`).
- **YahooLive Session Field:** The actual session field on Yahoo ticks is `t.m` (NOT `t.mh`):
  - `0` = Pre-market (04:00–09:30 ET)
  - `1` = Regular Session (`REGULAR_SESSION`, 09:30–16:00 ET)
  - `2` = After-hours (16:00–20:00 ET)
  - `3` = Overnight (20:00–04:00 ET)
- **Watchlist Display Contract:**
  - **During US RTH:** Live ticks update `Last` and `Chg%`.
  - **Outside US RTH:** `Last` and `Chg%` remain locked to the regular-session close. Live pre-market/after-hours prices stream into `Ext` and `Ext%` (calculated relative to RTH close: `((ext - rthClose) / rthClose) * 100`).

## Watchlist Streaming (`public/js/datafeed.js`)
- **Yahoo Rows (`startYahoo`):**
  - Subscribes to `yahooLive` for instant WebSocket ticks and ignores out-of-RTH `REGULAR_SESSION` (`t.m === 1`) heartbeat ticks.
  - Polls `/api/yahoo/quotes` every **10 seconds** so quieter after-hours stocks (`LITE`, `CRWD`, `SMMT`, etc.) stay fresh.
- **Moomoo Rows (`startMoomoo`):**
  - `moomooOAuthStreamer` pushes regular-session prices (`m: 1`) after hours without extended-hours ticks or daily volume.
  - `startMoomoo()` enriches each Moomoo US ticker with:
    1. `yahooLive` subscriptions for instant pre/post-market `Ext` & `Ext%` ticks.
    2. A **10-second** batch poll of `/api/yahoo/quotes` (`pollMoomooExt`) for `extPrice`, `extChange`, and `volume`.
    3. Guard against Moomoo SSE overwriting live `Ext` with `rthClose` outside RTH.

## Chart Extended-Hours Behavior (`public/js/chart-view.js`, `public/js/datafeed.js`, `server.mjs`)
- **TradingView-Style `EXT` Toggle:**
  - Bottom-right `.ext-toggle` pill on non-crypto charts (and right-click menu item `Extended Hours (EXT)`) toggles `extendedHours.on` (persisted in `localStorage`).
  - Controls intraday extended-hours **candles** (`prepost=1` on Yahoo, `extended_time=1` on Moomoo, covering 04:00–20:00 ET).
- **Price Lines (`applyExtLine()`):**
  - **Green dashed `Close` line (`#26A69A`):** Always shown on non-crypto charts at the regular-market close price (`meta.price`, seeded from `/api/yahoo/quotes`).
  - **Red dashed `Pre` / `Post` line (`#E5484D`):** Always shown outside RTH at `ext.price` along with the legend readout, even when `EXT` candles are toggled off.
- **Live Chart Streaming & Timezones:**
  - `YahooFeed.subscribe()` ignores out-of-RTH `REGULAR_SESSION` (`t.m === 1`) heartbeats for US equities, keeps updating `setExtended()` on all non-RTH ticks (even while building intraday extended-hours candles), and subscribes Moomoo charts to their clean ticker on `yahooLive`.
  - `moomooChart()` in `server.mjs` shifts intraday bar timestamps to exchange local time (`America/New_York` for US, `Asia/Hong_Kong` for HK) and sets `meta.tzOffset` so Moomoo timestamps align with Yahoo and TradingView.
