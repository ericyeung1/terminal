# Wickline Terminal — Agent Onboarding Guide

## Environment & Workflow
- **Project Root:** `G:\My Drive\project\terminal` (syncs with Google Drive)
- **Version:** `v0.1.24` (Docker Edition)
- **Local URL:** `http://localhost:5173`
- **Build & Restart:** `docker compose up -d --build` (then hard-refresh browser with `Ctrl+Shift+R`)
- **Syntax Check Before Rebuilding:** Always run `node --check <file>` on modified `.mjs`/`.js` files.

## Hard Rules
1. **Never guess file contents or schemas.** Inspect with `Select-String` / `Get-Content` first.
2. **Preserve existing API-key Moomoo source.** OAuth Moomoo (`moomooOAuth` / `moomooOAuthStreamer`) is an *additional* source, not a replacement.
3. **PowerShell-first:** Provide copy-pasteable PowerShell scripts using `@' ... '@ | Set-Content` (avoids PowerShell quote-escaping bugs).
4. **Backups:** Root `server.mjs` was restored from `_archive/server.mjs.v24.bak`.

## Core File Map
- `server.mjs` — Node.js HTTP/SSE server, API routes (`/api/yahoo/*`, `/api/moomoo-oauth/*`, `/api/health`, `/api/test/connection`), Yahoo & Moomoo streamers.
- `public/js/datafeed.js` — `YahooLive`, `YahooFeed`, `QuoteStream` (`startYahoo`, `startMoomoo`), RTH/Ext routing, 10s batch quote polling.
- `public/js/chart-view.js` — Lightweight Charts wrapper, `setExtended()` / `applyExtLine()`, Bar Replay engine (`applyReplayClock`, `syncReplayBar`, `_emitReplayClock`).
- `public/js/quote-list.js` — Watchlist rendering (`onQuote`, `paint`), flash animations, and left-edge `.wl-splitter` resize handle.
- `public/css/style.css` — Main CSS Grid layout (`grid-template-columns: 48px minmax(0, 1fr) var(--wl-w, 420px)`), Watchlist & chart styles.
- `public/js/moomoo-oauth-ui.js` — Moomoo OAuth UI integration and symbol search/add buttons.
- `public/js/search.js` — Unified symbol search modal.

## Documentation Index
- `docs/ARCHITECTURE.md` — System architecture, grid layout, and API endpoints.
- `docs/DATA_AND_EXTENDED_HOURS.md` — Live quote streaming, RTH vs Extended Hours rules, and Moomoo/Yahoo parity.
- `docs/REPLAY_AND_ROADMAP.md` — Synchronized Bar Replay mechanics and remaining backlog.
