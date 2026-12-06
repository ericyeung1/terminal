async function refreshMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;
  try {
    const r = await fetch('/api/moomoo-oauth/status');
    const st = await r.json();
    connectBtn.hidden = Boolean(st.connected);
    disconnectBtn.hidden = !st.connected;
    testBtn.hidden = !st.connected;
    if (resEl) {
      resEl.textContent = st.connected
        ? `Connected via OAuth (${st.scope || 'quote:read'}).`
        : 'Not connected. Click "Connect Moomoo" to sign in via OAuth 2.1.';
    }
  } catch (e) {
    if (resEl) resEl.textContent = 'OAuth status unavailable: ' + e.message;
  }
}

function initMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;

  connectBtn.addEventListener('click', () => {
    window.open('/api/moomoo-oauth/login', 'moomoo-oauth', 'width=540,height=720');
  });

  disconnectBtn?.addEventListener('click', async () => {
    await fetch('/api/moomoo-oauth/logout', { method: 'POST' });
    window.__wicklineMoomooResetStatus?.();
    refreshMoomooOAuthUi();
    window.__wicklineSearchRefresh?.();
  });

  testBtn?.addEventListener('click', async () => {
    if (resEl) resEl.textContent = 'Testing Moomoo OAuth WebSocket...';
    try {
      const r = await fetch('/api/moomoo-oauth/test');
      const d = await r.json();
      if (resEl) resEl.textContent = d.ok ? 'Connected and authenticated via Moomoo OAuth.' : `Error: ${d.error || 'Failed'}`;
    } catch (e) {
      if (resEl) resEl.textContent = 'Test failed: ' + e.message;
    }
  });

  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'moomoo-oauth-done') {
      window.__wicklineMoomooResetStatus?.();
      refreshMoomooOAuthUi();
      window.__wicklineSearchRefresh?.();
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
  const origFetch = window.fetch.bind(window);
  const OrigEventSource = window.EventSource;

  const MOOMOO_POPULAR = [
    { symbol: 'US.AAPL', name: 'Apple Inc.', type: 'Stock', exchange: 'US' },
    { symbol: 'US.NVDA', name: 'NVIDIA Corporation', type: 'Stock', exchange: 'US' },
    { symbol: 'US.TSLA', name: 'Tesla, Inc.', type: 'Stock', exchange: 'US' },
    { symbol: 'US.SPY', name: 'SPDR S&P 500 ETF', type: 'ETF', exchange: 'US' },
    { symbol: 'US.QQQ', name: 'Invesco QQQ', type: 'ETF', exchange: 'US' },
  ];

  window.fetch = (input, init) => {
    try {
      const urlStr = typeof input === 'string' ? input : input?.url || '';
      if (urlStr.includes('/api/yahoo/chart')) {
        const u = new URL(urlStr, location.origin);
        const sym = u.searchParams.get('symbol') || '';
        if (sym.startsWith('MOOMOO:')) {
          u.pathname = '/api/moomoo-oauth/chart';
          u.searchParams.set('symbol', sym.slice('MOOMOO:'.length));
          return origFetch(u.toString(), init);
        }
      }
    } catch {}
    return origFetch(input, init);
  };

  if (typeof OrigEventSource === 'function') {
    window.EventSource = function (url, cfg) {
      try {
        const u = new URL(url, location.origin);
        if (u.pathname === '/api/yahoo/stream') {
          const syms = (u.searchParams.get('symbols') || '').split(',').map(x => x.trim()).filter(Boolean);
          const moomooSyms = syms.filter(x => x.startsWith('MOOMOO:')).map(x => x.slice('MOOMOO:'.length));
          if (moomooSyms.length && moomooSyms.length === syms.length) {
            u.pathname = '/api/moomoo-oauth/stream';
            u.searchParams.set('symbols', moomooSyms.join(','));
            return new OrigEventSource(u.toString(), cfg);
          }
        }
      } catch {}
      return new OrigEventSource(url, cfg);
    };
    window.EventSource.prototype = OrigEventSource.prototype;
  }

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
    } catch {
      moomooConnected = false;
      statusChecked = false;
    }
    return moomooConnected;
  }

  window.__wicklineMoomooResetStatus = () => {
    moomooConnected = false;
    statusChecked = false;
  };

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
    new MutationObserver(cleanDisplayText).observe(document.body, { childList: true, subtree: true, characterData: true });
    cleanDisplayText();
    window.addEventListener('message', (ev) => {
      if (ev.data?.type === 'moomoo-oauth-done') {
        checkMoomooStatus(true).then(() => window.__wicklineSearchRefresh?.());
      }
    });
    checkMoomooStatus();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireDisplayCleaner);
  else wireDisplayCleaner();
})();
