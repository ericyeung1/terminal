# Terminal Review, TypeScript Migration and Integration Plan

Status: proposal. Written 2026-12-10.

## 1. Summary

Terminal is a working, well-tested Node application built from a patched upstream project (Wickline). The plan is to convert the **server side** to TypeScript in small, test-gated steps, keep the **browser code** as JavaScript with type checking for now, and make integration safer by versioning the API and hardening the existing embed bridge.

Scope of the review: `package.json`, `AGENTS.md`, `Dockerfile`, `docker-compose.yml`, `server.mjs`, `docs/ARCHITECTURE.md`, `public/js/embed-bridge.js`, `services/ai-routes.mjs`, `lib/ai-assistant.mjs` and directory listings. `app.js`, `chart-view.js`, `datafeed.js` and the Moomoo and Yahoo modules were not read in full. No tests were run.

## 2. Review findings

### Strengths

- `server.mjs` (about 22 KB) wires roughly 30 factory modules in `services/` (for example `createScreener`, `createYahooQuotes`). It is already close to a clean composition root.
- About 70 unit and end-to-end test files cover replay, timeframes, indicators, history and drawings.
- `AGENTS.md` requires explicit verification and forbids silent changes to Moomoo OAuth, SSE streaming and data routing.
- `public/js/embed-bridge.js` already provides deep links (`?embed=1&s=SYMBOL&tf=1h`) and validated `postMessage` commands, with `ready` and `symbolChanged` events.

### Issues

| Area | Observation | Risk |
|---|---|---|
| Test gate | `npm test` omits several files in `test/`, including `multi-replay.test.mjs` (the one `AGENTS.md` tells you to run), `ai-assistant`, `strategy-spec`, `position-calc`, `market-sessions` and `ui-integration` | Regressions can pass the standard check |
| Build | `build` and `lint` only run `node --check` on a fixed list of files. No type check | Nothing validates data shapes |
| CI | Workflows are `community.yml`, `pages.yml`, `release.yml`. None is a plain test workflow (`release.yml` not opened) | Pull requests may not run tests |
| Network exposure | Compose publishes port 5173 on all host interfaces and the app has no login | Reachable from the LAN |
| Debug route | The Compose health check calls `/api/debug/routes` | Debug endpoint in normal operation |
| Docs drift | `ARCHITECTURE.md` describes a single-file server on Node 24. The server is modular and the Dockerfile uses `node:22-slim` | Misleading for integrators |
| Route gate | `routeRequest()` allows only GET, history POSTs and AI routes. Docs say `POST /api/moomoo-oauth/logout` is allowed, but it is not in the gate | Logout may return 405. Verify |
| Clutter | Root holds `server.mjs.pre-*.bak`, `public/index.html.pre-oauth.bak`, `apply-moomoo-*.mjs`, `_archive`, `backups`, `cache` | Confusing; may be copied into the image |
| Leftover code | `server.mjs` still defines `screener()` and `yahooScreenerQuery` that appear duplicated by the service modules | Probable dead code. Confirm with tests |
| Updater | `package.json` publishes desktop updates to upstream `keptaduona/wickline` | A desktop build could offer upstream updates over this fork |
| Embed bridge | Incoming messages are not checked against an allowed origin. Outgoing messages use `postMessage(payload, '*')` | Any embedding page can drive Terminal and read its events |
| CORS | Market-data routes send `Access-Control-Allow-Origin: *` | Fine for public data, wrong for wallets or write routes |
| AI duplication | `lib/ai-assistant.mjs` repeats provider logic that StratLab also has | Two places to maintain |
| Shared files | `server.mjs` imports `public/js/timeframes.js`, so the browser and server share that file | It must stay browser-loadable |

## 3. Migration plan

### Rules to avoid breaking anything

- Behavior changes and structural changes go in separate pull requests. A conversion pull request changes no behavior.
- Keep every public export, route path and message name until the end.
- Convert leaf modules first, then services, then entry points.
- Add a CI gate that blocks new `.js` or `.mjs` files in folders that are already converted.
- A pull request merges only if unit tests, end-to-end tests, the type check and the API-snapshot comparison all pass.
- Tag a git release and a Docker image before each phase so you can roll back.

### Phase 0: baseline and safety net

1. Tag the current state as the baseline.
2. Make `npm test` run every file in `test/`. Fix failures first.
3. Add a CI workflow that runs tests on Node 22 and 24.
4. Record API snapshots: capture responses from each `/api/*` route against fixtures and store them as golden files.
5. Add a route and method table test covering every documented route, including the Moomoo logout.
6. Bind the published port to `127.0.0.1`. Remove `/api/debug/routes` from the health check.
7. Move `.bak` files and patch scripts into `_archive` and exclude them with `.dockerignore`.
8. Pin one Node version, preferably 24 LTS, in `.nvmrc`, the Dockerfile and `engines`. Update `ARCHITECTURE.md`.

