## Testing and verification

Before claiming a change is complete:

1. Run `node --check <modified-file>` for every modified `.mjs` or `.js` file.
2. Rebuild with:
   docker compose up -d --build
3. Run the relevant test:
   docker exec wickline node test/multi-replay.test.mjs
4. Hard-refresh `http://localhost:5173` with `Ctrl+Shift+R`.
5. Verify the affected behavior in the browser.

For changes involving quotes, extended hours, replay, charts, watchlists, APIs,
Moomoo, or Yahoo data, explicitly state:
- What was verified
- Which commands were run
- Test results
- What was not verified

Do not claim success based on assumptions.

## Security and safety rules

- Never commit, print, log, or expose API keys, OAuth tokens, cookies, credentials, or secrets.
- Do not place secrets in client-side JavaScript, browser storage, documentation, tests, or example commands.
- Treat Yahoo and Moomoo responses, URLs, symbols, and user input as untrusted.
- Do not disable authentication, validation, rate limits, error handling, or tests to make a feature work.
- Do not run destructive Docker, filesystem, Git, or network commands without explicit approval.
- Do not modify Moomoo OAuth, API-key Moomoo, SSE streaming, or data-source routing without first explaining the impact.

## Additional files

- `test/` — Automated tests; inspect before changing replay, datafeed, or server behavior.
- `docs/` — Architecture, extended-hours data rules, and replay roadmap.
- `_archive/` — Historical backups; do not treat as active source unless explicitly restoring.
- `docker-compose.yml` — Container build, ports, volumes, and runtime configuration.
- `Dockerfile` — Build and runtime image configuration.
- `package.json` — Dependencies and available scripts.

## Agent workflow

1. Inspect the relevant files and existing patterns.
2. Explain the likely cause and proposed change.
3. Ask for approval before large, risky, or multi-file changes.
4. Make the smallest change that satisfies the request.
5. Run syntax checks and relevant tests.
6. Rebuild only when necessary.
7. Report changed files, commands run, test output, browser verification, and remaining risks.

Do not refactor unrelated code. Do not introduce a new dependency without explaining
why it is necessary and asking for approval.