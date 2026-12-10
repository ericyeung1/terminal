# Terminal Review, TypeScript Migration and Integration Plan

Status: in progress. First written 2026-12-10. Status section updated 2026-12-10 after commit `dc1c148`.

## 1. Summary

Terminal is a working, well-tested Node application built from a patched upstream project (Wickline). The plan is to convert the **server side** to TypeScript in small, test-gated steps, keep the **browser code** as JavaScript with type checking for now, and make integration safer by versioning the API and hardening the existing embed bridge.

Scope of the review: `package.json`, `AGENTS.md`, `Dockerfile`, `docker-compose.yml`, `server.mjs`, `tsconfig.json`, `docs/ARCHITECTURE.md`, `public/js/embed-bridge.js`, `http/security.ts`, `http/module-registry.ts`, `scripts/run-tests.mjs`, `.github/workflows/test.yml`, `services/ai-routes.mjs`, `lib/ai-assistant.mjs` and directory listings. `app.js`, `chart-view.js`, `datafeed.js`, `docs/openapi.json` and the Moomoo and Yahoo modules were not read in full. No tests, builds or CI runs were executed as part of this review.

## 2. Status after commit dc1c148

### Done

| Plan item | Status |
|---|---|
| Run all tests | `scripts/run-tests.mjs` runs every `*.test.mjs` and `*.test.ts` file in `test/` |
| CI | `.github/workflows/test.yml` runs typecheck, build, tests and a TypeScript migration guard on Node 22 and 24 |
| Type checking | `tsc --noEmit` with `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`. `engines` is `>=22.18.0`; `.nvmrc` added; Dockerfile uses `node:24-slim` |
| Localhost binding | Compose publishes `127.0.0.1:${WICKLINE_PORT:-5173}`. Health check no longer calls `/api/debug/routes` |
| Clutter | `.bak` files and `apply-moomoo-*.mjs` moved to `_archive/` |
| Moomoo logout gate | `POST /api/moomoo-oauth/logout` is allowed in `routeRequest()` |
| Embed bridge | Incoming messages are origin-checked, replies go to a validated origin, and commands `setReplayTime`, `addMarkers`, `clearMarkers` plus events `markerClicked`, `replayChanged`, `error` were added |
| API versioning | `/api/v1/*` aliases, `docs/openapi.json` added, typed module registry (`http/module-registry.ts`) |
| Server conversion | `lib/clean-bars`, `history-sources`, `history-store`, `markets`, `proxy`, `search-aliases` converted to `.ts` with `.mjs` re-export shims |
| Dead code | Duplicate screener code removed from `server.mjs` |

### New findings

| Severity | Finding | Fix |
|---|---|---|
| High | Non-GET requests are allowed only under `/api/modules/*`. A module mounted at another path (for example `/api/smart-money/*`) gets 405 on POST and DELETE. `PATCH` is not allowed anywhere and is missing from the CORS methods list | Mount modules under `/api/modules/<name>/`, or let the registry declare allowed methods. Add `PATCH` |
| High | `/api/modules/*` is not a private route, so it gets wildcard CORS. A web page the user visits could send a preflighted POST to a local server | Add `/api/modules/` and every state-changing method to `isPrivateRoute()` |
| High | `checkApiToken` allows every request when `TERMINAL_API_TOKEN` is empty | Keep the local default, warn at startup, and require a token when `HOST` is not loopback |
| Medium | With a token set in Docker, browser requests arrive from the Docker gateway address, not loopback, so the UI would need a bearer token it does not send. Not verified | Add same-origin session or cookie auth for the UI |
| Medium | A same-machine reverse proxy that sends no `X-Forwarded-For` makes remote traffic look local | Trust only a configured proxy |
| Medium | `package.json` `build.files` lists only `server.mjs`, `lib/`, `community/`, `public/`, `desktop/`. `server.mjs` imports `services/`, `http/`, `providers/`, `config/`, `observability/` and `moomoo-oauth.mjs`. The packaged desktop app probably cannot start. Not verified | Add those paths and run `npm run dist`, then launch the result |
| Medium | The desktop app runs `server.mjs`, which imports `.ts` files. The Node bundled in Electron must support type stripping | Test the Electron build |
| Low | `typescript`, `@types/node` and `zod` are in `dependencies`, so the production image installs them | Move to `devDependencies` |
| Low | `bun.lock` was updated while CI uses `npm ci` with `package-lock.json` | Keep one lockfile |
| Low | The container runs as root | Add `USER node` |
| Low | `/api/debug/routes` is still reachable | Disable it unless a debug flag is set |
| Low | `tsconfig.json` includes only `types/`, `http/`, `lib/` and `test/` TypeScript plus two JavaScript files. `server.mjs` and `services/` are unchecked | Add `// @ts-check` to those files gradually |

