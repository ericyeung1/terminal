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
    refreshMoomooOAuthUi();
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
    if (ev.data?.type === 'moomoo-oauth-done') refreshMoomooOAuthUi();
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
// Moomoo OAuth Symbol Search rows, exchange tabs, clean labels & routing
// ---------------------------------------------------------------------------
(function installMoomooSearchAndRouting() {
  if (window.__moomooSearchInstalled) return;
  window.__moomooSearchInstalled = true;

  let moomooConnected = false;
  let activeFilter = 'all';
  const origFetch = window.fetch.bind(window);
  const OrigEventSource = window.EventSource;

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
    const clean = (t) => t.replace(/MOOMOO:(?:US.)?/g, '');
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
        if (el.childNodes.length === 1 && el.firstChild.nodeType === 3 && el.textContent.trim() === 'Yahoo Finance') {
          el.textContent = 'Moomoo';
        }
      });
    });
  }

  async function checkMoomooStatus() {
    try {
      const r = await origFetch('/api/moomoo-oauth/status');
      const st = await r.json();
      moomooConnected = Boolean(st.connected);
    } catch { moomooConnected = false; }
    return moomooConnected;
  }

  function applyExchangeFilter() {
    const container = document.getElementById('search-results');
    if (!container) return;
    const f = activeFilter.toLowerCase();
    for (const el of Array.from(container.children)) {
      if (el.classList.contains('moomoo-sr-section')) {
        el.hidden = f !== 'all' && f !== 'moomoo';
        continue;
      }
      if (f === 'all') { el.hidden = false; continue; }
      const txt = (el.textContent || '').toLowerCase();
      if (el.classList.contains('moomoo-sr-row')) {
        el.hidden = f !== 'moomoo';
      } else if (el.tagName === 'DIV' && el.children.length === 0) {
        // Native section headers (e.g. POPULAR)
        el.hidden = f === 'moomoo';
      } else {
        el.hidden = !txt.includes(f);
      }
    }
  }

  function ensureFilterTabs() {
    const modal = document.getElementById('search-modal');
    if (!modal || modal.querySelector('#moomoo-src-tabs')) return;
    const box = modal.querySelector('.search-box');
    if (!box) return;
    const bar = document.createElement('div');
    bar.id = 'moomoo-src-tabs';
    bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;padding:8px 14px;border-bottom:1px solid var(--border,rgba(255,255,255,0.08));';
    const tabs = [
      { id: 'all', label: 'All' },
      { id: 'moomoo', label: 'Moomoo', dot: '#ff6a00' },
      { id: 'yahoo', label: 'Yahoo', dot: '#8b5cf6' },
      { id: 'binance', label: 'Binance', dot: '#f0b90b' },
      { id: 'coinbase', label: 'Coinbase', dot: '#3b82f6' },
      { id: 'bybit', label: 'Bybit', dot: '#f59e0b' },
      { id: 'okx', label: 'OKX', dot: '#94a3b8' },
    ];
    const renderTabs = () => {
      bar.innerHTML = '';
      for (const t of tabs) {
        const b = document.createElement('button');
        b.type = 'button';
        const on = activeFilter === t.id;
        b.style.cssText = `display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:999px;font-size:12px;cursor:pointer;border:1px solid ${on ? 'var(--accent,#4fa3f7)' : 'var(--border,rgba(255,255,255,0.12))'};background:${on ? 'rgba(79,163,247,0.16)' : 'rgba(255,255,255,0.04)'};color:var(--text,#e6edf3);`;
        b.innerHTML = (t.dot ? `<i style="width:6px;height:6px;border-radius:50%;background:${t.dot};display:inline-block;"></i>` : '') + t.label;
        b.addEventListener('click', () => { activeFilter = t.id; renderTabs(); applyExchangeFilter(); });
        bar.appendChild(b);
      }
    };
    renderTabs();
    box.insertAdjacentElement('afterend', bar);
  }

  let watchlistDirty = false;

  function getWatchlistInfo() {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.toLowerCase().includes('watchlist') || k.toLowerCase().includes('collapsed')) continue;
      try {
        const arr = JSON.parse(localStorage.getItem(k));
        if (Array.isArray(arr)) return { key: k, list: arr };
      } catch {}
    }
    return { key: 'wickline:watchlist', list: [] };
  }

  function addToWatchlistOnly(sym) {
    if (typeof window.__wicklineAddWatchlist === 'function') {
      window.__wicklineAddWatchlist(sym);
      return;
    }
    const { key, list } = getWatchlistInfo();
    if (!list.includes(sym)) { list.push(sym); localStorage.setItem(key, JSON.stringify(list)); }
  }

  function isWatchlistMode() {
    const title = (document.querySelector('#search-modal .search-title')?.textContent || '').toLowerCase();
    return title.includes('watchlist') || title.includes('add');
  }

  function makeMoomooRow(item) {
    const row = document.createElement('div');
    row.className = 'sr-row moomoo-sr-row';
    row.setAttribute('role', 'option');
    row.dataset.symbol = 'MOOMOO:' + item.symbol;
    const wlMode = isWatchlistMode();
    const fullSym = 'MOOMOO:' + item.symbol;
    const alreadyAdded = wlMode && ((window.__wicklineWatchlist?.() || getWatchlistInfo().list).includes(fullSym));
    row.style.cssText = wlMode
      ? 'display:grid;grid-template-columns:120px 1fr 70px 60px 92px 34px;align-items:center;gap:8px;padding:8px 14px;cursor:pointer;'
      : 'display:grid;grid-template-columns:120px 1fr 70px 70px 96px;align-items:center;gap:8px;padding:8px 14px;cursor:pointer;';
    const displayTicker = item.symbol.replace(/^US\./, '');
    row.innerHTML = `
      <span style="font-weight:700;color:var(--text,#e6edf3);">${displayTicker}</span>
      <span style="color:var(--muted,#9aa4b2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${item.name || displayTicker}</span>
      <span style="color:var(--muted,#9aa4b2);font-size:12px;text-align:right;">${item.type || 'Stock'}</span>
      <span style="color:var(--muted,#9aa4b2);font-size:12px;text-align:right;">${item.exchange || 'US'}</span>
      <span style="justify-self:end;display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,0.07);color:var(--text,#e6edf3);font-size:11px;font-weight:600;">
        <i style="width:6px;height:6px;border-radius:50%;background:#ff6a00;display:inline-block;"></i>Moomoo
      </span>
      ${wlMode ? `<button type="button" class="moomoo-wl-add-btn" title="Add to watchlist" style="justify-self:end;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;border:1px solid ${alreadyAdded ? '#22c55e' : 'rgba(255,255,255,0.18)'};background:${alreadyAdded ? 'rgba(34,197,94,0.18)' : 'rgba(255,255,255,0.06)'};color:${alreadyAdded ? '#4ade80' : '#e6edf3'};font-size:14px;line-height:1;cursor:pointer;">${alreadyAdded ? '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.5l2.5 2.5L10 3"/></svg>' : '+'}</button>` : ''}
    `;
    row.addEventListener('mouseenter', () => { row.style.background = 'rgba(255,255,255,0.05)'; });
    row.addEventListener('mouseleave', () => { row.style.background = ''; });
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      const sym = 'MOOMOO:' + item.symbol;
      if (isWatchlistMode()) {
        const added = typeof window.__wicklineToggleWatchlist === 'function'
          ? window.__wicklineToggleWatchlist(sym)
          : (addToWatchlistOnly(sym), true);
        const addBtn = row.querySelector('.moomoo-wl-add-btn');
        if (addBtn) {
          addBtn.innerHTML = added ? '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.5l2.5 2.5L10 3"/></svg>' : '+';
          addBtn.style.borderColor = added ? '#22c55e' : 'rgba(255,255,255,0.18)';
          addBtn.style.background = added ? 'rgba(34,197,94,0.18)' : 'rgba(255,255,255,0.06)';
          addBtn.style.color = added ? '#4ade80' : '#e6edf3';
        }
        return;
      }
      const modal = document.getElementById('search-modal');
      if (modal) modal.hidden = true;
      const hp = new URLSearchParams(location.hash.replace(/^#/, ''));
      hp.set('s', sym);
      location.href = location.origin + location.pathname + '#' + hp.toString();
      location.reload();
    });
    return row;
  }

  let debounceTimer = null;

  async function renderMoomooRows(query) {
    ensureFilterTabs();
    const container = document.getElementById('search-results');
    if (!container) return;
    if (!moomooConnected) await checkMoomooStatus();
    if (!moomooConnected) { applyExchangeFilter(); return; }

    container.querySelectorAll('.moomoo-sr-section, .moomoo-sr-row').forEach(el => el.remove());

    const q = (query || '').trim();
    let items = [];
    if (!q) {
      items = [
        { symbol: 'US.AAPL', name: 'Apple Inc.', type: 'Stock', exchange: 'US' },
        { symbol: 'US.NVDA', name: 'NVIDIA Corporation', type: 'Stock', exchange: 'US' },
        { symbol: 'US.TSLA', name: 'Tesla, Inc.', type: 'Stock', exchange: 'US' },
        { symbol: 'US.SPY', name: 'SPDR S&P 500 ETF', type: 'ETF', exchange: 'US' },
        { symbol: 'US.QQQ', name: 'Invesco QQQ', type: 'ETF', exchange: 'US' },
      ];
    } else {
      try {
        const r = await origFetch('/api/moomoo-oauth/search?q=' + encodeURIComponent(q));
        if (r.ok) items = await r.json();
      } catch {}
    }

    if (items.length) {
      const frag = document.createDocumentFragment();
      for (const item of items.slice(0, 8)) frag.appendChild(makeMoomooRow(item));
      container.prepend(frag);
    }
    applyExchangeFilter();
  }

  function wireSearchModal() {
    const input = document.getElementById('search-input');
    const btn = document.getElementById('symbol-btn');
    const results = document.getElementById('search-results');
    if (!input) return;

    ensureFilterTabs();
    const schedule = () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => renderMoomooRows(input.value), 260);
    };
    input.addEventListener('input', schedule);
    btn?.addEventListener('click', () => setTimeout(() => renderMoomooRows(input.value), 120));
    const searchModalEl = document.getElementById('search-modal');
    if (searchModalEl) {
      new MutationObserver(() => {
        if (!searchModalEl.hidden) { setTimeout(() => renderMoomooRows(input.value), 120); }
      }).observe(searchModalEl, { attributes: true, attributeFilter: ['hidden'] });
    }
    const modal = document.getElementById('search-modal');
    if (modal) {
      new MutationObserver(() => {
        if (!modal.hidden) setTimeout(() => renderMoomooRows(input.value), 120);
      }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
    }
    if (results) {
      new MutationObserver(() => applyExchangeFilter()).observe(results, { childList: true });
    }
    new MutationObserver(cleanDisplayText).observe(document.body, { childList: true, subtree: true, characterData: true });
    cleanDisplayText();
    window.addEventListener('message', (ev) => {
      if (ev.data?.type === 'moomoo-oauth-done') checkMoomooStatus();
    });
    checkMoomooStatus();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireSearchModal);
  else wireSearchModal();
})();