### Phase 1: type checking without renaming files

Add a `tsconfig.json` with `allowJs`, `checkJs` and `noEmit`. Annotate with JSDoc and add `// @ts-check` per file, then enable stricter flags gradually. Add `erasableSyntaxOnly` and `verbatimModuleSyntax` so no code uses syntax that Node's type stripping cannot run. Run `tsc` in CI, first as a warning and then as a blocker.

### Phase 2: define the contracts

Create a shared types package with `OHLCVBar`, `Quote`, `Instrument`, `Timeframe`, `Session` and `ProviderId`. State the time unit (seconds or milliseconds) explicitly. Add Zod schemas for request and response bodies and generate an OpenAPI file from them.

### Phase 3: convert the server, leaf first

| Order | Files | Reason |
|---|---|---|
| 1 | `lib/tz`, `clean-bars`, `search-aliases`, `markets`, `proxy` | Pure and small |
| 2 | `lib/history-*`, `news`, `options`, `heatmap-markets` | Pure logic with tests |
| 3 | `services/*-routes`, `fx`, `universe`, `calendar`, `screener`, `yahoo-*` | Factory modules |
| 4 | `ai-routes`, `ai-assistant` | Merge with the shared AI client |
| 5 | `moomoo-*`, `yahoo-stream` | Last. High-risk OAuth and SSE paths; explain impact first per `AGENTS.md` |
| 6 | `server.mjs` | Split into `app.ts` and a route table |

Node runs `.ts` files natively by stripping types (default from v22.18.0, stable from 24.12). Imports must use real extensions, so each conversion updates its importers in the same pull request. Where something outside still imports the old name, keep a one-line `.mjs` file that re-exports from the new `.ts` file.

### Phase 4: browser code, decided separately

Keep `public/js` as JavaScript with `// @ts-check`. Browsers cannot run `.ts`, so converting it needs a bundler. That would change the build, the GitHub Pages workflow and how end-to-end tests load the app. Convert only if checked JavaScript proves insufficient. Files shared with the server, such as `timeframes.js`, must stay browser-loadable or be compiled to plain JavaScript.

## 4. Integration plan

### Keep what exists, then extend it

| Surface | Today | Change |
|---|---|---|
| Deep link | `?embed=1&s=SYMBOL&tf=1h&mode=dark` | Keep. Add `t=` for a replay time |
| Commands in | `setSymbol`, `setTimeframe`, `setStyle`, `setMode` | Add `setReplayTime`, `addMarkers`, `clearMarkers` |
| Events out | `ready`, `symbolChanged` | Add `markerClicked`, `replayChanged`, `error` |
| REST | `/api/*`, unversioned | Add `/api/v1/*` as aliases. Never remove old paths |
| Capabilities | `/api/health` returns version and flags | Also return supported modules and API version |

The `addMarkers` command lets other apps (for example the Smart Money module) draw wallet fills, large trades and signals on the chart without editing Terminal.

### Harden before connecting

- Check `ev.origin` against an allowlist from an environment variable such as `EMBED_ALLOWED_ORIGINS`. Reply to that origin instead of `'*'`.
- Keep the symbol regex. It uppercases input, so Hyperliquid names like `kPEPE` need mapping before they reach Terminal.
- Use an explicit CORS allowlist for any non-public route. Reserve `*` for public market data.
- Add token authentication before exposing the server beyond localhost.
- Add a small module registry, `registerModule({ name, routes, markers })`, so modules mount without edits to `server.mjs`.

### One shared AI client

Replace Terminal's provider code with the shared gateway client planned for Literouter. Keep Terminal's chart-context sanitizer.

## 5. What not to do

- Do not rewrite the chart in React or another framework.
- Do not convert the browser files and the server in the same pull request.
- Do not change Moomoo OAuth or streaming behavior during a language conversion.
- Do not delete the `.bak` files before tagging a release that contains them.

## 6. Open decisions

- Whether the Electron desktop build stays.
- Whether the GitHub Pages static site stays. If it does, browser code must keep working without a server or a build step.

## References

- Node.js: [Running TypeScript natively](https://nodejs.org/learn/typescript/run-natively)
- TypeScript: [Migrating from JavaScript](https://www.typescriptlang.org/docs/handbook/migrating-from-javascript.html)
- TypeScript: [erasableSyntaxOnly](https://www.typescriptlang.org/tsconfig/erasableSyntaxOnly.html)
