# Terminal: architecture review and migration plan (standalone)

## Platform context (this file is self-contained)

You can see only ONE repository. Two sibling projects exist that you cannot read: the other two of Terminal (live charting/replay/screening workspace), StratLab Pro (research/backtesting platform) and Literoute (AI gateway). Do not guess their code. Where this plan needs them, build against the CONTRACTS below, use fakes/stubs in tests, and list unmet dependencies in your report.

Target responsibilities (PROPOSED):
- Terminal: charts, replay, live screening, live Smart Money views/collectors/alerts.
- StratLab Pro: strategies, immutable research datasets, backtests, optimization, validation, risk, journal, historical Smart Money research on frozen snapshots.
- Literoute: AI transport only (provider keys, model aliases, routing, quotas, streaming, usage). Both apps call it from their BACKENDS.

Evidence labels: DOCUMENTED = stated in earlier reviews dated 2026-12-10/11, not re-verified; PROPOSED = target design; VERIFY = inspect code/run tests first. Direct repository access was unavailable when this was written, so nothing here is a verified code audit.

## Work order inside this repo and blockers

Give the AI ONE step at a time, in this order. Each step ends with a written report (SHA, files changed, tests run, open items).
1. T00 discovery -> report only, no code changes. Blocker: none.
2. T01 route/session safety. Blocker: none. Do before anything is mounted.
3. T02 contracts and chart bridge. Blocker: T01.
4. T03 AI via Literoute. BLOCKED until Literoute staging exists (its steps L00-L03). Build against the documented contract with a fake gateway first.
5. T04 Smart Money UI using a temporary read-only adapter. Blocker: T01, T02, and StratLab exposing allowlisted read endpoints (StratLab S05).
6. T05 portable runtime and store. Blocker: T04.
7. T06 cutover. Blocker: T05 and StratLab export/import tooling; a human approves the maintenance window.
8. T07 cleanup. Last.


---

# Terminal migration plan

Date: 2026-12-11
Status: PROPOSED; requires current-source verification.
Shared contracts and protocols are included below.

## 1. Outcome and boundaries

Terminal becomes the operational market workspace: charting, replay, live screening, watchlists, live Smart Money monitoring and alerting. It calls Literoute for AI transport through its backend. StratLab remains the research engine; Terminal never embeds a second backtester or live order execution path.

E1/E3 document a Node composition root server.mjs, services/ factories, lib/ domain helpers, http/security.ts and http/module-registry.ts, public/js/ browser ES modules, and partial TypeScript adoption. Preserve these seams unless source shows they changed. No React rewrite or mandatory browser bundler is justified by this migration.

## 2. Mandatory discovery (T00)

- Record repo URL, branch, SHA, clean working tree, installed Node/package manager and supported deployment profiles (Docker, Electron, static site).
- Read AGENTS.md, package.json, actual lockfile, server.mjs, services/ai-routes.mjs, lib/ai-assistant.mjs, http/security.ts, http/module-registry.ts, public/js/embed-bridge.js and chart handlers; these are documented paths, not guaranteed current paths.
- Enumerate route methods and middleware order, including v1 aliases and module routes. Find every outbound AI request and key persistence/UI setting.
- Inspect module registration signature and lifecycle. Find ports/base paths, private stores, Moomoo OAuth callbacks, SSE subscribers and shutdown handlers.
- Locate test runner, bridge tests, packaging file inclusion and updater configuration. Run baseline typecheck/build/tests using actual scripts; record failures.
- Produce feature inventory including all live screens/feeds, ownership, consumers, and keep/move/retire decision. Review features not listed in these plans before deleting duplicates.

Exit: exact path/route manifest and baseline fixtures committed privately as appropriate. Do not implement from filenames alone.

## 3. Target internal structure

Illustrative modules; adapt to existing naming:

```text
composition root
  HTTP route registry -> auth/validation -> services -> repositories/adapters
  modules/smart-money/
    domain/           pure portable signal models and calculations
    application/      watchlists, live ranking, signals, alert orchestration
    adapters/         source feeds, storage, collector scheduler
    http/             authenticated routes and event stream
  services/ai/        app context, authorized tools, Literoute client adapter
  public/js/         chart and Smart Money UI adapters
```

The portable package must not import StratLab React components, global database handles, session middleware, or server startup side effects. Dependency injection should supply repository, clock, logger, providers, scheduler and authorization context. Keep pure signal algorithms framework-independent. If the existing portable package already does this, move/package it rather than rewriting it.

