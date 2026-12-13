# Ecosystem Development Plan — Terminal / Wickline (Live Workspace & Execution)

> **Target Repository:** `g:\My Drive\project\terminal`  
> **Role in Ecosystem:** Live Multi-Asset Charting & Replay, Canonical Market Data & Streaming Hub, Screener/Heatmap/Options/News/Calendar, Live Smart Money Radar, Server-Side Workspace Sync, 24/7 Alerts, Paper-Only OMS (`PaperBrokerAdapter`), and AI Chart Copilot.  
> **Contract Reference:** `docs/ECOSYSTEM_CONTRACTS.md` (`v1.0.0`). **Do not modify `docs/ECOSYSTEM_CONTRACTS.md`.** If you find a gap, record it in `docs/CONTRACT_CHANGE_REQUEST.md` and keep implementing the contract as written.

---

## 0. Pre-Flight & Isolated Agent Rules

1. **Commit or stash the 7 modified files first:** `lib/news.ts`, `modules/smart-money/adapters/sqlite-store.ts`, `modules/smart-money/migration/cutover-tooling.ts`, `public/css/style.css`, `public/index.html`, `public/js/smart-money.js`, `test/t04-smart-money.test.ts`. Re-verify audit line numbers against `HEAD`.
2. **You cannot see or reach `StratLab-Pro`, `Literouter`, or `ecosystem-shell`.** Copy fixtures from `docs/ECOSYSTEM_CONTRACTS.md` §10 into `test/fixtures/ecosystem/`.
   - **Providers** (`GET /api/export/bars`, `GET /api/modules/smart-money/snapshots`, `GET /api/eco/summary`): add contract tests validating against §6–§7 and §10 fixtures (including exact `contentDigest`).
   - **Consumers** (`Literouter`, `StratLab-Pro /api/signals/overlay`, `StratLab-Pro /api/journal/fills`): add local mock servers replaying §10 fixtures and test success, every listed error code, timeout, and malformed body.
3. **Feature flags (default OFF):** `ECOSYSTEM_SSO=off|optional|required`, `ECO_EXPORT_BARS=0|1`, `ECO_SIGNALS_OVERLAY=0|1`, `ECO_FILLS_PUSH=0|1`, `ECO_SUMMARY=0|1`.
4. **Keep Standalone Backtester & Direct Access:** Do **NOT** delete `public/js/backtest.js` / `script-worker.js` (needed for offline/Electron/static mode). Keep Terminal directly usable for quick stock price checks (`ECOSYSTEM_SSO=optional` recommended).
5. **Paper-Only OMS:** Build behind `BrokerAdapter` interface with **ONLY `PaperBrokerAdapter`**. Do **NOT** add live broker code, live credentials, or live order endpoints.

---

## 1. Identity, Hybrid SSO & App Switcher

- **Fix Principal Identity:** Map both local login and `eco_session` to stable `ECOSYSTEM_OWNER_SUB` (default `owner`). **Stop using session-ID SHA-256 hash** (`server.mjs:366-376`) as user identity. Use `ECOSYSTEM_OWNER_SUB` for `X-App-User-Id`, workspace sync, alerts, and `ClosedTradeFill.ownerSub`.
- **Hybrid SSO (`ECOSYSTEM_SSO=off|optional|required`):** Verify `eco_session` Ed25519 JWT using Node's built-in `crypto.verify` (passing all §2.4 test vectors). Embed `<eco-app-switcher current="terminal">` in header only when `ECOSYSTEM_SHELL_URL` is set; expose `GET /api/eco/summary` (`ECO_SUMMARY=1`); add `"contractVersion": "1.0.0"` to `GET /api/health`.

---

## 2. Phased Roadmap & Acceptance Criteria

### Phase P0 — Security, Leaks, Contract Headers & Cleanup
- **Deliverables:**
  - Fix private Moomoo SSE CORS wildcard bypass (`services/moomoo-stream.mjs:163`); fix SSE disconnect leak in `services/yahoo-stream.mjs:96`; fix `MemoryCache.set()` eviction bug & replace `limit: Infinity`/uncapped `Map`s with bounded LRU; replace `gzipSync` with async `zlib.gzip`.
  - Update `lib/literoute-client.ts:401-404` to send `X-App-User-Id` + `X-Request-Id` and implement single retry to `terminal-assistant` on `403 alias_not_allowed`.
  - Implement Hybrid SSO + `ECOSYSTEM_OWNER_SUB` principal mapping + `"contractVersion": "1.0.0"` on `/api/health`.
  - Delete dead `services/moomoo-history.mjs`, unused screener factories (`server.mjs:109-147`), `_archive/`, `backups/`, `public/css/*.bak*`, `public/assets/aistudio/`, and `bun.lock`; update `docker-compose.yml` env vars and `package.json` updater.
- **Done When:** `npm run build`, `npm run test:services`, `npm test` pass; CORS, SSE disconnect-leak, LRU, and §2.4 Ed25519 vector tests pass.

