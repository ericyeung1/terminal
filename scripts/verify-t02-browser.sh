#!/usr/bin/env bash
set -euo pipefail

TERMINAL_URL="${TERMINAL_URL:-http://localhost:3000}"
HOST_PORT="${HOST_PORT:-41998}"
HOST_ORIGIN="http://127.0.0.1:${HOST_PORT}"

mkdir -p .playwright-cli

# Start ephemeral fake StratLab host server for iframe bridge & returnTo verification.
node -e '
const http = require("node:http");
const hostPort = Number(process.env.HOST_PORT || 41998);
const terminalUrl = process.env.TERMINAL_URL || "http://localhost:3000";

const hostHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Fake StratLab Host (T02 Browser Test)</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0b0e14; color: #e2e8f0; display: flex; flex-direction: column; height: 100vh; }
    header { padding: 8px 14px; background: #111827; border-bottom: 1px solid #1f2937; display: flex; gap: 10px; align-items: center; font-size: 13px; }
    #status { color: #38bdf8; font-weight: 600; }
    main { flex: 1; display: grid; grid-template-columns: 1fr 0px; }
    #terminal-frame { width: 100%; height: 100%; border: 0; }
    #rogue-frame { width: 0; height: 0; border: 0; visibility: hidden; }
  </style>
</head>
<body>
  <header>
    <strong>Fake StratLab Host</strong>
    <span id="status">waiting</span>
    <span id="events-count">events: 0</span>
  </header>
  <main>
    <iframe id="terminal-frame" src="${terminalUrl}/workspace?embed=1&instrumentId=perp:binancef:1000PEPEUSDT&tf=1h&returnTo=%2Fworkspace%3FinstrumentId%3Deq%3Anasdaq%3AAAPL"></iframe>
    <iframe id="rogue-frame" src="/rogue"></iframe>
  </main>
  <script>
    window.__hostEvents = [];
    window.addEventListener("message", (ev) => {
      if (ev.origin !== new URL("${terminalUrl}").origin) return;
      window.__hostEvents.push({ origin: ev.origin, data: ev.data });
      document.getElementById("events-count").textContent = "events: " + window.__hostEvents.length;
      const t = ev.data?.type || "";
      if (t) document.getElementById("status").textContent = "last: " + t;
    });
    window.__sendToTerminal = (msg) => {
      const f = document.getElementById("terminal-frame");
      f.contentWindow.postMessage(msg, new URL("${terminalUrl}").origin);
    };
    window.__sendRogueSpoof = () => {
      const rogue = document.getElementById("rogue-frame");
      rogue.contentWindow.postMessage({ action: "spoof" }, window.location.origin);
    };
  </script>
</body>
</html>`;

const rogueHtml = `<!doctype html>
<html><body><script>
  window.addEventListener("message", () => {
    try {
      const target = window.parent.frames[0];
      target.postMessage({
        version: 1,
        requestId: "rogue-1",
        type: "wickline:setSymbol",
        payload: { symbol: "YAHOO:TSLA" }
      }, new URL("${terminalUrl}").origin);
    } catch {}
  });
</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === "/rogue") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(rogueHtml);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(hostHtml);
});

server.listen(hostPort, "127.0.0.1", () => {
  process.stdout.write("FAKE_HOST_READY:" + hostPort + "\n");
});
' &
HOST_PID=$!

