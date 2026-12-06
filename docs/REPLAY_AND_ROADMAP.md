# Synchronized Bar Replay & Roadmap

## Implemented Bar Replay Behavior (All Resolved)
- **Multi-Chart Sync (`public/js/chart-view.js`):** Synchronizes multiple chart panes to the smallest timeframe with zero-lookahead OHLC clamping (`clampToTemplate`).
- **Replay Clock Broadcast (`public/js/chart-view.js`):** `_emitReplayClock(replay)` dispatches `wickline-replay-change` from `applyReplayClock()` and `syncReplayBar(opts)`, keeping the Replay date badge synced on every step.
- **Watchlist Replay Sync (`public/js/quote-list.js`, `server.mjs`):** Listens to `wickline-replay-change`, pauses live `QuoteStream` ticks during replay, shows `.wl-replay-badge`, and fetches `/api/yahoo/quotes?asOf=<clock>` (with `US.` prefix stripping, 12s timeout, and `YAHOO_HOSTS` fallback).
- **Point-in-Time News & Calendar (`public/js/news.js`, `server.mjs`):** Listens to `wickline-replay-change`, passes `asOf` to `/api/news` and `/api/calendar`, pauses live polling, strips future actual/surprise values, and anchors relative timestamps to `window.__wicklineReplayClock`.
- **Screener Point-in-Time Replay (`public/js/screener.js`, `server.mjs`):** Listens to `wickline-replay-change`, passes `asOf` to `/api/screener`, pauses live refresh while simulated, and displays clean UTF-8 loading/badge text.
- **Replay Reports Panel (`public/js/replay-report.js`):** Bottom panel with Current/Saved tabs, performance stats grid, CSV/JSON export, clickable trade rows (`window.__reviewReplayTrade`), and empty-session guard (`report.stats?.totalTrades > 0`).

## Open / Pending Roadmap Items
- None currently open for Bar Replay.
