---
name: wickline-terminal
description: Architecture, datafeeds, extended-hours rules, replay clock, and PowerShell/Docker workflow for the Wickline trading terminal (v0.1.24). Load this skill before inspecting or modifying any file in project/terminal.
---

# Wickline Terminal Skill

## When to Use
Use this skill for any task in `G:\My Drive\project\terminal` (`http://localhost:5173`, Docker Compose, `v0.1.24`).

## Non-Negotiable Rules
1. **Never guess file contents or schemas.** Inspect exact lines with `Select-String` or `Get-Content` before patching.
2. **Preserve the API-key Moomoo source.** OAuth Moomoo (`moomooOAuth` / `moomooOAuthStreamer`) is an *additional* source, never a replacement.
3. **PowerShell-first patches:** Use `@' ... '@ | Set-Content _patch.mjs -Encoding UTF8` (avoids PowerShell quote-escaping errors), run `node --check <file>` before rebuilding, then rebuild with `docker compose up -d --build`.
4. **Browser verification:** Always instruct a hard refresh (`Ctrl+Shift+R`) at `http://localhost:5173`.

## Quick File Map
- `server.mjs` — Node.js HTTP/SSE server, `/api/yahoo/*`, `/api/moomoo-oauth/*`, `/api/stream`, `/api/health`. (Restored from `_archive/server.mjs.v24.bak`.)
- `public/js/datafeed.js` — `YahooLive`, `YahooFeed`, `QuoteStream` (`startYahoo`, `startMoomoo`), RTH/Ext routing, 10s batch quote polling.
- `public/js/chart-view.js` — Lightweight Charts wrapper, `setExtended()` / `applyExtLine()`, Bar Replay (`applyReplayClock`, `syncReplayBar`, `_emitReplayClock`).
- `public/js/quote-list.js` — Watchlist rendering (`onQuote`, `paint`), flash animations, and left-edge `.wl-splitter` resize handle (`--wl-w`).
- `public/css/style.css` — 3-column CSS Grid (`48px minmax(0, 1fr) var(--wl-w, 420px)`).

## Critical Invariants
- **YahooLive session field is `t.m`** (`0` = Pre, `1` = RTH, `2` = Post), **never** `t.mh`.
- **Extended-Hours Watchlist:** During US RTH (Mon–Fri 09:30–16:00 ET), live ticks update `Last`/`Chg%`. Outside RTH, `Last`/`Chg%` lock to RTH close and live prices stream to `Ext`/`Ext%` (relative to RTH close) with 10s `/api/yahoo/quotes` polling for both Yahoo and Moomoo rows.
- **Chart Extended-Hours Line:** Seeded on load from `/api/yahoo/quotes` for Yahoo & Moomoo stock/ETF charts; ignores out-of-RTH `null` clears from `REGULAR_SESSION` heartbeats.
- **Watchlist Resizing:** Controlled only by `--wl-w` via `.wl-splitter` (saved in `localStorage['wl.width']`). Never set inline `wl.style.width`.
- **Replay Clock:** `_emitReplayClock` dispatches `wickline-replay-change` from `applyReplayClock()` and `syncReplayBar()`.

## References
Load these only when working on the matching subsystem:
- `references/architecture.md` — Routes, grid layout, and module boundaries.
- `references/data-extended-hours.md` — Streaming, RTH/Ext math, and Moomoo/Yahoo parity.
- `references/replay-roadmap.md` — Bar Replay sync and open backlog (Watchlist replay, News cutoff, Screener replay, Replay Reports).