## 4. PR sequence

### T01 — Route and session safety (depends T00; before Smart Money mounting)

Tasks:
- Verify documented wildcard module CORS, missing PATCH/method gate and optional-token behavior. Add regression tests first.
- Drive dispatch, allowed methods and security classification from one registry. Authenticate private reads as well as mutations. Return 405 with accurate Allow for unsupported methods.
- Use app sessions for browser UI and scoped credentials for machine calls. Do not inject a permanent server token into HTML/JavaScript.
- Enforce Origin/Host allowlists, CSRF for cookie mutations, body limits and trusted-proxy configuration. CORS is not an authorization control.
- Explicit local profile binds loopback and still rejects foreign-origin writes. Remote profile refuses startup without authenticated access and secure transport at ingress.
- Gate debug endpoints. Redact secrets and cookies in logs. Deny missing/invalid auth even when a request comes from Docker or a reverse proxy.

Tests: GET/POST/PUT/PATCH/DELETE/OPTIONS method matrix, missing/invalid auth, foreign origin, spoofed forwarded headers, Docker browser access and same-origin sessions. Include both legacy and v1 aliases.
Rollback: revert route implementation only to a known secure release; never restore a proven fail-open path. Disable module feature if needed.

### T02 — Contracts, chart bridge and research navigation

Tasks:
- Implement shared instrument/bar/signal contracts below with runtime validation and versioned fixtures. Avoid provider symbol text as identity.
- Verify bridge origin plus event.source checking, exact target origin, handshake, version, request ID, message size and marker-count limits.
- Wire actual chart handlers for addMarkers, clearMarkers, setReplayTime and symbol/timeframe changes. Distinguish marker display time from data availability time.
- Convert RFC3339/epoch ms to chart epoch seconds in one adapter. Preserve existing ?s=&tf=&t= links; add canonical instrument IDs without breaking old bookmarks.
- Add validated links to StratLab strategy/run/dataset pages with safe return context. Deep-link first; embedding is optional, not required for basic navigation.

Tests: real-browser signal-click -> correct venue/chart -> visible marker -> replay time -> research -> return; malicious message sender; symbol collision, token multiplier, DST and bad time units; page refresh restores selection.
Rollback: disable new panel/links; preserve legacy link parser.

### T03 — Backend AI gateway client (depends Literoute L00-L03)

Tasks:
- Inventory current provider-specific prompts, chart sanitization, tools, structured responses and key UI. Keep app-domain behavior while replacing transport only.
- Backend configuration: LITEROUTE_BASE_URL and LITEROUTE_API_KEY are illustrative names. Validate fixed trusted base URL; browser cannot override upstream URL or service identity.
- Preserve browser POST /api/ai/chat shape through adapter where feasible. Backend authorizes context, maps approved model alias, sets request correlation and streams gateway response.
- Add client disconnect -> upstream abort and bounded connect/idle/total timeouts. Avoid buffering whole SSE streams; ensure ingress buffering/compression settings support incremental output.
- Gateway owns retries/fallback; local client does not replay a POST or silently use direct providers.
- Remove or disable provider-key editing in Terminal after cutover. Revoke old keys only after explicit inventory and successful migration; do not copy secrets through chat/Markdown.
- Provider/model list becomes allowed aliases/capabilities from Literoute, not an unrestricted provider configuration surface. Existing key endpoints can return a documented migration response after consumer review.

Tests: valid/revoked key, alias rejection, 429/Retry-After, unavailable gateway, malformed frames, Unicode split across chunks, tool-call argument chunks, cancellation, finite memory, and no provider secret in bundle/log/network trace.
Flag: ai.gateway.enabled (illustrative); production fallback is a clear AI-unavailable response or previous SECURE gateway version, not hidden direct-provider calls.
Exit: app-container egress evidence shows no direct provider calls; ordinary charts still work with gateway stopped.

### T04 — Smart Money presentation, source-owned backend

Tasks:
- Inventory portable module in StratLab (E2 documents src/modules/smart-money/, createSmartMoneyRouter and server/smartMoneyService.ts shim). Verify exports, licenses, runtime dependencies and data schema.
- Build Terminal panel for wallet tracking, live signals, derivatives/flow/ranking views actually present. Keep module name distinct from generic screener.
- Start with a temporary Terminal-backend adapter to explicitly allowlisted StratLab Smart Money read endpoints. No generic arbitrary-path proxy. Bind identity and tenant checks to the request.
- Initially keep operational mutations in one source system or proxy only explicitly inventoried authenticated mutation endpoints. Do not fork state into browser localStorage.
- Map selections to chart markers and research snapshot actions; show source, freshness, stale/error state and metric meaning. Do not represent inferred positioning as certain institutional intent.
- Preserve all current filters, pinned wallets, alert preferences and saved views in migration mapping.

