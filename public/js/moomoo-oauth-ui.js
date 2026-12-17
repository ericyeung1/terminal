function updateMoomooBadge(connected) {
  const badge = document.getElementById('moomoo-status-badge');
  if (!badge) return;
  badge.hidden = false;
  badge.onclick = () => document.getElementById('settings-btn')?.click();
  badge.classList.toggle('connected', Boolean(connected));
  badge.classList.toggle('disconnected', !connected);
  badge.title = connected
    ? 'Moomoo OAuth connected'
    : 'Moomoo OAuth not connected — open Settings → Data sources to connect';
}

function formatCallbackUrl(status) {
  const fallback = `${window.location.origin}/api/moomoo/oauth/callback`;
  const uri = typeof status?.redirectUri === 'string' && status.redirectUri.trim() ? status.redirectUri.trim() : fallback;
  return uri;
}

async function refreshMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;
  try {
    const r = await fetch('/api/moomoo-oauth/status', {
      credentials: 'include',
      headers: { 'X-Wickline': '1' },
    });
    const st = await r.json();
    updateMoomooBadge(Boolean(st.connected));
    connectBtn.hidden = Boolean(st.connected);
    disconnectBtn.hidden = !st.connected;
    testBtn.hidden = !st.connected;
    if (resEl) {
      const cb = formatCallbackUrl(st);
      resEl.textContent = st.connected
        ? `Connected via OAuth (${st.scope || 'quote:read'}). Callback: ${cb}`
        : `Not connected. Click "Connect Moomoo" to sign in via OAuth 2.1. Callback: ${cb}`;
    }
  } catch (e) {
    updateMoomooBadge(false);
    if (resEl) resEl.textContent = 'OAuth status unavailable: ' + e.message;
  }
}

function initMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;

  let popupPollTimer = null;
  const clearPopupPoll = () => {
    if (popupPollTimer) {
      clearInterval(popupPollTimer);
      popupPollTimer = null;
    }
  };

  connectBtn.addEventListener('click', async () => {
    clearPopupPoll();
    connectBtn.disabled = true;
    if (resEl) resEl.textContent = 'Preparing Moomoo OAuth login...';
    try {
      const r = await fetch('/api/moomoo-oauth/login?mode=json', {
        credentials: 'include',
        headers: { Accept: 'application/json', 'X-Wickline': '1' },
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data?.url || !/^https:\/\//i.test(String(data.url))) {
        throw new Error(data?.error || `Failed to start Moomoo OAuth (HTTP ${r.status})`);
      }
      const popup = window.open(data.url, 'moomoo-oauth', 'width=540,height=720');
      if (!popup) {
        if (resEl) resEl.textContent = 'Popup was blocked by your browser. Please allow popups for this site and try again.';
        return;
      }
      if (resEl) {
        const cb = data.redirectUri || `${window.location.origin}/api/moomoo/oauth/callback`;
        resEl.textContent = `Complete Moomoo sign-in in the popup window. Callback: ${cb}`;
      }
      const startedAt = Date.now();
      popupPollTimer = setInterval(() => {
        if (popup.closed || Date.now() - startedAt > 10 * 60 * 1000) {
          clearPopupPoll();
          window.__wicklineMoomooResetStatus?.();
          refreshMoomooOAuthUi();
          window.__wicklineSearchRefresh?.();
        }
      }, 500);
    } catch (e) {
      if (resEl) resEl.textContent = 'Moomoo login failed: ' + (e?.message || String(e));
    } finally {
      connectBtn.disabled = false;
    }
  });

  disconnectBtn?.addEventListener('click', async () => {
    clearPopupPoll();
    await fetch('/api/moomoo-oauth/logout', { method: 'POST', credentials: 'include', headers: { 'X-Wickline': '1' } });
    window.__wicklineMoomooResetStatus?.();
    refreshMoomooOAuthUi();
    window.__wicklineSearchRefresh?.();
  });

  testBtn?.addEventListener('click', async () => {
    if (resEl) resEl.textContent = 'Testing Moomoo OAuth WebSocket...';
    try {
      const r = await fetch('/api/moomoo-oauth/test', { credentials: 'include', headers: { 'X-Wickline': '1' } });
      const d = await r.json();
      if (resEl) resEl.textContent = d.ok ? 'Connected and authenticated via Moomoo OAuth.' : `Error: ${d.error || 'Failed'}`;
    } catch (e) {
      if (resEl) resEl.textContent = 'Test failed: ' + e.message;
    }
  });

  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin) return;
    if (ev.data?.type === 'moomoo-oauth-done') {
      clearPopupPoll();
      window.__wicklineMoomooResetStatus?.();
      refreshMoomooOAuthUi();
      window.__wicklineSearchRefresh?.();
    } else if (ev.data?.type === 'moomoo-oauth-error') {
      clearPopupPoll();
      if (resEl) resEl.textContent = 'Moomoo OAuth error: ' + String(ev.data.error || 'Authorization failed');
    }
  });

  document.getElementById('settings-btn')?.addEventListener('click', refreshMoomooOAuthUi);
  refreshMoomooOAuthUi();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMoomooOAuthUi);
} else {
  initMoomooOAuthUi();
}


