# Wickline — Multi-Chart Synchronized Bar Replay (Docker Edition v5)

Patched build of [keptaduona/wickline](https://github.com/keptaduona/wickline) (MIT License) with **multi-chart bar replay synchronized to the smallest timeframe**, exact price parity across `4H`/`1D`/`1W`/`1M` (with or without Extended Hours), aligned multi-timeframe crosshairs, and a draggable replay control panel.

## What Changed in v5

- **Fixed `4H` vs `1D`/`1W` Price Mismatch (`54.25` vs `53.47`):**
  - When Extended Hours was enabled on `4H` (`04:00`, `08:00`, `12:00`, `16:00`), v4 bypassed the open `4H` pane and fell back to regular-session `1H` (`09:30`, `10:30`, `11:30`, `12:30`), which closed 30 minutes behind `12:00 EST` (`11:30` = `53.47` instead of `12:00` = `54.25`).
  - Higher-timeframe panes now always consume open lower-timeframe panes of the same symbol directly (and match the driver's exact timeframe & session grid for other symbols), so `4H`, `1D`, and `1W` display the exact same price on every step.
  - Keeps the zero-lookahead OHLC consistency clamp (`clampToTemplate`) so pre-market/after-hours spikes can never exceed the official closed `1D`/`1W` bar's High/Low and shrink when the candle closes.

## Quick Start (Windows PowerShell)

1. Extract `wickline-multi-replay-v5.zip` and open PowerShell inside the `wickline` folder.
2. Rebuild and start the container:
   ```powershell
   docker compose up -d --build
   ```
3. Hard-refresh your browser (`Ctrl+Shift+R`) at **http://localhost:5173**.
4. *(Optional)* Run the unit tests inside the container:
   ```powershell
   docker exec wickline node test/multi-replay.test.mjs
   ```