Tests: unavailable source, pagination/filter parity, multi-user isolation, missing symbols, empty/stale signals, reconnect deduplication and click-to-chart.
Exit: UI parity and navigation accepted while original writer remains unchanged.
Rollback: disable panel and return to existing UI; no data ownership change yet.

### T05 — Portable runtime integration and durable operational store

Tasks:
- Install/move portable domain/runtime code through a versioned package or explicit subtree transfer with provenance. Do not create two drifting algorithm copies.
- Mount through verified module registry; proposed public prefix /api/v1/modules/smart-money. Preserve older source clients through an explicit compatibility adapter during deprecation.
- Define module start/stop/health hooks; enforce single collector owner with lease/fence or process-level deployment guarantee plus failover controls.
- Use transactional storage adequate for measured workload. Do not replace durable state with JSON files just to avoid a dependency. SQLite may remain valid for a single writer; test locking, backup and restart first.
- Add unique constraints on sourceEventId/venue identifiers, wallet IDs scoped by chain/venue, tenant ownership and notification idempotency. Preserve raw-source references and availableAt.
- Handle provider limits, reconnect/backfill checkpoints, late events, reorg/revisions if applicable, and bounded retention. Failed jobs must be visible and restartable.
- Provide authenticated snapshot export/read endpoints for StratLab. Include stable schema version, content digest, coverage, provenance and access policy.

Tests: restart, collector duplication attempt, failed backfill, duplicate event, database busy/recovery, shutdown/lease expiry, health with stale feed, snapshot determinism and export authorization.
Exit: collector works in staging; no production ownership flip yet.

### T06 — Smart Money cutover (depends T04/T05 and StratLab S05)

Follow the "Data migration protocol" section below exactly. Terminal-side steps are performed by the Terminal repo; here, deliver the Terminal-side checklist as a runbook. Required artifacts: source/destination schema mapping, backup/restore proof, dry-run counts/hashes, checkpoint, rejects report, owner-transfer steps, alert dedupe ledger, reverse-delta procedure.

At cutover source collectors stop; destination receives final delta, reconciles and becomes sole writer. Enable destination API via flag, keep source read-only. Source compatibility endpoints forward authorized operational requests to Terminal only after Terminal has stopped calling source for them; test absence of proxy loops.

Acceptance: wallet/preferences/signals/history counts reconcile; IDs/deep links persist; no duplicate alerts; new destination writes survive restart; StratLab reads imported snapshots without owning live collector.
Rollback after new writes requires tested delta reconciliation; changing a URL back is not sufficient.

### T07 — Market-data parity, packaging and cleanup

- Keep OAuth/stream behavior unchanged in structural PRs. Verify cross-platform fixtures for calendars, partial bars, corporate actions, session scope, time units and provider fallback provenance.
- Provider fallback must disclose actual source and cannot silently stitch incompatible adjusted/unadjusted histories.
- Complete server TypeScript conversion leaf-first only where useful. Browser stays native ES modules/checkJs unless separately justified.
- Verify actual Electron Node/runtime support or compile server code for its supported runtime. Package every imported runtime file; launch packaged artifact in CI where feasible.
- Verify updater target ownership and signing; remove upstream auto-update configuration only via reviewed change.
- Keep runtime schema libraries in runtime dependencies. Choose one package manager/lockfile; run container unprivileged with only required volumes writable.
- Remove direct provider adapters and temporary StratLab Smart Money proxy only after traffic evidence and agreed rollback window. Preserve compatibility adapter during documented deprecation, not indefinitely by accident.

## 5. Release and operations checklist

Required configuration is validated at startup and documented with secret-free examples: deployment profile, origins/proxies, app session settings, Literoute URL/scoped key, Smart Money store and collector ownership, StratLab URL/scoped client, feature flags.

Metrics: auth denials, chart/feed freshness, Smart Money collection lag, duplicate-drop count, alert failures, AI latency/first-token latency/cancellations/errors, research-link failures. Logs carry app request ID and upstream request ID, not prompt content by default.