cleanup() {
  playwright-cli close >/dev/null 2>&1 || true
  kill "${HOST_PID}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Wait for fake host server to listen
for _ in $(seq 1 30); do
  if curl -fsS "${HOST_ORIGIN}/" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

# 1. Verify Terminal server is reachable
curl -fsS "${TERMINAL_URL}/api/health" >/dev/null

# 2. Open fake StratLab host embedding Terminal in real headless Chromium
playwright-cli open --browser=chromium "${HOST_ORIGIN}/"
playwright-cli resize 1440 900

# 3. Run full embed bridge + malicious sender + marker + click + replay + clear verification inside real Chromium
playwright-cli run-code 'async (page) => {
  const frame = page.frameLocator("#terminal-frame");
  await page.waitForFunction(() => {
    const f = document.getElementById("terminal-frame");
    return Boolean(f && f.contentWindow);
  }, { timeout: 15000 });

  // Wait for Terminal workspace hook inside iframe
  const childFrame = page.frames().find((f) => f.url().includes("/workspace"));
  if (!childFrame) throw new Error("Terminal child iframe not found");

  await childFrame.waitForFunction(() => Boolean(window.__wicklineWorkspace && window.__wicklineWorkspace.getState().symbol), { timeout: 15000 });

  const initialState = await childFrame.evaluate(() => window.__wicklineWorkspace.getState());
  if (initialState.symbol !== "BINANCEF:1000PEPEUSDT") {
    throw new Error("Expected initial canonical instrumentId resolution to BINANCEF:1000PEPEUSDT, got: " + initialState.symbol);
  }
  if (initialState.tf !== "1h") {
    throw new Error("Expected initial timeframe 1h, got: " + initialState.tf);
  }

  // A. Versioned handshake wickline:hello -> wickline:ready
  await page.evaluate(() => {
    window.__sendToTerminal({ version: 1, requestId: "req-hello-1", type: "wickline:hello", payload: {} });
  });
  await page.waitForFunction(() => window.__hostEvents.some((e) => e.data?.type === "wickline:ready" && e.data?.requestId === "req-hello-1"), { timeout: 5000 });

  // B. Malicious sibling iframe sender (same allowed origin, WRONG event.source) MUST be rejected
  await page.evaluate(() => window.__sendRogueSpoof());
  await page.waitForTimeout(400);
  const afterRogue = await childFrame.evaluate(() => window.__wicklineWorkspace.getState());
  if (afterRogue.symbol !== "BINANCEF:1000PEPEUSDT") {
    throw new Error("Malicious sibling iframe spoof changed symbol to: " + afterRogue.symbol);
  }

  // C. Valid host switches symbol via canonical instrumentId eq:nasdaq:AAPL
  await page.evaluate(() => {
    window.__sendToTerminal({
      version: 1,
      requestId: "req-sym-1",
      type: "wickline:setSymbol",
      payload: { instrumentId: "eq:nasdaq:AAPL" }
    });
  });
  await childFrame.waitForFunction(() => window.__wicklineWorkspace.getState().symbol === "YAHOO:AAPL", { timeout: 10000 });

  // D. Host sends markers with RFC3339 eventTime + availableAt + StratLab IDs
  await page.evaluate(() => {
    window.__sendToTerminal({
      version: 1,
      requestId: "req-mk-1",
      type: "wickline:addMarkers",
      payload: {
        source: "stratlab",
        markers: [
          {
            id: "sig-brk-1",
            instrumentId: "eq:nasdaq:AAPL",
            time: "2025-01-15T15:30:00Z",
            eventTime: "2025-01-15T15:30:00Z",
            availableAt: "2025-01-15T15:30:02Z",
            position: "belowBar",
            shape: "arrowUp",
            color: "#22c55e",
            text: "Breakout Long",
            strategyId: "strat-momentum-v2",
            backtestId: "bt-2026-q1",
            datasetId: "ds-us-daily"
          }
        ]
      }
    });
  });
  await childFrame.waitForFunction(() => window.__wicklineWorkspace.getState().markers.length === 1, { timeout: 5000 });

  // E. Trigger marker selection/click -> host receives wickline:markerClicked & research bar renders safe StratLab links
  const clicked = await childFrame.evaluate(() => window.__wicklineWorkspace.selectMarker("sig-brk-1"));
  if (!clicked || clicked.id !== "sig-brk-1") {
    throw new Error("selectMarker did not return sig-brk-1");
  }
  await page.waitForFunction(() => window.__hostEvents.some((e) => e.data?.type === "wickline:markerClicked" && e.data?.payload?.marker?.id === "sig-brk-1"), { timeout: 5000 });

  const researchLinks = await childFrame.evaluate(() => {
    const bar = document.getElementById("research-nav-bar");
    if (!bar || bar.hidden) return null;
    return {
      text: bar.textContent,
      strategyHref: bar.querySelector("a[data-research-kind=\"strategy\"]")?.getAttribute("href") || null,
      backtestHref: bar.querySelector("a[data-research-kind=\"backtest\"]")?.getAttribute("href") || null,
      datasetHref: bar.querySelector("a[data-research-kind=\"dataset\"]")?.getAttribute("href") || null,
      returnHref: bar.querySelector("a.rn-return")?.getAttribute("href") || null,
    };
  });
  if (!researchLinks || !researchLinks.strategyHref?.includes("/research/strategies/strat-momentum-v2")) {
    throw new Error("Missing validated StratLab strategy link in #research-nav-bar: " + JSON.stringify(researchLinks));
  }
  if (!researchLinks.backtestHref?.includes("/research/backtests/bt-2026-q1")) {
    throw new Error("Missing validated StratLab backtest link: " + JSON.stringify(researchLinks));
  }
  if (!researchLinks.returnHref?.startsWith("/workspace?")) {
    throw new Error("Missing safe returnTo link: " + JSON.stringify(researchLinks));
  }

  // F. Invalid millisecond setReplayTime MUST return wickline:error (single time adapter enforcement)
  await page.evaluate(() => {
    window.__sendToTerminal({
      version: 1,
      requestId: "req-bad-ms",
      type: "wickline:setReplayTime",
      payload: { time: 1700000000000 }
    });
  });
  await page.waitForFunction(() => window.__hostEvents.some((e) => e.data?.type === "wickline:error" && e.data?.requestId === "req-bad-ms"), { timeout: 5000 });

  // G. Valid Unix seconds setReplayTime -> replay mode activates and host receives wickline:replayChanged
  await page.evaluate(() => {
    window.__sendToTerminal({
      version: 1,
      requestId: "req-replay-1",
      type: "wickline:setReplayTime",
      payload: { time: 1736955000 }
    });
  });
  await childFrame.waitForFunction(() => window.__wicklineWorkspace.getState().replayActive === true, { timeout: 10000 });
  await page.waitForFunction(() => window.__hostEvents.some((e) => e.data?.type === "wickline:replayChanged" && e.data?.payload?.active === true), { timeout: 5000 });

  // Capture embed screenshot while marker, research bar, and replay state are active
  await page.screenshot({ path: ".playwright-cli/t02-embed-bridge-v2.png", timeout: 20000 });

  // H. Clear markers via bridge -> marker count returns to 0
  await page.evaluate(() => {
    window.__sendToTerminal({
      version: 1,
      requestId: "req-clear-1",
      type: "wickline:clearMarkers",
      payload: { source: "stratlab" }
    });
  });
  await childFrame.waitForFunction(() => window.__wicklineWorkspace.getState().markers.length === 0, { timeout: 5000 });

  console.log("EMBED_TEST_OK", JSON.stringify({ initialState, researchLinks, hostEventTypes: await page.evaluate(() => window.__hostEvents.map((e) => e.data?.type)) }));
}'

