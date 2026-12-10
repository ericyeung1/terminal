## Verification

Before finishing any code, configuration, datafeed, replay, chart, watchlist, or server change:

1. Follow the **Testing and verification** section in `AGENTS.md`.
2. Run syntax checks on modified `.mjs` or `.js` files.
3. Rebuild only when required.
4. Run the relevant automated test.
5. Verify the affected behavior in the browser at `http://localhost:5173` using a hard refresh (`Ctrl+Shift+R`).
6. Report exactly which checks passed, failed, or were not run.

Do not claim a task is complete if required verification was not performed.