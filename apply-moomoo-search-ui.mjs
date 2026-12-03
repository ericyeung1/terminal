import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const uiJsPath = path.join(ROOT, 'public', 'js', 'moomoo-oauth-ui.js');
const cssPath = path.join(ROOT, 'public', 'css', 'style.css');

const searchAddon = `
// ---------------------------------------------------------------------------
// Moomoo OAuth Symbol Search rows + transparent chart/stream routing
// ---------------------------------------------------------------------------
(function installMoomooSearchAndRouting() {
  if (window.__moomooSearchInstalled) return;
  window.__moomooSearchInstalled = true;

  let moomooConnected = false;
  const origFetch = window.fetch.bind(window);
  const OrigEventSource = window.EventSource;

  // Route MOOMOO:* chart requests to /api/moomoo-oauth/chart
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

  // Route MOOMOO:* live SSE stream requests to /api/moomoo-oauth/stream
  if (typeof OrigEventSource === 'function') {
    window.EventSource = function (url, cfg) {
      try {
        const u = new URL(url, location.origin);
        if (u.pathname === '/api/yahoo/stream') {
          const syms = (u.searchParams.get('symbols') || '').split(',').map(s => s.trim()).filter(Boolean);
          const moomooSyms = syms.filter(s => s.startsWith('MOOMOO:')).map(s => s.slice('MOOMOO:'.length));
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

  async function checkMoomooStatus() {
    try {
      const r = await origFetch('/api/moomoo-oauth/status');
      const st = await r.json();
      moomooConnected = Boolean(st.connected);
    } catch {
      moomooConnected = false;
    }
    return moomooConnected;
  }

  function makeMoomooRow(item) {
    const row = document.createElement('div');
    row.className = 'sr-row moomoo-sr-row';
    row.setAttribute('role', 'option');
    row.dataset.symbol = 'YAHOO:MOOMOO:' + item.symbol;
    row.style.cssText = 'display:grid;grid-template-columns:120px 1fr 70px 70px 96px;align-items:center;gap:8px;padding:8px 14px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,0.04);';
    row.innerHTML = \`
      <span style="font-weight:700;color:var(--text,#e6edf3);">\${item.symbol.replace(/^US\\./, '')}</span>
      <span style="color:var(--muted,#9aa4b2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${item.name || item.symbol}</span>
      <span style="color:var(--muted,#9aa4b2);font-size:12px;text-align:right;">\${item.type || 'Stock'}</span>
      <span style="color:var(--muted,#9aa4b2);font-size:12px;text-align:right;">\${item.exchange || 'US'}</span>
      <span class="moomoo-pill" style="justify-self:end;display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:rgba(255,106,0,0.14);color:#ff8c3a;font-size:11px;font-weight:600;">
        <i style="width:6px;height:6px;border-radius:50%;background:#ff6a00;display:inline-block;"></i>Moomoo
      </span>
    \`;
    row.addEventListener('mouseenter', () => { row.style.background = 'rgba(255,255,255,0.05)'; });
    row.addEventListener('mouseleave', () => { row.style.background = ''; });
    row.addEventListener('click', () => {
      const sym = 'YAHOO:MOOMOO:' + item.symbol;
      const modal = document.getElementById('search-modal');
      if (modal) modal.hidden = true;
      const u = new URL(location.href);
      u.searchParams.set('symbol', sym);
      location.href = u.toString();
    });
    return row;
  }

  let debounceTimer = null;
  let lastQuery = null;

  async function renderMoomooRows(query) {
    const container = document.getElementById('search-results');
    if (!container) return;
    if (!moomooConnected) await checkMoomooStatus();
    if (!moomooConnected) return;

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

    if (!items.length) return;
    const header = document.createElement('div');
    header.className = 'moomoo-sr-section';
    header.textContent = 'MOOMOO (OAUTH)';
    header.style.cssText = 'padding:8px 14px 4px;font-size:11px;font-weight:700;letter-spacing:0.06em;color:#ff8c3a;opacity:0.9;';

    const frag = document.createDocumentFragment();
    frag.appendChild(header);
    for (const item of items.slice(0, 8)) frag.appendChild(makeMoomooRow(item));
    container.prepend(frag);
  }

  function wireSearchModal() {
    const input = document.getElementById('search-input');
    const btn = document.getElementById('symbol-btn');
    if (!input) return;

    const schedule = () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        lastQuery = input.value;
        renderMoomooRows(input.value);
      }, 280);
    };

    input.addEventListener('input', schedule);
    btn?.addEventListener('click', () => setTimeout(() => renderMoomooRows(input.value), 120));
    window.addEventListener('message', (ev) => {
      if (ev.data?.type === 'moomoo-oauth-done') checkMoomooStatus();
    });
    checkMoomooStatus();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireSearchModal);
  } else {
    wireSearchModal();
  }
})();
`;

let ui = fs.readFileSync(uiJsPath, 'utf8');
if (!ui.includes('installMoomooSearchAndRouting')) {
  ui += '\n' + searchAddon;
  fs.writeFileSync(uiJsPath, ui, 'utf8');
  console.log('Updated public/js/moomoo-oauth-ui.js with Symbol Search Moomoo rows + routing.');
} else {
  console.log('Moomoo Symbol Search already installed in public/js/moomoo-oauth-ui.js');
}

execFileSync(process.execPath, ['--check', uiJsPath], { stdio: 'inherit' });
console.log('Syntax check passed! Run: docker compose up -d --build');
