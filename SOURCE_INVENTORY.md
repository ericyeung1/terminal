# Wickline Terminal — Source Inventory (T00)

Date: 2026-12-11
Stage: T00 (Discovery — no code changes)

## 1. Repository, Runtime & Deployment Profiles

- **Origin Checkout / Git State:** The sandbox workspace did not contain a `.git` directory (`git status` exited 128: `not a git repository`). A local Git repository was initialized from the unmodified pre-migration workspace snapshot to support per-stage branches and verifiable SHAs.
  - **Baseline Snapshot SHA:** `998250125a09e88b1fb0f717b325c920deeafae9` (`main`)
  - **Active T00 Branch:** `t00-discovery`
  - **Upstream Remote URL:** None configured in container (`package.json` `build.publish` references `github.com/keptaduona/wickline`; `AGENTS.md` notes local path `G:\My Drive\project\terminal`).
- **Installed Runtime & Package Managers:**
  - `node`: `v22.23.5` (`package.json` `engines.node`: `>=22.18.0`; `.nvmrc`: `22`)
  - `npm`: `10.9.9`
  - `bun`: `1.4.5`
  - `git`: `2.34.1`
- **Actual Lockfile:** `bun.lock` (75,686 bytes). `package-lock.json`, `yarn.lock`, and `pnpm-lock.yaml` are absent. Note: `Dockerfile` runs `COPY package*.json ./` and `npm install --omit=dev --no-audit --no-fund`, so Docker builds without a committed npm lockfile while the repo carries `bun.lock`.
- **Supported Deployment Profiles:**
  1. **Node.js HTTP Server (`server.mjs`):** Default `HOST=127.0.0.1`, `PORT=5173` (`config/runtime.mjs:6-7`), data dir `WICKLINE_DATA_DIR || ~/.wickline`.
  2. **Docker (`Dockerfile` / `docker-compose.yml`):** `node:24-slim`, runs as `root` (no `USER` directive), binds `HOST=0.0.0.0:5173`, compose maps `127.0.0.1:${WICKLINE_PORT:-5173}:5173`, writable volume `wickline-data:/data`.
  3. **Electron Desktop (`desktop/main.mjs`):** Starts local server on `127.0.0.1`, prefers port `41573` (fallback `41573..41592`, then ephemeral `0`), stores downloaded history in `app.getPath('userData')/history`, `contextIsolation: true, sandbox: true, nodeIntegration: false`.
  4. **Static Site (`public/`):** Runs without server (crypto via Binance/Coinbase/Bybit/OKX directly; optional Twelve Data user key in browser).

---

## 2. Verification of `docs/MIGRATION_PLAN.md` Findings Against Current Code

