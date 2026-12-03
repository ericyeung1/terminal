import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const serverPath = path.join(ROOT, 'server.mjs');
const htmlPath = path.join(ROOT, 'public', 'index.html');
const uiJsPath = path.join(ROOT, 'public', 'js', 'moomoo-oauth-ui.js');

function backup(file) {
  const bak = `${file}.pre-oauth.bak`;
  if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
}

// 1. Write standalone frontend module public/js/moomoo-oauth-ui.js
const uiJs = `async function refreshMoomooOAuthUi() {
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
        ? \`Connected via OAuth (\${st.scope || 'quote:read'}).\`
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
      if (resEl) resEl.textContent = d.ok ? 'Connected and authenticated via Moomoo OAuth.' : \`Error: \${d.error || 'Failed'}\`;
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
`;
fs.writeFileSync(uiJsPath, uiJs, 'utf8');
console.log('Wrote public/js/moomoo-oauth-ui.js');

// 2. Patch public/index.html
backup(htmlPath);
let html = fs.readFileSync(htmlPath, 'utf8');
if (!html.includes('id="set-moomoo-oauth-box"')) {
  const boxHtml = `
        <!-- Moomoo OAuth 2.1 Data Source -->
        <div id="set-moomoo-oauth-box" class="set-conn-box" style="margin: 12px 0; padding: 10px; background: var(--panel-2); border-radius: var(--radius); border: 1px solid var(--border);">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px;">
            <span style="font-weight: 600;">Moomoo (OAuth 2.1)</span>
            <div style="display: flex; gap: 6px;">
              <button type="button" id="set-moomoo-oauth-connect" class="btn-primary" style="padding: 4px 10px; font-size: 12px;">Connect Moomoo</button>
              <button type="button" id="set-moomoo-oauth-test" class="btn-ghost" style="padding: 4px 10px; font-size: 12px; border: 1px solid var(--border); border-radius: var(--radius);" hidden>Test OAuth</button>
              <button type="button" id="set-moomoo-oauth-disconnect" class="btn-ghost" style="padding: 4px 10px; font-size: 12px;" hidden>Disconnect</button>
            </div>
          </div>
          <div id="set-moomoo-oauth-result" style="font-size: 12px; color: var(--muted); line-height: 1.4;">Not connected. Click "Connect Moomoo" to sign in via OAuth 2.1.</div>
        </div>
`;
  html = html.replace('<!-- Data Sources Server & Moomoo Connection Test -->', boxHtml + '\n        <!-- Data Sources Server & Moomoo Connection Test -->');
}
if (!html.includes('js/moomoo-oauth-ui.js')) {
  html = html.replace('<script type="module" src="js/app.js"></script>', '<script type="module" src="js/app.js"></script>\n  <script type="module" src="js/moomoo-oauth-ui.js"></script>');
}
fs.writeFileSync(htmlPath, html, 'utf8');
console.log('Patched public/index.html');

