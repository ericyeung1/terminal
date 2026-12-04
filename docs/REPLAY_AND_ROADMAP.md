# Synchronized Bar Replay & Remaining Roadmap

## Implemented Bar Replay Behavior (`public/js/chart-view.js`)
- **Multi-Chart Sync:** Synchronizes multiple chart panes to the smallest timeframe with zero-lookahead OHLC clamping (`clampToTemplate`).
- **Replay Clock Broadcast:** `_emitReplayClock(replay)` is wired into `applyReplayClock()` and `syncReplayBar(opts)` and dispatches the window event `wickline-replay-change`.
- **Replay Date Badge:** Confirmed advancing accurately on every candle step.

## Open / Pending Roadmap Items
1. **Watchlist Replay Sync:** Listen to `wickline-replay-change` in `public/js/quote-list.js` so Watchlist prices reflect the active replay timestamp and advance with each candle.
2. **Point-in-Time News during Replay:** Filter News panel items to `<= replayTimestamp` while Bar Replay is active.
3. **Screener Point-in-Time Replay:** Evaluate screener metrics/prices as of the selected replay timestamp.
4. **Replay Reports Panel:** Confirm layout polish and trade entry/exit arrows on chart.