| Finding from `docs/MIGRATION_PLAN.md` | Status | Current Code Evidence |
|---|---|---|
| Wildcard CORS on module routes (`/api/modules/*`) | **CONFIRMED** | `http/security.ts:42-48` `isPrivateRoute()` does NOT include `/api/modules/`, so `server.mjs:464` sets `allowedOrigin = '*'` on `OPTIONS` and `sendJson()` defaults to `origin = '*'`. |
| Missing `PATCH` / unified method gate & inaccurate `405` (`Allow` header missing) | **CONFIRMED** | `server.mjs:469` `Access-Control-Allow-Methods` omits `PATCH`. `server.mjs:495-496` allows `isModuleRoute` for ANY HTTP method and returns bare `res.writeHead(405)` with no `Allow` header. |
| Optional-token / loopback-as-admin & spoofable `X-Forwarded-For` | **CONFIRMED** | `http/security.ts:104-111`: when `TERMINAL_API_TOKEN` is unset, `checkApiToken()` returns `{ ok: true }` for all callers; when set, loopback (`127.0.0.1`/`::1`) bypasses auth unless `x-forwarded-for` is present, with no `TRUSTED_PROXIES` validation. Docker bridge IPs (e.g. `172.17.0.1`) or proxied requests have no browser session auth path. |
| Private reads unauthenticated when `TERMINAL_API_TOKEN` unset; CORS used as primary guard | **CONFIRMED** | `GET /api/ai/providers`, `GET /api/moomoo-oauth/status`, `GET /api/moomoo-oauth/test` have no session/auth check when `TERMINAL_API_TOKEN` is unset. `POST /api/ai/chat` checks `sameOrigin(req, false)` (`services/ai-routes.mjs:103`) which allows requests with no `Origin` header. |
| No permanent server token injected into HTML/JS | **CONFIRMED (safe today)** | `grep` across `public/` shows zero references to `TERMINAL_API_TOKEN` or injected server secrets. Must remain invariant in T01. |
| Unauthenticated/ungated debug endpoint `/api/debug/routes` | **CONFIRMED** | `server.mjs:349` and `services/debug-routes.mjs:17-45` serve `GET /api/debug/routes` (and `/api/v1/debug/routes`) unconditionally with wildcard CORS `*` and no feature flag or auth gate. |
| No deployment profile (`local` vs `remote`) startup validation | **CONFIRMED** | `server.mjs:512-532` and `config/runtime.mjs` do not define `TERMINAL_PROFILE` and do not refuse remote startup (`HOST=0.0.0.0` or remote profile) when auth/ingress config is missing. |
| Log secret/cookie redaction | **CONFIRMED (partial)** | `observability/logger.mjs:4,22` redacts object keys matching `/(api[_-]?key|secret|token|password|authorization|cookie|credential)/i`, but string values (e.g. `Bearer ...` inside error messages or query strings) and `set-cookie` / nested header strings are not scrubbed. `request-logging.mjs` logs `requestId`, `method`, `path` (query stripped), `status`, `durationMs`, `error?.message`. |
| Embed bridge missing `event.source` validation, envelope `{version:1, requestId, type, payload}`, and message byte-size cap | **CONFIRMED** | `public/js/embed-bridge.js:247-273` validates `ev.origin` only (`ev.source` is NOT checked), uses flat `{ type: 'wickline:...' }` messages without `version`/`requestId` envelope or handshake, and enforces no byte-size cap (only `MAX_MARKERS = 500`). |
| Embed bridge `parseEmbedParams` / `setReplayTime` accepts milliseconds silently instead of single time adapter rejecting ms where seconds expected | **CONFIRMED** | `public/js/embed-bridge.js:88,167` silently divides values `>= 1e12` by 1000. |
| Chart handlers for `addMarkers`, `clearMarkers`, `setReplayTime` wired, but `markerClicked` NOT wired from chart and no `availableAt` vs `eventTime` distinction | **CONFIRMED** | `public/js/app.js:2250-2271` wires `setExternalMarkers`, `clearExternalMarkers`, `setReplayTimestamp`, and `notifySymbol`/`notifyReplayChanged`, but `notifyMarkerClicked` (`embed-bridge.js:293`) has zero callers in `public/js/app.js` or `public/js/chart-view.js`. Markers carry only `time`, with no `availableAt`/`eventTime` semantics. |
| No canonical `/workspace?instrumentId=...&tf=...&at=...&signalId=...` route or StratLab validated deep links | **CONFIRMED** | `server.mjs:500` maps only `/` -> `/index.html` (`/workspace` returns `404`). No canonical `instrumentId` contract or StratLab `/research/strategies|backtests|datasets/:id` link helper exists. |
| Desktop packaging `package.json` `build.files` omits runtime directories imported by `server.mjs` | **CONFIRMED** | `package.json:71-80` includes `server.mjs`, `lib/**`, `community/**`, `public/**`, `desktop/**`, `build/icon.png`, `package.json`, `LICENSE`, but OMITS `services/**`, `http/**`, `config/**`, `observability/**`, `providers/**`, `types/**`, `moomoo-oauth.mjs` (all imported by `server.mjs`!). |
| Upstream auto-updater still points to `keptaduona/wickline` | **CONFIRMED** | `package.json:124-130` (`owner: "keptaduona", repo: "wickline"`), `desktop/updater.mjs:18` (`UPDATE_FEED = 'https://github.com/keptaduona/wickline/releases/latest/download'`), `public/js/update.js:5` (`RELEASES_API`). |
| StratLab `src/modules/smart-money/` / Literoute staging API | **CANNOT DETERMINE** | Sibling repositories (`StratLab Pro` and `Literoute`) are outside this workspace and unavailable for inspection. |
| Duplicate market-data or Smart Money collector running in Terminal | **NOT PRESENT** | No Smart Money module or collector exists in Terminal yet (`moduleRegistry` starts empty at boot). |