// 3. Patch server.mjs (adds MoomooOAuthStreamer alongside existing MoomooStreamer)
backup(serverPath);
let srv = fs.readFileSync(serverPath, 'utf8');
if (!srv.includes("from './moomoo-oauth.mjs'")) {
  srv = srv.replace(
    "import crypto from 'node:crypto';",
    "import crypto from 'node:crypto';\nimport { MoomooOAuth } from './moomoo-oauth.mjs';"
  );
}
if (!srv.includes('class MoomooOAuthStreamer')) {
  const oauthStreamerCode = `
class MoomooOAuthStreamer {
  constructor(oauth) {
    this.oauth = oauth;
    this.ws = null;
    this.refs = new Map();
    this.clients = new Set();
    this.authenticated = false;
    this.retry = 0;
    this.idleTimer = null;
    this.refreshTimer = null;
    this.lastError = null;
    this.wsUrl = process.env.MOOMOO_WS_URL || 'wss://webapi-quote.moomoo.com/ws';
  }

  async isConfigured() { return this.oauth.isConfigured(); }

  formatSymbol(symbol) {
    const s = symbol.trim().toUpperCase();
    return s.includes('.') ? s : \`US.\${s}\`;
  }

  subscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: \`sub-\${Date.now()}\`, action: 'subscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  unsubscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: \`unsub-\${Date.now()}\`, action: 'unsubscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
    }
    clearTimeout(this.idleTimer);
    if (!this.ws || this.ws.readyState > 1) this.connect();
    else if (fresh.length && this.ws.readyState === 1 && this.authenticated) this.subscribeSymbols(fresh);
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    const gone = [];
    for (const s of client.symbols) {
      const n = (this.refs.get(s) || 1) - 1;
      if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
    }
    if (gone.length && this.ws?.readyState === 1 && this.authenticated) this.unsubscribeSymbols(gone);
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => { if (!this.refs.size) this.disconnect(); }, 30000);
    }
  }

  async connect() {
    if (typeof WebSocket === 'undefined') return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    const token = await this.oauth.getValidAccessToken().catch((e) => { this.lastError = e.message; return null; });
    if (!token) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ action: 'auth', data: { auth_type: 'oauth2', authorization: \`Bearer \${token}\` } }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
        if (msg.session_id) {
          this.authenticated = true;
          this.lastError = null;
          clearInterval(this.refreshTimer);
          this.refreshTimer = setInterval(async () => {
            if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
            try {
              const t = await this.oauth.getValidAccessToken();
              if (t) this.ws.send(JSON.stringify({ action: 'refresh', data: { auth_type: 'oauth2', authorization: \`Bearer \${t}\` } }));
            } catch (e) { this.lastError = e.message; }
          }, 5 * 60 * 1000);
          if (this.refs.size) this.subscribeSymbols([...this.refs.keys()]);
          return;
        }
        if (msg.code !== undefined && msg.code !== 0) {
          this.lastError = msg.message || \`Moomoo OAuth error \${msg.code}\`;
          return;
        }
        const d = msg.data || msg;
        const rawSymbol = d.symbol || d.code || '';
        if (rawSymbol) {
          const symbol = rawSymbol.replace(/^US\\./, '').toUpperCase();
          const price = Number(d.last_price || d.price || d.cur_price || 0);
          if (price) {
            const tick = { s: symbol, p: price, t: Number(d.timestamp || Date.now()), m: 1, v: Number(d.volume || 0) };
            for (const c of this.clients) if (c.symbols.has(symbol)) c.send(tick);
          }
        }
      } catch (err) { console.error('[Moomoo OAuth WS] parse error:', err.message); }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.refreshTimer);
      this.ws = null;
      this.authenticated = false;
      if (!this.refs.size) return;
      setTimeout(() => { if (!this.ws && this.refs.size) this.connect(); }, Math.min(1000 * 2 ** this.retry++, 30000));
    };
    ws.onerror = (err) => { this.lastError = err?.message || 'WebSocket connection error'; };
  }

  disconnect() {
    clearInterval(this.refreshTimer);
    clearTimeout(this.idleTimer);
    this.authenticated = false;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  async testConnection(timeoutMs = 5000) {
    if (!(await this.isConfigured())) return { ok: false, error: 'Moomoo OAuth not connected' };
    if (this.authenticated) return { ok: true, status: 'connected' };
    await this.connect();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.authenticated) return { ok: true, status: 'connected' };
      if (this.lastError) return { ok: false, error: this.lastError };
      await new Promise(r => setTimeout(r, 200));
    }
    return { ok: false, error: this.lastError || 'OAuth gateway connection timed out' };
  }
}

const moomooOAuth = new MoomooOAuth({ dataDir: process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline') });
const moomooOAuthStreamer = new MoomooOAuthStreamer(moomooOAuth);
`;
  srv = srv.replace(
    'const moomooStreamer = new MoomooStreamer();',
    'const moomooStreamer = new MoomooStreamer();\n' + oauthStreamerCode
  );
}

if (!srv.includes('moomooOAuthStreamer.attach')) {
  srv = srv.replace(
    'if (moomooStreamer.isConfigured()) moomooStreamer.attach(client);',
    'if (moomooStreamer.isConfigured()) moomooStreamer.attach(client);\n  moomooOAuthStreamer.isConfigured().then(ok => { if (ok) moomooOAuthStreamer.attach(client); });'
  );
  srv = srv.replace(
    'if (moomooStreamer.isConfigured()) moomooStreamer.detach(client);',
    'if (moomooStreamer.isConfigured()) moomooStreamer.detach(client);\n    moomooOAuthStreamer.detach(client);'
  );
}

if (!srv.includes('/api/moomoo-oauth/status')) {
  const oauthRoutes = `
  if (url.pathname === '/api/moomoo-oauth/status') {
    return sendJson(res, 200, await moomooOAuth.getStatus());
  }
  if (url.pathname === '/api/moomoo-oauth/login') {
    const authUrl = await moomooOAuth.createAuthorizeUrl();
    res.writeHead(302, { Location: authUrl });
    return res.end();
  }
  if (url.pathname === '/api/moomoo-oauth/callback') {
    await moomooOAuth.handleCallback(p.get('code'), p.get('state'));
    moomooOAuthStreamer.disconnect();
    moomooOAuthStreamer.connect();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<script>window.opener?.postMessage({type:"moomoo-oauth-done"},"*");window.close();</script><p>Moomoo OAuth connected. You can close this window.</p>');
  }
  if (url.pathname === '/api/moomoo-oauth/test') {
    return sendJson(res, 200, await moomooOAuthStreamer.testConnection());
  }
  if (url.pathname === '/api/moomoo-oauth/logout' && req.method === 'POST') {
    await moomooOAuth.logout();
    moomooOAuthStreamer.disconnect();
    return sendJson(res, 200, { ok: true });
  }
`;
  srv = srv.replace(
    "if (url.pathname === '/api/health')",
    oauthRoutes + "\n  if (url.pathname === '/api/health')"
  );
}

if (!srv.includes("url.pathname === '/api/moomoo-oauth/logout'")) {
  srv = srv.replace(
    "const historyPost = req.method === 'POST' && url.pathname.startsWith('/api/history/');",
    "const historyPost = req.method === 'POST' && (url.pathname.startsWith('/api/history/') || url.pathname === '/api/moomoo-oauth/logout');"
  );
}

fs.writeFileSync(serverPath, srv, 'utf8');
execFileSync(process.execPath, ['--check', serverPath], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', uiJsPath], { stdio: 'inherit' });
console.log('All syntax checks passed! Run: docker compose up -d --build');