// ---------------------------------------------------------------------------
// Moomoo OAuth data provider for unified SymbolSearch, clean labels & routing
// ---------------------------------------------------------------------------
(function installMoomooSearchAndRouting() {
  if (window.__moomooSearchInstalled) return;
  window.__moomooSearchInstalled = true;

  let moomooConnected = false;
  let statusChecked = false;
  const origFetch = (...args) => window.fetch(...args);

  const MOOMOO_POPULAR = [
    { symbol: 'US.AAPL', name: 'Apple Inc.', type: 'Stock', exchange: 'US' },
    { symbol: 'US.NVDA', name: 'NVIDIA Corporation', type: 'Stock', exchange: 'US' },
    { symbol: 'US.TSLA', name: 'Tesla, Inc.', type: 'Stock', exchange: 'US' },
    { symbol: 'US.SPY', name: 'SPDR S&P 500 ETF', type: 'ETF', exchange: 'US' },
    { symbol: 'US.QQQ', name: 'Invesco QQQ', type: 'ETF', exchange: 'US' },
  ];

  // Clean up MOOMOO:US.AAPL -> AAPL in top bar, chart header, and tab title
  function cleanDisplayText() {
    const clean = (t) => t.replace(/MOOMOO:(?:US\.)?/g, '');
    if (document.title.includes('MOOMOO:')) document.title = clean(document.title);
    const ticker = document.getElementById('symbol-ticker');
    if (ticker && ticker.textContent.includes('MOOMOO:')) ticker.textContent = clean(ticker.textContent);
    document.querySelectorAll('#charts .pane-title, #charts .legend-symbol, #charts [class*="symbol"], #charts [class*="title"], #wl-rows *').forEach((el) => {
      if (el.childNodes.length === 1 && el.firstChild.nodeType === 3 && el.textContent.includes('MOOMOO:')) {
        const row = el.closest('[data-symbol], [data-sym], .wl-row, .ql-row, li, div');
        if (row) row.dataset.isMoomoo = '1';
        el.textContent = clean(el.textContent);
      }
    });
    // Replace "Yahoo Finance" subtitle with "Moomoo" on Moomoo watchlist rows
    document.querySelectorAll('#wl-rows [data-is-moomoo="1"], #wl-rows [data-symbol*="MOOMOO:"], #wl-rows [data-sym*="MOOMOO:"]').forEach((row) => {
      row.querySelectorAll('*').forEach((el) => {
        const txt = el.textContent.trim();
        if (el.childNodes.length === 1 && el.firstChild.nodeType === 3 && (txt === 'Yahoo' || txt === 'Yahoo Finance')) {
          el.textContent = 'Moomoo';
        }
      });
    });
  }

  async function checkMoomooStatus(force = false) {
    if (statusChecked && moomooConnected && !force) return true;
    try {
      const r = await origFetch('/api/moomoo-oauth/status');
      const st = await r.json();
      moomooConnected = Boolean(st?.connected);
      statusChecked = true;
      updateMoomooBadge(moomooConnected);
    } catch {
      moomooConnected = false;
      statusChecked = false;
      updateMoomooBadge(false);
    }
    return moomooConnected;
  }

  window.__wicklineMoomooResetStatus = () => {
    moomooConnected = false;
    statusChecked = false;
  };

  window.__wicklineMoomooConnectionState = () => ({ connected: moomooConnected, checked: statusChecked });

  /**
   * Unified search provider consumed by SymbolSearch in public/js/search.js.
   * Returns raw items that SymbolSearch normalizes and renders with the exact
   * same layout, highlighting, filters, and keyboard navigation as all other exchanges.
   */
  window.__wicklineMoomooSearch = async (query) => {
    const connected = await checkMoomooStatus();
    if (!connected) return { connected: false, items: [] };

    const q = String(query || '').trim();
    if (!q) return { connected: true, items: MOOMOO_POPULAR };

    try {
      const r = await origFetch('/api/moomoo-oauth/search?q=' + encodeURIComponent(q));
      if (!r.ok) return { connected: true, items: [] };
      const data = await r.json();
      const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
      return { connected: true, items };
    } catch {
      return { connected: true, items: [] };
    }
  };

  function wireDisplayCleaner() {
    // Coalesce: live quotes mutate the DOM constantly, so clean at most once per 250 ms and
    // drop the records our own edits caused (otherwise the cleanup retriggers itself).
    let cleanTimer = null;
    const observer = new MutationObserver(() => {
      if (cleanTimer) return;
      cleanTimer = setTimeout(() => {
        cleanTimer = null;
        cleanDisplayText();
        observer.takeRecords();
      }, 250);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    cleanDisplayText();
    window.addEventListener('message', (ev) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data?.type === 'moomoo-oauth-done') {
        checkMoomooStatus(true).then(() => window.__wicklineSearchRefresh?.());
      }
    });
    checkMoomooStatus();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireDisplayCleaner);
  else wireDisplayCleaner();
})();