---

## 3. Complete HTTP Route Table & Middleware Order

### Current Request Pipeline (`server.mjs:440-504`)
1. `requestContext(req)` (`observability/request-logging.mjs`) — assigns `requestId` (`x-request-id` or UUID), starts timer.
2. URL parse (`new URL(req.url, http://${req.headers.host || 'localhost'})`).
3. If `pathname.startsWith('/api/')`:
   - `normalizeApiPath(url.pathname)` rewrites `/api/v1/*` -> `/api/*` (all API routes share both prefixes).
   - `isPrivateRoute(pathname, method)` determines CORS class (`*` vs `resolvePrivateCorsOrigin`).
   - `OPTIONS` preflight handled globally with `204` and static `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS` (omits `PATCH`).
   - `checkApiToken(req, process.env.TERMINAL_API_TOKEN)` — optional Bearer token; bypassed on loopback without `x-forwarded-for`.
4. Ad-hoc method filter (`server.mjs:491-496`): permits `GET`, `POST /api/history/*`, `POST /api/moomoo-oauth/logout`, `POST /api/ai/chat`, `PUT|DELETE /api/ai/key`, and ANY method on `/api/modules/*`; everything else returns bare `405` (no `Allow` header).
5. `handleApi(url, req, res)` linear `if` chain -> falls through to `moduleRegistry.dispatch()` -> `404`.
6. Non-`/api/` paths: static file serving from `public/` (`/` -> `/index.html`), traversal guard, ETag/304, gzip, CSP headers (`PAGE_CSP`, `SCRIPT_WORKER_CSP`).

### Route Manifest (All routes respond on both `/api/*` and `/api/v1/*`)