Before release: backup/restore and reverse-delta rehearsal; route/OpenAPI drift test; real-browser core flow; container and optional desktop smoke test; approved retention/deprecation window. Keep non-AI market functions usable during gateway failure.

## 6. Do not do

Do not add a quant engine, allow the model to execute trades, publish service keys to the browser, treat localhost as admin identity, run two collectors during transfer, rewrite the UI framework, or alter OAuth and data aggregation inside a type-only refactor.


---

# Shared reference (identical in all three plans)

## 3. Feature and data ownership matrix

All target allocations are PROPOSED. Inventory actual code before removing anything.

| Feature / data | Canonical owner | Other platform behavior |
|---|---|---|
| Interactive charts, layouts, drawings, replay | Terminal | StratLab deep-links or optional embeds |
| Watchlists, live market search, screeners, heatmaps | Terminal | StratLab retains saved research-universe definitions |
| News, options, market calendar and market dashboards | Terminal | StratLab may ingest versioned historical inputs when justified |
| Smart Money live wallets, positions, flows, derivatives radar, funding/OI views | Terminal | StratLab imports point-in-time snapshots for research |
| Smart Money wallet discovery and live ranking | Terminal | StratLab owns unbiased ranking evaluation and historical cohorts |
| Smart Money historical observations / raw source records | Terminal live store and immutable export | StratLab owns imported immutable research snapshots |
| Smart Money signal definitions | Portable versioned pure package | Terminal evaluates live; StratLab evaluates historically |
| Smart Money live alert rules and delivery state | Terminal | StratLab consumes captured events only |
| Signal research metrics, forward performance, backtests | StratLab | Terminal displays summaries/links |
| Strategies, versions, optimization, walk-forward tests | StratLab | Terminal opens artifacts, does not reimplement quant engine |
| Strategy drafts generated by AI | StratLab | Terminal passes authorized context through a research action |
| Research datasets and provenance | StratLab | Terminal links to frozen research dataset identifiers |
| Live provider connections and operational quote cache | Terminal | StratLab uses explicit capture API or supported offline import |
| Risk models, research journal, paper-simulation ledger if present | StratLab | Terminal may offer links or read-only summaries |
| Live execution / real orders | None added | Separate approved project; no inference-to-execution path |
| App chat history, context selection, system prompts, tools | Respective app | Gateway receives only authorized minimum request content |
| AI model credentials, routing, provider retries, usage, limits | Literoute | App backends use scoped non-admin service credentials |
| Identity | Shared issuer if multi-user deployment warrants it | Each backend validates tokens and enforces local resource access |
| App settings | Respective app | Literoute settings contain AI infrastructure only |

A common market-data contract is necessary; a new market-data microservice is not necessary now. Terminal owns live adapters by default. Keep StratLab's existing acquisition path until parity and independence requirements are tested. If scheduled research must operate while Terminal is stopped, package reusable adapters as a library or move collection to a separately deployable worker later. Do not call duplicate caches a single source of truth.

## 5. Contracts to freeze before migrations

### Instrument and bar semantics
- Instrument identity: instrumentId, assetClass, venue, providerSymbols, quoteCurrency, priceScale, quantityScale. Distinguish spot, perpetual, futures, equity, and chain/token contract identity.
- Do not use symbol text alone as a primary key; kPEPE/PEPE, exchange suffixes, multipliers, and stock/crypto collisions require explicit mapping.
- Store instants as RFC3339 UTC; chart bridge explicitly uses epoch SECONDS. Convert only at adapters and test milliseconds rejection.
- Bars state interval, open/close-time meaning, calendar, exchange timezone, session scope, adjustments, final/partial status, provider and retrieval time.
- Snapshot identity includes revision/content digest, provider, requested/actual range, gaps, transformations, and synthetic status.
- Signal identity includes sourceEventId, instrumentId, observedAt, availableAt, optional eventTime, algorithmVersion, rawSourceRef, revision, and confidence semantics.
- Historical evaluation filters availableAt <= decisionTime, not merely eventTime <= decisionTime. Revised wallet labels and backfilled observations must not leak into historical tests.

### Cross-platform links and events
Proposed routes, subject to inventory:
- Terminal canonical URL /workspace?instrumentId=...&tf=...&at=...&signalId=...
- StratLab /research/strategies/:id, /research/backtests/:id, /research/datasets/:id
- Preserve existing Terminal ?s=...&tf=...&t=<unixSec> parser as compatibility adapter.
- Return links use allowlisted app-relative locations; never arbitrary external redirect URLs.
- Bridge envelope: {version:1, requestId, type, payload}; validate origin AND event.source, validate payload, bound message size and marker count, send to exact target origin.
- Persistent events have eventId, eventType, schemaVersion, aggregateId, occurredAt, availableAt and payload. Consumers deduplicate; reconnect uses cursor/resync. Do not promise exactly-once delivery.