### Phase P1 — Smart Money Cutover, Pluggable Data & StratLab Sync
- **Deliverables:**
  - Wire live multi-venue `SignalProvider` into `modules/smart-money/index.ts`; switch `public/js/smart-money.js` to `/api/modules/smart-money/*`; retire `/api/smart-money/*` proxy.
  - Wrap Yahoo/Moomoo behind a pluggable `MarketDataProvider` interface (with adapter slot for licensed feeds like Alpaca/Polygon); implement `GET /api/export/bars` (`ECO_EXPORT_BARS=1`, exchange-calendar-aware 4h aggregation, SHA-256 `contentDigest`).
  - Proxy `GET {STRATLAB_BASE_URL}/api/signals/overlay` (`ECO_SIGNALS_OVERLAY=1`) and render `CanonicalSignal[]` markers on `chart-view.js` + "Open in StratLab Pro" handoff.
- **Done When:** `/api/export/bars` produces the exact §10 `contentDigest` (`sha256:b0675fd...`); signal overlay renders from mock server.

### Phase P2a — Server-Side Workspace Sync (SQLite WAL)
- **Deliverables:** Persist drawings, layouts, watchlists, templates, custom scripts, and AI chats in SQLite WAL keyed by `ECOSYSTEM_OWNER_SUB`, with `localStorage` offline fallback (fixes Electron port-fallback data loss).
- **Done When:** Workspace state survives server restart and syncs across browser contexts.

### Phase P2b — 24/7 Server-Side Alert Engine
- **Deliverables:** Background alert evaluator for price, indicator-cross, and Smart Money rules with Webhook / Telegram / Discord / Web Push delivery + retry ledger.
- **Done When:** Alert triggers while no browser tab is open and records delivery in ledger.

### Phase P2c — Server-Side Paper OMS (`PaperBrokerAdapter` Only) & Fill Outbox
- **Deliverables:** SQLite Paper OMS behind `BrokerAdapter` (`PaperBrokerAdapter` only: `MARKET`, `LIMIT`, `STOP`, `STOP_LIMIT`, `BRACKET/OCO`), live tick fill engine, chart drag SL/TP, Order Ticket / DOM panel, pre-trade risk guard, and durable SQLite outbox pushing `ClosedTradeFill` (`source: 'paper'`) to `POST {STRATLAB_BASE_URL}/api/journal/fills` (`ECO_FILLS_PUSH=1`, exponential backoff 1s→5m up to 24h on network/`429`/`5xx`).
- **Done When:** Outbox retries `503`/`429`, stops on `422`, and passes mock-server contract tests against §10 fixtures.

### Phase P2d — AI Chart Copilot Tool-Calling
- **Deliverables:** Update `public/js/ai-chat.js` to execute streamed `tool_call` SSE events (chart symbol/timeframe switch, indicator/alert/screener actions) and persist chat history via P2a workspace sync.
- **Done When:** Mocked `tool_call` SSE stream updates chart state and persists across reload.

### Phase P3 — JS Hot-Path Perf, Optional WASM Worker & Mobile/PWA Polish
- **Deliverables:**
  - Inverted `Map<normalizedSymbol, Set<client>>` tick fanout in `moomoo-stream.mjs` & `yahoo-stream.mjs`; prefix-sum `technicals()` in `lib/screener.mjs`; Newton-Raphson IV + $O(K)$ `maxPain()` in `lib/options.mjs`; optional `stratlab-quant-lib` WASM integration in `script-worker.js`.
  - Apply `--eco-*` tokens, PNG maskable icons, network-first SW (never caching `/api/*`) + Web Push + iOS Home-Screen install prompt; replace `.op-side { display: none; }` with mobile Options tabs (`Chain | OI | Unusual`); auto-collapse multi-pane charts on `<=640px`; card views for Screener/Smart Money/Alerts/Positions; mobile Order Ticket bottom sheet; tap-to-inspect Heatmap; Playwright `375×812` + Lighthouse + `.github/workflows/ci.yml`.
- **Done When:** Playwright `375×812`, `768×1024`, `1280×800` + `npm run build` + `npm run desktop` smoke check pass in CI.

---

## 3. Cross-Repo Milestone Schedule
| Milestone | Focus | Owner |
| :--- | :--- | :--- |
| **M0** | Contracts frozen (`ECOSYSTEM_CONTRACTS.md` v1.0.0) + pre-flight cleanups | All 4 |
| **M1** | Literouter P0 + Shell P0 | Literouter, Shell |
| **M2** | **Terminal P0/P1** + StratLab P0/P1 | Terminal, StratLab |
| **M3** | **Terminal P2c Paper OMS** ↔ StratLab `/api/journal/fills` | Terminal, StratLab |
| **M4** | **Terminal P3** Mobile/PWA + CI green across all 4 repos | All 4 |
| **M5** | Owner runs `docker-compose.ecosystem.yml` + `smoke-ecosystem.mjs` | Owner |
