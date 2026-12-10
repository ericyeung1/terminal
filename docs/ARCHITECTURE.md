# Wickline Terminal — Architecture

## High-Level Stack
- **Backend:** Modular Node.js server (`server.mjs` composition root wiring service factories in `services/`, pure domain modules in `lib/`, HTTP/security helpers in `http/`, shared contracts in `types/`, and providers in `providers/`). Targets **Node 24 LTS** (compatible with Node `>=22.18.0` via native TypeScript type stripping — no build/transpile step required).
- **Frontend:** Vanilla ES modules (`public/js/*.js`, incrementally checked with `// @ts-check`) + TradingView Lightweight Charts + CSS Grid layout (`public/css/style.css`). Files shared between browser and server (such as `public/js/timeframes.js`) remain browser-loadable JavaScript.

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
- **Watchlist Resizing:** Controlled via `--wl-w` on `document.documentElement` by `.wl-splitter` in `public/js/quote-list.js` (persisted in `localStorage['wl.width']`, clamped `240px–760px`).

## API Versioning & Backend Routes (`server.mjs` + `services/`)
All REST endpoints are available under both `/api/*` (legacy/unversioned, permanently retained) and `/api/v1/*` (versioned aliases). OpenAPI contract documentation is generated into `docs/openapi.json` from Zod schemas in `types/schemas.ts`.

- **System & Capabilities:**
  - `GET /api/health` & `GET /api/v1/health` — Returns app version, `apiVersion` (`"v1"`), enabled `features`, registered `modules`, and embed origin configuration flags.
  - `GET /api/test/connection` — Tests Moomoo OAuth/WebSocket gateway connectivity and Yahoo fallback status.
- **Moomoo OAuth (behavior preserved untouched):**
  - `GET /api/moomoo-oauth/status`, `login`, `callback`, `stream`, `chart`, `older`, `test`
  - `GET /api/moomoo/oauth/callback`
  - `POST /api/moomoo-oauth/logout` — Explicitly permitted by `routeRequest()`.
- **Market Data, Screener, News, Options, History & AI:**
  - `GET /api/yahoo/chart`, `GET /api/yahoo/quotes`, `GET /api/yahoo/stream`, `GET /api/yahoo/screener`, `GET /api/yahoo/search`
  - `GET /api/universe/us-stocks`, `GET /api/universe/us-etfs`
  - `GET /api/screener`, `GET /api/heatmap`, `GET /api/options`, `GET /api/news`, `GET /api/calendar`, `GET /api/fearandgreed`, `GET /api/cryptocap`, `GET /api/community/*`, `GET /api/logo/*`
  - `GET/POST /api/history/*`
  - `GET /api/ai/providers`, `POST /api/ai/chat`, `PUT/DELETE /api/ai/key`
- **Module Registry (`http/module-registry.ts`):**
  - Extensions mount via `registerModule({ name, routes, markers })` without editing `server.mjs`, and appear automatically in `/api/v1/health`.

## Security & Integration Hardening
- **Network Binding:** Docker Compose publishes the port on `127.0.0.1` only by default and healthchecks `/api/health`.
- **CORS & Auth (`http/security.ts`):** Public market-data GET endpoints continue sending `Access-Control-Allow-Origin: *`. Private/write endpoints (`/api/ai/*`, `/api/moomoo-oauth/*`, `POST /api/history/*`) use an explicit `ALLOWED_ORIGINS` allowlist instead of `*`. Setting `TERMINAL_API_TOKEN` enforces `Authorization: Bearer <token>` on non-localhost requests.
- **Embed Bridge (`public/js/embed-bridge.js`):** Supports `?embed=1&s=SYMBOL&tf=1h&mode=dark&t=<unixSec>`, validates incoming `postMessage` origins against `EMBED_ALLOWED_ORIGINS` (defaulting to same-origin/localhost), replies to the validated origin instead of `'*'`, and supports `setSymbol`, `setTimeframe`, `setStyle`, `setMode`, `setReplayTime`, `addMarkers`, `clearMarkers` plus outgoing `ready`, `symbolChanged`, `markerClicked`, `replayChanged`, and `error` events.
