export class MoomooOAuthStreamer {
  constructor(oauth) {
    this.oauth = oauth;
    this.ws = null;
    this.refs = new Map();
    this.clients = new Set();
    this.symbolClients = new Map();
    this.authenticated = false;
    this.retry = 0;
    this.idleTimer = null;
    this.refreshTimer = null;
    this.lastError = null;
    this.wsUrl = process.env.MOOMOO_WS_URL || 'wss://webapi-quote.moomoo.com/ws';
  }

  async isConfigured() { return this.oauth.isConfigured(); }

  formatSymbol(symbol) {
    const s = symbol.trim().replace(/^MOOMOO:/i, '').toUpperCase();
    return s.includes('.') ? s : `US.${s}`;
  }

  subscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: `sub-${Date.now()}`, action: 'subscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  unsubscribeSymbols(symbols) {
    if (!this.ws || this.ws.readyState !== 1 || !this.authenticated) return;
    this.ws.send(JSON.stringify({ id: `unsub-${Date.now()}`, action: 'unsubscribe', quote: symbols.map(s => this.formatSymbol(s)) }));
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
      const norm = s.replace(/^MOOMOO:/i, '').replace(/^US\./i, '').toUpperCase();
      for (const key of new Set([norm, s.toUpperCase()])) {
        let set = this.symbolClients.get(key);
        if (!set) { set = new Set(); this.symbolClients.set(key, set); }
        set.add({ client, sub: s });
      }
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
      const norm = s.replace(/^MOOMOO:/i, '').replace(/^US\./i, '').toUpperCase();
      for (const key of new Set([norm, s.toUpperCase()])) {
        const set = this.symbolClients.get(key);
        if (set) {
          for (const entry of set) if (entry.client === client) set.delete(entry);
          if (!set.size) this.symbolClients.delete(key);
        }
      }
    }
    if (gone.length && this.ws?.readyState === 1 && this.authenticated) this.unsubscribeSymbols(gone);
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => { if (!this.refs.size) this.disconnect(); }, 30000);
    }
  }

  async connect() {
    if (typeof WebSocket === 'undefined') return;
    if (this._connecting || (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1))) return;
    this._connecting = true;
    try {
      const token = await this.oauth.getValidAccessToken().catch((e) => { this.lastError = e.message; return null; });
      if (!token) return;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.onopen = () => {
        this.retry = 0;
        ws.send(JSON.stringify({ action: 'auth', data: { auth_type: 'oauth2', authorization: `Bearer ${token}` } }));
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
                if (t) this.ws.send(JSON.stringify({ action: 'refresh', data: { auth_type: 'oauth2', authorization: `Bearer ${t}` } }));
              } catch (e) { this.lastError = e.message; }
            }, 5 * 60 * 1000);
            if (this.refs.size) this.subscribeSymbols([...this.refs.keys()]);
            return;
          }
          if (msg.code !== undefined && msg.code !== 0) {
            this.lastError = msg.message || `Moomoo OAuth error ${msg.code}`;
            return;
          }
          const d = msg.data || msg;
          const rawSymbol = msg.symbol || d.symbol || d.code || '';
          if (rawSymbol) {
            const symbol = rawSymbol.replace(/^US\./, '').toUpperCase();
            const fullCode = rawSymbol.toUpperCase();
            const emitTick = (baseTick) => {
              const targets = this.symbolClients.get(symbol) || this.symbolClients.get(fullCode);
              if (!targets) return;
              for (const { client, sub } of targets) {
                client.send({ ...baseTick, s: sub });
              }
            };
            const price = Number(d.last_price || d.price || d.cur_price || 0);
            if (price) {
              emitTick({ p: price, t: Number(d.data_time_ms || msg.timestamp || d.timestamp || Date.now()), m: 1, v: Number(d.volume || 0) });
            }
            const now = Date.now();
            for (const [obj, m] of [[d.pre_market, 0], [d.after_market, 2], [d.overnight, 3]]) {
              if (!obj || typeof obj !== 'object') continue;
              const ep = Number(obj.price || obj.last_price || 0);
              const et = Number(obj.data_time_ms || obj.timestamp || 0);
              if (!ep || (et && now - et > 15 * 60 * 1000)) continue;
              emitTick({ p: ep, t: et || now, m, v: Number(obj.volume || 0) });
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
    } finally {
      this._connecting = false;
    }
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

export function createMoomooStream({ MoomooOAuthStreamer, moomooOAuth, CORS }) {
  const moomooOAuthStreamer = new MoomooOAuthStreamer(moomooOAuth);

  function handleMoomooStream(url, req, res) {
    const symbols = new Set((url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().replace(/^US\./i, '').toUpperCase()).filter(Boolean).slice(0, 100));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const client = { symbols, send: (tick) => res.write(`data: ${JSON.stringify(tick)}\n\n`) };
    moomooOAuthStreamer.attach(client);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); moomooOAuthStreamer.detach(client); });
  }

  return { moomooOAuthStreamer, handleMoomooStream };
}