### AI contract
Proposed baseline: POST /v1/chat/completions, OpenAI-compatible subset. Alias names such as terminal-assistant and research-assistant are PROPOSED, not existing model IDs.
- App backend constructs messages and supplies a policy-approved alias, stream flag, bounded output, and supported capabilities.
- Authenticate with separate Terminal and StratLab keys; user attribution is backend-derived, never trusted from browser-supplied headers.
- Gateway returns request ID, selected model identity where supported, usage, and standard errors. Define and test supported fields before relying on structured outputs or tools.
- Gateway owns provider retry/fallback. App client does not retry POST automatically. Never replay a partially delivered completion transparently.
- Chat history is app-owned. Gateway logging defaults to metadata only; prompt/response retention requires explicit policy and access controls.
- App-local tools are authenticated and authorized separately. Model output never grants permission to access another user's strategy or trigger execution.

## 6. Shared identity and security

Near term: same-origin reverse proxy routes /terminal and /research if both support base paths; otherwise separate origins with explicit allowlists. First verify asset paths, WebSocket/SSE handling, callback URLs and cookie scope. Do not force subpath hosting without tests.

For multi-user use a standard issuer with audience-scoped credentials or backend session integration; do not copy auth databases or assume Terminal user 1 equals StratLab user 1. Map stable subject identifiers explicitly. Service identity authorizes the app; per-user context authorizes each resource. A broad service token is not user authorization.

For local-only mode keep loopback binding, Origin/Host validation, CSRF defenses for cookie-authenticated mutations, and explicit local sessions. Loopback and Docker source IP are not reliable identity. Configure trusted proxies, never blindly trust X-Forwarded-For. No secrets in URL, browser storage, logs, or Markdown.

## 7. Data migration protocol (required for Smart Money)

1. Inventory source tables/files, collectors, timers, identifiers, per-user ownership, secrets and retention. Record schema version and row counts.
2. Take encrypted backup, test restore, record source checkpoint and schema digest. Do not migrate unknown ownership to a default admin.
3. Dry-run an idempotent copier into isolated destination staging. Preserve IDs and timestamp semantics; maintain an explicit mapping table if changes are necessary.
4. Reconcile counts by entity/date/tenant, key uniqueness, orphan checks and canonical content hashes. Record rejected records separately with reasons; no silent drops.
5. Shadow-read destination; compare actual response payloads. Keep source the only writer during shadowing. Dry runs must disable collectors and alert deliveries.
6. Cutover: enter maintenance window or use a validated durable delta stream; stop source collectors/writes, drain/checkpoint, copy final delta, reconcile and acquire destination ownership fence.
7. Enable destination writer/collector, change routing flags, run probes. Suppress duplicate notifications using sourceEventId plus delivery idempotency records.
8. Leave source read-only until acceptance window ends. Do not dual-write by default.
9. Rollback before new writes: switch routing and restart source after ownership transfer. After destination writes: freeze both sides, export and reconcile delta back to source using tested reverse migration, then transfer fence. Never restart a stale source database blindly.
10. Delete source tables only after backup retention, explicit sign-off and documented reverse-sync/restore rehearsal.

## 10. Instructions for the implementation AI

Read this file and the matching platform plan. First produce a SOURCE_INVENTORY.md containing checkout SHA, exact paths, routes/methods/auth classifications, job/collector entry points, schema versions and test results. Never mark historical findings verified without locating and testing current code. Discover all existing feature flags and reuse safe ones; proposed names in these plans are illustrative.

Implement one bounded PR at a time with: preconditions, changed files, migration commands, automated tests, observable acceptance criteria and rollback. Use actual package scripts and runtime versions from the checkout, not guessed commands. Separate security/data behavior changes from structural movement. Do not change the quant algorithm, OAuth behavior, updater target, data schema and framework in one PR.

If source contradicts this proposal, document the conflict and adjust implementation without violating ownership/security invariants. Stop for missing Literoute identity, unknown tenant mapping, unrecoverable data, or ambiguous synthetic provenance. Never invent file contents or pretend unavailable tests passed.