| Method(s) | Path (Legacy & `/api/v1` Alias) | Handler Module | Current Auth | Current CORS Class | Notes |
|---|---|---|---|---|---|
| `GET` | `/api/health` | `services/system-routes.mjs` | Optional Bearer (non-loopback) | Public (`*`) | Reports version, features, modules, `embedAllowedOrigins` |
| `GET` | `/api/test/connection` | `services/system-routes.mjs` | Optional Bearer (non-loopback) | Public (`*`) | Tests Moomoo OAuth WS + Yahoo status |
| `GET` | `/api/debug/routes` | `services/debug-routes.mjs` | Optional Bearer (non-loopback) | Public (`*`) | **UNGATED** — exposes internal route/service list |
| `GET` | `/api/moomoo-oauth/search` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | Moomoo symbol search |
| `GET` | `/api/moomoo-oauth/chart` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | Moomoo chart OHLCV |
| `GET` | `/api/moomoo-oauth/older` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | Moomoo older bars |
| `GET` | `/api/moomoo-oauth/stream` | `services/moomoo-stream.mjs` | Optional Bearer | **Hardcoded `*`** (`CORS`) | SSE live quote stream (preserve behavior) |
| `GET` | `/api/moomoo-oauth/status` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | OAuth connection status |
| `GET` | `/api/moomoo-oauth/login` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (302 redirect) | Redirects to Moomoo OAuth authorize URL |
| `GET` | `/api/moomoo-oauth/callback`, `/api/moomoo/oauth/callback` | `services/moomoo-oauth-routes.mjs` | None (OAuth callback) | HTML response | OAuth redirect callback (`postMessage` to opener) |
| `GET` | `/api/moomoo-oauth/test` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | Tests Moomoo OAuth gateway |
| `POST` | `/api/moomoo-oauth/logout` | `services/moomoo-oauth-routes.mjs` | Optional Bearer | Private (allowlist) | Clears Moomoo tokens & disconnects WS |
| `GET` | `/api/history/status`, `/api/history/bars`, `/api/history/older` | `services/history.mjs` | `trustedRequest(req)` (`X-Wickline: 1` + IP/localhost Host + same Origin) | Private (no ACAO) | `isPrivateRoute` returns `false` for `GET`! |
| `POST` | `/api/history/settings`, `/prefetch`, `/download`, `/cancel`, `/delete` | `services/history.mjs` | `trustedRequest(req)` + Optional Bearer | Private (no ACAO) | 16 KB body limit via `readJson` |
| `GET` | `/api/logo/:SYMBOL` | `services/logo-routes.mjs` | Optional Bearer | None (same-origin img) | Proxies/caches PNG from `logoapi.sh` (max 200 KB) |
| `GET` | `/api/ai/providers` | `services/ai-routes.mjs` | Optional Bearer | Private (no ACAO) | Returns provider catalog + boolean key flags |
| `POST` | `/api/ai/chat` | `services/ai-routes.mjs` | `sameOrigin(req, false)` + Optional Bearer | Private (no ACAO) | 256 KB body limit; allows missing `Origin` |
| `PUT`, `DELETE` | `/api/ai/key` | `services/ai-routes.mjs` | `sameOrigin(req, true)` + rate limit (5/min) + Optional Bearer | Private (no ACAO) | Saves/deletes `OMNIROUTE_API_KEY` to `ai-keys.json` |
| `GET` | `/api/yahoo/stream` | `services/yahoo-stream.mjs` | Optional Bearer | Public (`*`) | Unified SSE live quote stream (Yahoo + Moomoo routing) |
| `GET` | `/api/universe/us-stocks`, `/api/universe/us-etfs` | `services/universe-routes.mjs` | Optional Bearer | Public (`*`) | Gzipped Nasdaq US lists |
| `GET` | `/api/yahoo/chart`, `/api/yahoo/quotes` | `services/market-data-routes.mjs` | Optional Bearer | Public (`*`) | OHLCV bars (routes `MOOMOO:*` to Moomoo) & quotes |
| `GET` | `/api/screener`, `/api/heatmap` | `services/screener-heatmap-routes.mjs` | Optional Bearer | Public (`*`) | Gzipped market screener & heatmap |
| `GET` | `/api/options` | `services/options-routes.mjs` | Optional Bearer | Public (`*`) | Gzipped option chain |
| `GET` | `/api/news`, `/api/calendar`, `/api/fearandgreed` | `services/news-calendar-routes.mjs` | Optional Bearer | Public (`*`) | Headlines, econ/earnings calendar, F&G |
| `GET` | `/api/cryptocap` | `services/cryptocap-routes.mjs` | Optional Bearer | Public (`*`) | Crypto market cap & dominance |
| `GET` | `/api/community/*` | `server.mjs:364-377` | Optional Bearer | Public (`*`) | Community indicator/strategy files (plain text/JSON) |
| `GET` | `/api/yahoo/screener`, `/api/yahoo/search` | `services/yahoo-tools-routes.mjs` | Optional Bearer | Public (`*`) | Yahoo predefined screeners & search |
| `ANY` | `/api/modules/*` | `http/module-registry.ts` | Optional Bearer | **Public (`*`) — BUG** | Any HTTP method allowed by `server.mjs:495`; no security class |

---

## 4. Module Registry API (`http/module-registry.ts`)

- **Exports (`server.mjs:510`, `http/module-registry.ts:53`):**
  - `createModuleRegistry(): ModuleRegistry`
  - `moduleRegistry` singleton and `registerModule(def)` helper re-exported from `server.mjs`.
- **Signature:**
  - `registerModule(def: { name: string; routes?: Array<{ method?: string; path: string; handler: (url, req, res) => boolean | void | Promise<boolean | void> }>; markers?: boolean }): RegisteredModuleSummary`
  - `listModules(): RegisteredModuleSummary[]` (surfaced by `GET /api/health` -> `modules`)
  - `hasModule(name: string): boolean`
  - `dispatch(url, req, res): Promise<boolean>`
  - `clear(): void`
- **Lifecycle:** Pure in-memory `Map`; no `start()`/`stop()`/`health()` lifecycle hooks yet (deferred to T05).
- **Current Security Gaps (for T01):**
  - Routes do not declare a security class (`public-market` | `private-read` | `private-mutation`) or allowed method set for `405`/`Allow`.
  - `server.mjs` treats `/api/modules/*` as public wildcard CORS and bypasses method checks.

