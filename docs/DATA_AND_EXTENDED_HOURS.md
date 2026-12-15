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
  - `moomooOAuthStreamer` pushes regular-session prices (`m: 1`) plus pre/after/overnight ticks (`m: 0/2/3`) from the Moomoo QUOTE push; daily volume still comes from the Yahoo poll.
  - `startMoomoo()` enriches each Moomoo US ticker with:
    1. `yahooLive` subscriptions for instant pre/post-market `Ext` & `Ext%` ticks.
    2. A **10-second** batch poll of `/api/yahoo/quotes` (`pollMoomooExt`) for `extPrice`, `extChange`, and `volume`.
    3. Guard against Moomoo SSE overwriting live `Ext` with `rthClose` outside RTH.

## Chart Extended-Hours Behavior (`public/js/chart-view.js`, `public/js/datafeed.js`, `server.mjs`)
- **TradingView-Style `EXT` Toggle:**
  - Bottom-right `.ext-toggle` pill on non-crypto charts (and right-click menu item `Extended Hours (EXT)`) toggles `extendedHours.on` (persisted in `localStorage`).
  - Controls intraday extended-hours **candles** (`prepost=1` on Yahoo, `extended_time=1` plus a merged `extended_time=2` call for overnight on Moomoo, covering 04:00–20:00 ET).
- **Price Lines (`applyExtLine()`, `resolvePriceLineState()`):**
  - **During US RTH (and always for Crypto, Non-US/24h symbols, or Replay):** Uses Lightweight Charts' native `priceLineVisible: true` + `lastValueVisible: true` colored dynamically to `CANDLES.up` / `CANDLES.down` (matching the active bar / Heikin Ashi bar), so the horizontal price line, candle close, right-axis badge, and `Countdown` stay pixel-aligned with zero drift. Any stale pre-market quote is cleared immediately at 09:30:00 ET (exact-second session check + 1s session-transition watcher).
  - **Outside US RTH (US equities with an extended-hours quote):** Hides the native price line/last-value label and draws exactly two TradingView-aligned dashed lines: a session-colored extended-hours line (`Pre` amber `#FF9800`, `Post` blue `#2962FF`, `Overnight` purple `#A855F7`) at `ext.price` and a bar-colored `Close` line at `meta.price`. When no extended-hours quote exists (e.g. weekends/holidays), falls back to the single native price line to avoid duplicate axis labels.
- **Live Chart Streaming & Timezones:**
  - `YahooFeed.subscribe()` ignores out-of-RTH `REGULAR_SESSION` (`t.m === 1`) heartbeats for US equities using exact-second `isUsRthNow()`, keeps updating `setExtended()` on all non-RTH ticks (even while building intraday extended-hours candles), and subscribes Moomoo charts to their clean ticker on `yahooLive`.
  - `moomooChart()` in `server.mjs` shifts intraday bar timestamps to exchange local time (`America/New_York` for US, `Asia/Hong_Kong` for HK) and sets `meta.tzOffset` so Moomoo timestamps align with Yahoo and TradingView.

## Moomoo Overnight & Extended Sessions
- **Overnight window:** 20:00-04:00 ET (Blue Ocean ATS), Sunday-Thursday. Needs US overnight quote permission on the Moomoo account; without it `overnight` data is missing or the call returns `permission_denied`.
- **Quote push (`MoomooOAuthStreamer`, `server.mjs`):** emits `data.pre_market` (`m: 0`), `data.after_market` (`m: 2`), and `data.overnight` (`m: 3`) independently of `last_price` (`m: 1`), using each object `price`, `volume` and `data_time_ms`. Objects older than 15 minutes are skipped. These feed Moomoo watchlist rows (`Ext` / `Ext%`) through `/api/moomoo-oauth/stream`. The chart red line still comes from `yahooLive`.
- **Overnight candles (`moomooChart()`):** for US symbols with EXT on, a second `cur-kline` call with `extended_time=2` is merged into the `extended_time=1` bars (`moomooMergeBars`, keyed by `utcTime`). Failures are logged as `[Moomoo] overnight cur-kline failed:` and ignored. Live refreshes (`live=1`) include overnight too.
- **Limit:** older paging (`history-kline`) still uses `extended_time=1`, so overnight bars are not backfilled past the latest `cur-kline` window (370 bars).
- **Not implemented:** WebSocket `KLINE` push for live overnight candles (subscribe format not yet confirmed from the Moomoo docs).

## Yahoo Overnight Limits
- Yahoo chart bars stop at 20:00 ET even with `includePrePost=true`; Yahoo quote pages state the chart does not reflect the overnight price. Only live ticks with `t.m === 3` exist, so Yahoo charts show the red `Overnight` line but no overnight candles.
- Possible future work: merge Moomoo overnight bars into Yahoo charts when Moomoo OAuth is connected. Re-test the Yahoo chart endpoint after exchange 23-hour trading starts (scheduled December 2026).

## Hosting Notes (estimates, not measured)
- Server is plain Node 22+ with no native dependencies; official `node` images support arm64 (prefer a Debian `node:22-slim` base over Alpine on ARM).
- Upstream sockets close 30 s after the last browser leaves, so an idle 24/7 server moves almost no data. About 2 h/day of use is roughly 1-3.5 GB/month of egress.
- Persist `WICKLINE_DATA_DIR` (default `~/.wickline`) as a volume: it holds Moomoo OAuth tokens and downloaded history.
- The server has no login; put it behind a VPN or auth proxy before exposing it. Moomoo OAuth redirect URI must match the cloud URL.