# 4. Direct workspace link -> click Return to legacy ?s=&tf= -> reload & confirm selection persists
playwright-cli goto "${TERMINAL_URL}/workspace?instrumentId=eq:nasdaq:AAPL&tf=1h&returnTo=%2F%3Fs%3DYAHOO%3ANVDA%26tf%3D15m"
playwright-cli run-code 'async (page) => {
  await page.waitForFunction(() => Boolean(window.__wicklineWorkspace && window.__wicklineWorkspace.getState().symbol === "YAHOO:AAPL"), { timeout: 15000 });
  const returnLink = page.locator("#research-nav-bar a.rn-return");
  await returnLink.waitFor({ state: "visible", timeout: 5000 });
  await Promise.all([
    page.waitForURL((u) => u.search.includes("s=YAHOO") && u.search.includes("tf=15m"), { timeout: 10000 }),
    returnLink.click(),
  ]);
  await page.waitForFunction(() => {
    const st = window.__wicklineWorkspace?.getState();
    return st && st.symbol === "YAHOO:NVDA" && st.tf === "15m";
  }, { timeout: 15000 });

  // Wait for debounced saveWorkspace() (150ms) before testing page reload persistence
  await page.waitForTimeout(400);

  // Navigate to bare "/" (no query string) to prove localStorage persistence restores selection across refresh
  await page.goto(new URL("/", page.url()).toString(), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const st = window.__wicklineWorkspace?.getState();
    return st && st.symbol === "YAHOO:NVDA" && st.tf === "15m";
  }, { timeout: 15000 });

  await page.screenshot({ path: ".playwright-cli/t02-workspace-return-v2.png", timeout: 20000 });
  const finalState = await page.evaluate(() => window.__wicklineWorkspace.getState());
  console.log("WORKSPACE_RETURN_PERSIST_OK", JSON.stringify(finalState));
}'

playwright-cli console
echo "T02_REAL_BROWSER_TEST_PASSED"