---

## 5. Outbound AI Calls & Key Persistence / UI

| Location | Outbound Target / Storage | Details |
|---|---|---|
| `lib/ai-assistant.mjs:314-353` | Google Gemini (`@google/genai` `ai.models.generateContent`) | Reads `GEMINI_API_KEY`, default model `gemini-4-hydrogen` (`GEMINI_MODEL`), `maxOutputTokens: 700`. |
| `lib/ai-assistant.mjs:355-414` | OmniRoute (`OMNIROUTE_BASE_URL` default `http://host.docker.internal:20128/v1/chat/completions`) | OpenAI-compatible `POST`, optional `OMNIROUTE_API_KEY`, 30s `AbortController` timeout, non-streaming JSON. |
| `lib/ai-assistant.mjs:39,355-414` | Groq (`https://api.groq.com/openai/v1/chat/completions`) | Reads `GROQ_API_KEY`, default `llama-3.3-70b-versatile`. |
| `lib/ai-assistant.mjs:52,355-414` | OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) | Reads `OPENROUTER_API_KEY`, default `openrouter/free`, sends `HTTP-Referer: https://wickline.local`. |
| `services/ai-key-store.mjs:15-75` | Disk file `${WICKLINE_DATA_DIR}/ai-keys.json` (`mode: 0o600`) | Persists `omniroute` key saved via UI (`PUT /api/ai/key`, `DELETE /api/ai/key`). Env var wins over saved key. |
| `public/js/ai-chat.js:118-155,308,355` | Browser calls `/api/ai/providers`, `/api/ai/chat`, `/api/ai/key` | Renders inline password input form (`ai-key-row`) to save/remove `omniroute` key on server. Never reads or stores provider key in browser storage. |

---

## 6. Embed Bridge -> Chart Wiring

1. **Query parsing (`public/js/embed-bridge.js:71-92`, `public/js/app.js:65,2282-2286`):**
   - `parseEmbedParams(location.search)` reads `embed=1`, `s`/`symbol`, `tf`, `style`/`theme`, `mode`, `t`/`time`.
   - At boot, `app.js` applies `EMBED_CFG.symbol`, `EMBED_CFG.tf`, and schedules `activeView.setReplayTimestamp(EMBED_CFG.replayTime)` after `800ms`.
2. **postMessage bridge (`public/js/embed-bridge.js:207-302`, `public/js/app.js:2250-2271`):**
   - `installEmbedBridge` listens on `window` `'message'`, checks `isOriginAllowed(ev.origin, allowlist, ownOrigin)` (does **not** check `ev.source`), and dispatches `wickline:setSymbol`, `wickline:setTimeframe`, `wickline:setStyle`/`setTheme`, `wickline:setMode`, `wickline:setReplayTime`, `wickline:addMarkers`, `wickline:clearMarkers`.
   - `/api/health` returns `embedAllowedOrigins` (from `EMBED_ALLOWED_ORIGINS`), passed to `embedBridge.setAllowedOrigins(...)` (`app.js:2298-2300`).
3. **ChartView methods (`public/js/chart-view.js:3178-3236`):**
   - `setExternalMarkers(source, list)` / `clearExternalMarkers(source)` store markers in `Map` and render via `LWC.createSeriesMarkers(this.main, resolved)`.
   - `setReplayTimestamp(unixSec)` maps `unixSec + tz` via `indexAtOrBefore()` and calls `this.startReplay(idx)` (or `stopReplay()` on `null`).
   - **Gap:** `embedBridge.notifyMarkerClicked` is never invoked when a user clicks a marker on the chart.

---

## 7. Packaging, Private Stores, SSE, OAuth Callbacks & Updater

- **Private Stores:**
  - `WICKLINE_DATA_DIR` (`~/.wickline` or `/data` in Docker, `userData/history` in Electron): downloaded bar history (`lib/history.mjs`), crypto market cap (`lib/cryptocap.mjs`), saved AI key (`ai-keys.json`, `0o600`), Moomoo OAuth tokens (`moomoo-oauth.mjs` -> `.moomoo-oauth.json`), logo cache (`LOGO_CACHE_DIR || '/data/logos'`).
