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
- **Watchlist Resizing:** Controlled exclusively via `--wl-w` on `document.documentElement` by `.wl-splitter` in `public/js/quote-list.js` (persisted in `localStorage['wl.width']`, clamped `240px–760px`). Dragging left expands the Watchlist into the chart (`minmax(0, 1fr)`). Do **not** set inline `wl.style.width`, which causes right-side overflow.

## Key Backend Routes (`server.mjs`)
- **Moomoo OAuth:**
  - `GET /api/moomoo-oauth/status` — Current OAuth connection state.
  - `GET /api/moomoo-oauth/login` — Redirects to Moomoo OAuth authorize URL.
  - `GET /api/moomoo-oauth/callback` & `/api/moomoo/oauth/callback` — Exchanges code, reconnects `moomooOAuthStreamer`.
  - `GET /api/moomoo-oauth/stream?symbols=...` — SSE stream (`handleMoomooStream`) attached to `moomooOAuthStreamer`.
  - `GET /api/moomoo-oauth/chart?symbol=...&tf=...` — Historical OHLCV bars via Moomoo OAuth.
  - `GET /api/moomoo-oauth/test` — Connection health test.
  - `POST /api/moomoo-oauth/logout` — Clears OAuth session and disconnects streamer.
- **Yahoo & Unified Streams:**
  - `GET /api/yahoo/quotes?symbols=...` — Batch quote snapshot returning `price`, `prevClose`, `change`, `extPrice`, `extChange`, `volume`, `precision`.
  - `GET /api/stream?symbols=...` — Unified SSE stream (`handleStream`) attaching `moomooStreamer` (API-key), `moomooOAuthStreamer`, and Yahoo `streamer`.
- **Health:**
  - `GET /api/health` — Returns app version (`v0.1.24`) and enabled feature flags.
  - `GET /api/test/connection` — Tests API-key `moomooStreamer`.
