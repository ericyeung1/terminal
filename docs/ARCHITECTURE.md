# Wickline Terminal — Architecture

## High-Level Stack
- **Backend:** Single-file Node.js server (`server.mjs`, Node 24) running inside Docker Compose, serving static frontend assets from `public/` and JSON/SSE APIs on port `5173`.
- **Frontend:** Vanilla ES modules (`public/js/*.js`) + TradingView Lightweight Charts + CSS Grid layout (`public/css/style.css`). No frontend bundler step is required; edits to `public/` take effect after `docker compose up -d --build` and a browser hard refresh.

## Layout Architecture (`public/css/style.css`)
`body` uses a 3-column × 3-row CSS Grid:
```css
grid-template-columns: 48px minmax(0, 1fr) var(--wl-w, 420px);
grid-template-rows: 48px minmax(0, 1fr) 28px;
grid-template-areas:
  "top top top"
  "tools chart wl"
  "status status status";
```
- **Watchlist Resizing:** Controlled exclusively via `--wl-w` on `document.documentElement` by `.wl-splitter` in `public/js/quote-list.js` (persisted in `localStorage['wl.width']`, clamped `240px–760px`). Dragging left expands the Watchlist into the chart (`minmax(0, 1fr)`). Legacy inline-width resizing has been removed.

## Key Backend Routes (`server.mjs`)
- **Moomoo OAuth (all wrapped in `handleApi()` error handling):**
  - `GET /api/moomoo-oauth/status` — Current OAuth connection state.
  - `GET /api/moomoo-oauth/login` — Redirects to Moomoo OAuth authorize URL.
  - `GET /api/moomoo-oauth/callback` & `/api/moomoo/oauth/callback` — Exchanges code, reconnects `moomooOAuthStreamer`.
  - `GET /api/moomoo-oauth/stream?symbols=...` — SSE stream (`handleMoomooStream`) attached to `moomooOAuthStreamer`.
  - `GET /api/moomoo-oauth/chart?symbol=...&tf=...` — Historical OHLCV bars via Moomoo OAuth.
  - `GET /api/moomoo-oauth/older?symbol=...&before=...` — Older history paging via Moomoo OAuth.
  - `GET /api/moomoo-oauth/test` — Connection health test.
  - `POST /api/moomoo-oauth/logout` — Explicitly allowed in `routeRequest()`; clears OAuth session and disconnects streamer.
- **Yahoo & Unified Streams:**
  - `GET /api/yahoo/quotes?symbols=...(&asOf=...)` — Batch quote snapshot (live or point-in-time replay) returning `price`, `prevClose`, `change`, `extPrice`, `extChange`, `volume`, `precision`.
  - `GET /api/yahoo/stream?symbols=...` — Unified SSE stream (`handleStream`) attaching `moomooStreamer` (API-key), `moomooOAuthStreamer` (guarded against disconnect races), and Yahoo `streamer`.
- **Health:**
  - `GET /api/health` — Returns app version (`v0.1.24`) and enabled feature flags.
  - `GET /api/test/connection` — Tests API-key `moomooStreamer`.

## Server Reliability Guards (`server.mjs`)
- `MoomooOAuthStreamer.connect()` uses a `_connecting` lock to prevent duplicate WebSocket connections during concurrent attach/test calls.
- `handleStream()` tracks client disconnect state before attaching async OAuth listeners and wraps `res.write()` safely.
- In-memory caches (`_replayQuoteBarCache`, `_yqChartCache`, `replayBarsCache`, `replayScreenerCache`, `replayNewsCache`, `replayCalendarCache`, `moveCache`, `techCache`, `backfilled`) enforce size caps to bound memory usage in long-running containers.