### Still open

- `lib/ai-assistant.mjs` still has its own provider code. The shared AI client is not done.
- `electron-updater` still publishes to upstream `keptaduona/wickline`.
- Not verified: whether `app.js` calls the new marker and replay handlers, so markers may not yet draw on the chart.
- Smart Money is not registered in the module registry yet.
- `docs/openapi.json` was not checked against the actual routes.

## 3. Original review findings

These were true before commit `dc1c148`. Items marked fixed are covered in the status section above.

### Strengths

- `server.mjs` wires roughly 30 factory modules in `services/` (for example `createScreener`, `createYahooQuotes`). It is close to a clean composition root.
- About 70 unit and end-to-end test files cover replay, timeframes, indicators, history and drawings.
- `AGENTS.md` requires explicit verification and forbids silent changes to Moomoo OAuth, SSE streaming and data routing.
- `public/js/embed-bridge.js` provides deep links (`?embed=1&s=SYMBOL&tf=1h`) and validated `postMessage` commands.

### Issues

| Area | Observation | Status |
|---|---|---|
| Test gate | `npm test` omitted several test files | Fixed |
| Build | `build` only ran `node --check` | Fixed (typecheck added) |
| CI | No plain test workflow | Fixed |
| Network exposure | Port published on all interfaces, no login | Fixed for binding. Token auth is optional (see new findings) |
| Debug route | Health check called `/api/debug/routes` | Health check fixed. Route still reachable |
| Docs drift | `ARCHITECTURE.md` described a single-file server | Updated in `dc1c148` |
| Route gate | Moomoo logout POST not allowed | Fixed |
| Clutter | `.bak` files and patch scripts in the root | Fixed |
| Leftover code | Duplicate screener code in `server.mjs` | Fixed |
| Updater | Desktop updates publish to upstream | Open |
| Embed bridge | No origin check, wildcard `postMessage` target | Fixed |
| CORS | Wildcard CORS on non-public routes | Partly fixed (module routes still open) |
| AI duplication | Provider logic repeated in StratLab | Open |
| Shared files | `server.mjs` imports `public/js/timeframes.js` | By design. File must stay browser-loadable |

## 4. Migration plan

### Rules to avoid breaking anything

- Behavior changes and structural changes go in separate pull requests. A conversion pull request changes no behavior.
- Keep every public export, route path and message name until the end.
- Convert leaf modules first, then services, then entry points.
- Add a CI gate that blocks new `.js` or `.mjs` files in folders that are already converted (started with `scripts/check-ts-migration.mjs`).
- A pull request merges only if unit tests, end-to-end tests, the type check and the API-snapshot comparison all pass.
- Tag a git release and a Docker image before each phase so you can roll back.

### Phase 0: baseline and safety net (mostly done)

Done: all tests run, CI, localhost binding, clutter moved, Node pinned, logout gate fixed.

Remaining: tag the baseline release, record API snapshots (golden files for every `/api/*` route), add a route and method table test, and add the missing `build.files` paths.

### Phase 1: type checking without renaming files (started)

