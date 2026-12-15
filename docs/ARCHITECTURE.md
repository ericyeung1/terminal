# Wickline Terminal — Architecture

## High-Level Stack
- **Backend:** Modular Node.js server (`server.mjs` composition root wiring service factories in `services/`, pure domain modules in `lib/`, HTTP/security & route registries in `http/`, portable feature modules in `modules/`, shared Zod contracts in `types/`, observability in `observability/`, and data providers in `providers/`). Targets **Node 24 LTS** (compatible with Node `>=22.18.0` via native TypeScript type stripping — no transpile build step required).
- **Frontend:** Vanilla ES modules (`public/js/*.js`, incrementally checked with `// @ts-check`) + TradingView Lightweight Charts + CSS Grid layout (`public/css/style.css`). Files shared between browser and server (such as `public/js/timeframes.js` and `public/js/time-adapter.js`) remain browser-loadable JavaScript.
- **TypeScript Migration Convention:** Leaf modules in `lib/` and `http/` are incrementally converted to `.ts` with one-line `.mjs` compatibility shims (`export * from './<name>.ts';`), verified in CI by `scripts/check-ts-migration.mjs`.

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

## Unified Route Registry & API Versioning (`http/route-registry.ts` + `server.mjs`)
All HTTP API dispatch, allowed methods, `405 Allow` headers, `OPTIONS` preflights, and security classes are driven from a single `routeRegistry` in `server.mjs` backed by `moduleRegistry` (`http/module-registry.ts`). Every endpoint is reachable under both `/api/*` (legacy unversioned aliases, permanently retained) and `/api/v1/*` (versioned aliases).

OpenAPI 3.1 contract documentation is generated into `docs/openapi.json` from `types/schemas.ts` (`node scripts/generate-openapi.mjs`) and verified against the live `routeRegistry` + `moduleRegistry` in CI (`test/t07-openapi-drift.test.ts`).

### Route Inventory & Security Classes
- **System & Session:**
  - `GET /api/health` (`public-market`) — App version, `apiVersion` (`"v1"`), enabled `features`, mounted `modules`.
  - `GET /api/test/connection` (`public-market`) — Moomoo OAuth/WebSocket gateway connectivity & Yahoo fallback check.
  - `GET`, `POST`, `DELETE /api/session` (`session`) — Signed HttpOnly session cookie & CSRF token lifecycle.
  - `GET /api/debug/routes` (`debug`) — Gated by `ENABLE_DEBUG_ROUTES=1` and private auth.
- **Moomoo OAuth (behavior preserved untouched):**
  - `GET /api/moomoo/oauth/callback`, `/api/moomoo-oauth/callback`, `/api/moomoo-oauth/login` (`oauth-callback`)
  - `GET /api/moomoo-oauth/status`, `test`, `search`, `chart`, `older`, `stream` (`private-read`)
  - `POST /api/moomoo-oauth/logout` (`private-mutation`)
- **AI Assistant via Literoute Gateway (`lib/literoute-client.ts`, `services/ai-routes.mjs`):**
  - `GET /api/ai/providers` (`private-read`) — Allowed Literoute model aliases & gateway availability (never exposes keys).
  - `POST /api/ai/chat` (`private-mutation`) — Backend Literoute transport only (incremental SSE streaming or JSON, client-disconnect abort, connect/idle/total timeouts, no direct provider fallback).
  - `PUT`, `DELETE /api/ai/key` (`private-mutation`) — Retired (`410 Gone` migration response pointing to server-side Literoute config). Direct provider SDK (`@google/genai`) and `services/ai-key-store.mjs` have been removed.
- **Downloaded History (`services/history.mjs`):**
  - `GET /api/history/status`, `/api/history/bars`, `/api/history/older` (`private-read`)
  - `POST /api/history/settings`, `/api/history/prefetch`, `/api/history/download`, `/api/history/cancel`, `/api/history/delete` (`private-mutation`)
- **Portable Smart Money Module (`modules/smart-money/`, mounted via `moduleRegistry`):**
  - `GET /api/v1/modules/smart-money/health`, `signals`, `wallets`, `ranking`, `stream`, `snapshots`, `snapshots/export` (`private-read`, tenant-isolated, single-collector lease, SQLite transactional store, lookahead-safe snapshot export with SHA-256 digest & provenance).
- **Temporary Smart Money Proxy (`services/smart-money-adapter.mjs`):**
  - `GET /api/smart-money/wallets`, `signals`, `flow`, `rankings` (`private-read`) — Retained during rollback window until the browser panel (`public/js/smart-money.js`) migrates off `/flow` & preferences; retirable without code changes via `SMART_MONEY_PROXY_ENABLED=0` (`410 Gone`).
- **Public Market Data, Streams, Logos & Community (`public-market`):**
  - `GET /api/yahoo/chart`, `/api/yahoo/quotes`, `/api/yahoo/stream`, `/api/yahoo/screener`, `/api/yahoo/search`
  - `GET /api/universe/us-stocks`, `/api/universe/us-etfs`
  - `GET /api/screener`, `/api/heatmap`, `/api/options`, `/api/news`, `/api/calendar`, `/api/fearandgreed`, `/api/cryptocap`, `/api/logo/*`, `/api/community/*`

## Market-Data Parity & Extended Hours
- Market-data normalization, exchange calendars/DST, partial vs. final bar classification, adjustment-safe series stitching (`lib/market-data-parity.ts`), and StratLab parity differences are documented in `docs/MARKET_DATA_PARITY.md` and `docs/DATA_AND_EXTENDED_HOURS.md`.

## Security, Container & Desktop Packaging
- **Authentication & CORS (`http/security.ts`):** CORS is never the sole access control. Private endpoints require either a signed HttpOnly session cookie (plus CSRF token on mutations) or a valid `Authorization: Bearer` token (never embedded in browser code). Forwarded proxy headers (`X-Forwarded-For`, `X-Forwarded-Proto`) are ignored unless the socket peer matches `TRUSTED_PROXIES`.
- **Embed Bridge (`public/js/embed-bridge.js`):** Validates both `event.origin` (against `EMBED_ALLOWED_ORIGINS`) and `event.source`, replies strictly to the validated origin, and enforces integer Unix epoch seconds via `public/js/time-adapter.js`.
- **Container Hardening (`Dockerfile`, `docker-compose.yml`):** Installs production dependencies reproducibly via `npm ci --omit=dev` against the single `package-lock.json` lockfile, runs as non-root `USER node`, drops all Linux capabilities (`cap_drop: [ALL]`), enables `read_only: true` with `no-new-privileges:true`, binds loopback `127.0.0.1` only, and exposes only `/data` as a writable volume (plus `/tmp` tmpfs).
- **Desktop Packaging (`package.json` `build.files`, `desktop/main.mjs`):** Includes all runtime directories imported by `server.mjs` and `desktop/main.mjs`, verified by `test/t07-desktop-packaging.test.ts`.