- **Moomoo OAuth Callbacks:** `GET /api/moomoo-oauth/callback` and `GET /api/moomoo/oauth/callback` (`services/moomoo-oauth-routes.mjs:40-46`).
- **SSE Subscribers:**
  - `services/yahoo-stream.mjs` (`streamer.clients` `Set`, unsubscribes on `req.on('close')`).
  - `services/moomoo-stream.mjs` (`moomooOAuthStreamer.clients` `Set`, unsubscribes on `req.on('close')`).
- **Shutdown Handlers:** `server.mjs` has no `SIGTERM`/`SIGINT` graceful shutdown handler; Electron relies on `app.on('window-all-closed')`.
- **Electron Packaging (`package.json:63-131`):**
  - `build.files` lists only `server.mjs`, `lib/**`, `community/**`, `public/**`, `desktop/**`, `build/icon.png`, `package.json`, `LICENSE` — **missing** `services/**`, `http/**`, `config/**`, `observability/**`, `providers/**`, `types/**`, `moomoo-oauth.mjs` (tracked for T07).
- **Updater Config (`package.json:124-130`, `desktop/updater.mjs:18,54`, `public/js/update.js:5`):**
  - Points to upstream `github.com/keptaduona/wickline` (`UPDATE_FEED = 'https://github.com/keptaduona/wickline/releases/latest/download'`, `RELEASES_API = 'https://api.github.com/repos/keptaduona/wickline/releases/latest'`). Overridable via `WICKLINE_UPDATE_FEED`. Not modified in T00–T02.

---

## 8. Feature Inventory & Ownership Decisions

| Feature / Feed | Current Implementation | Target Owner | Decision |
|---|---|---|---|
| Interactive charts, drawings, layouts, synchronized Bar Replay | `public/js/chart-view.js`, `multi-replay.js`, `app.js` | Terminal | **KEEP** |
| Watchlists, live search, screeners, heatmaps, options, news, calendar, F&G | `services/*`, `public/js/*` | Terminal | **KEEP** |
| Yahoo & Moomoo (OAuth + API-key) live SSE & chart routing | `services/yahoo-stream.mjs`, `moomoo-stream.mjs`, `moomoo-oauth.mjs` | Terminal | **KEEP (do not alter)** |
| Local JS script editor / strategy tester / ApexSwing YAML backtester | `public/js/script-editor.js`, `strategy-tester.js`, `spec-compiler.js` | Terminal (local chart) / StratLab (research engine) | **KEEP existing chart tools; do not add quant engine; link to StratLab** |
| Ask AI chat panel & direct provider calls | `public/js/ai-chat.js`, `services/ai-routes.mjs`, `lib/ai-assistant.mjs` | Terminal UI/context; Literoute transport | **MIGRATE transport in T03 (blocked on Literoute L00–L03)** |
| Smart Money UI & collectors | Not yet present | Terminal (live) / StratLab (historical) | **ADD in T04–T06 (blocked on StratLab S05)** |

---

## 9. Baseline Verification Results (Exact Commands & Outputs)

Ran on `2026-12-11` against baseline snapshot `998250125a09e88b1fb0f717b325c920deeafae9`:

1. `npm run typecheck` (`tsc --noEmit`): **PASS** (exit 0, 0 errors).
2. `npm run build` (`npm run typecheck` + `node --check` on `server.mjs` and 10 route modules + `node scripts/check-ts-migration.mjs`): **PASS** (exit 0 — `TypeScript migration gate passed.`).
3. `npm test` (`node scripts/run-tests.mjs`): **PASS** (exit 0 — **65/65 unit tests passed, 0 failed**).
   - Includes `test/api-routes.test.ts`, `test/contracts.test.ts`, `test/embed-bridge.test.mjs`, `test/server.test.mjs`, `test/service-modules.test.mjs`, `test/ai-assistant.test.mjs`, `test/updater.test.mjs`, etc.
   - Electron E2E scripts (`npm run test:e2e*`) were not run in headless container (no display/Electron binary required for unit baseline).