Done: `tsconfig.json` with `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `tsc` in CI.

Remaining: add `// @ts-check` to `server.mjs`, `services/*.mjs` and `public/js/*.js` one file at a time, then turn on `checkJs`.

### Phase 2: define the contracts (started)

Done: `types/` folder, `docs/openapi.json`.

Remaining: Zod schemas for request and response bodies, generated OpenAPI file checked in CI against the real routes, explicit time units (seconds or milliseconds).

### Phase 3: convert the server, leaf first (started)

| Order | Files | Status |
|---|---|---|
| 1 | `lib/tz`, `clean-bars`, `search-aliases`, `markets`, `proxy` | Done |
| 2 | `lib/history-*`, `news`, `options`, `heatmap-markets` | `history-sources` and `history-store` done. Others open |
| 3 | `services/*-routes`, `fx`, `universe`, `calendar`, `screener`, `yahoo-*` | Open |
| 4 | `ai-routes`, `ai-assistant` | Open. Merge with the shared AI client |
| 5 | `moomoo-*`, `yahoo-stream` | Last. High-risk OAuth and SSE paths |
| 6 | `server.mjs` | Split into `app.ts` and a route table |

Node runs `.ts` files natively by stripping types. Imports must use real extensions, so each conversion updates its importers in the same pull request. Keep one-line `.mjs` shims until nothing imports the old name.

### Phase 4: browser code, decided separately

Keep `public/js` as JavaScript with `// @ts-check`. Browsers cannot run `.ts`, so converting it needs a bundler. That would change the build, the GitHub Pages workflow and how end-to-end tests load the app. Files shared with the server, such as `timeframes.js`, must stay browser-loadable.

## 5. Integration plan

| Surface | Status |
|---|---|
| Deep link `?embed=1&s=SYMBOL&tf=1h&mode=dark&t=<unix>` | Done, including `t=` for replay time |
| Commands in: `setSymbol`, `setTimeframe`, `setStyle`, `setMode`, `setReplayTime`, `addMarkers`, `clearMarkers` | Done in the bridge. Wiring to the chart not verified |
| Events out: `ready`, `symbolChanged`, `markerClicked`, `replayChanged`, `error` | Done in the bridge. Wiring not verified |
| REST `/api/v1/*` aliases | Done |
| Capabilities in `/api/health` (modules, embed origins) | Done |
| Module registry | Done. No module registered yet. Gate and CORS fixes needed first |
| Token auth | Partly done. Optional, fail-open by default |
| Shared AI client | Open |

The `addMarkers` command lets other apps (for example Smart Money) draw wallet fills, large trades and signals on the chart without editing Terminal.

### Next steps for integration

1. Fix the module write gate, `PATCH`, and private CORS for `/api/modules/*`.
2. Register Smart Money through the registry and mount its routes under `/api/modules/smart-money/`.
3. Verify that `addMarkers` and `setReplayTime` reach the chart in the browser, with an end-to-end test.
4. Map symbols such as Hyperliquid `kPEPE` to chartable names before they reach the bridge.
5. Replace Terminal's AI provider code with the shared gateway client. Keep the chart-context sanitizer.

## 6. What not to do

- Do not rewrite the chart in React or another framework.
- Do not convert the browser files and the server in the same pull request.
- Do not change Moomoo OAuth or streaming behavior during a language conversion.
- Do not delete the `_archive` backups before tagging a release that contains them.

## 7. Open decisions

- Whether the Electron desktop build stays. If it does, fix `build.files` and test the packaged app.
- Whether the GitHub Pages static site stays. If it does, browser code must keep working without a server or a build step.
- Whether UI access in Docker uses a token, a session cookie, or loopback-only access.

## References

- Node.js: [Running TypeScript natively](https://nodejs.org/learn/typescript/run-natively)
- TypeScript: [Migrating from JavaScript](https://www.typescriptlang.org/docs/handbook/migrating-from-javascript.html)
- TypeScript: [erasableSyntaxOnly](https://www.typescriptlang.org/tsconfig/erasableSyntaxOnly.html)
