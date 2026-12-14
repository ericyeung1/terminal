import { YAHOO_STREAM_URL, decodePricing } from '../streaming/yahoo-stream.mjs';

export function createYahooStream({ onServerProxyChange, CORS, moomooOAuthStreamer }) {
  class YahooStreamer {
    constructor() {
      this.ws = null;
      this.refs = new Map();   // symbol -> number of subscribed browsers
      this.clients = new Set();
      this.symbolClients = new Map();
      this.retry = 0;
      this.idleTimer = null;
    }

    attach(client) {
      this.clients.add(client);
      const fresh = [];
      for (const s of client.symbols) {
        const n = this.refs.get(s) || 0;
        this.refs.set(s, n + 1);
        if (!n) fresh.push(s);
        let set = this.symbolClients.get(s);
        if (!set) { set = new Set(); this.symbolClients.set(s, set); }
        set.add(client);
      }
      clearTimeout(this.idleTimer);
      if (!this.ws) this.connect();
      else if (fresh.length && this.ws.readyState === 1) this.ws.send(JSON.stringify({ subscribe: fresh }));
    }

    detach(client) {
      if (!this.clients.delete(client)) return;
      const gone = [];
      for (const s of client.symbols) {
        const n = (this.refs.get(s) || 1) - 1;
        if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
        const set = this.symbolClients.get(s);
        if (set) {
          set.delete(client);
          if (!set.size) this.symbolClients.delete(s);
        }
      }
      if (gone.length && this.ws?.readyState === 1) this.ws.send(JSON.stringify({ unsubscribe: gone }));
      if (!this.refs.size) {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
          if (this.refs.size) return;
          const ws = this.ws;
          this.ws = null;
          ws?.close();
        }, 30000);
      }
    }

    /** Opens the stream again (through a newly set proxy); nothing to do if it isn't open. */
    restart() {
      if (!this.ws) return;
      this.retry = 0;
      this.ws.close(); // onclose reconnects while anyone is watching
    }

    connect() {
      if (typeof WebSocket === 'undefined') return; // Node < 22: fall back to polling only
      const ws = new WebSocket(YAHOO_STREAM_URL);
      this.ws = ws;
      ws.onopen = () => {
        this.retry = 0;
        if (this.refs.size) ws.send(JSON.stringify({ subscribe: [...this.refs.keys()] }));
      };
      ws.onmessage = (ev) => {
        let tick;
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
          if (!msg.message) return;
          tick = decodePricing(Buffer.from(msg.message, 'base64'));
        } catch {
          return;
        }
        if (!tick.s || !Number.isFinite(tick.p)) return;
        const targets = this.symbolClients.get(tick.s);
        if (targets) for (const c of targets) c.send(tick);
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (!this.refs.size) return;
        setTimeout(() => { if (!this.ws && this.refs.size) this.connect(); }, Math.min(1000 * 2 ** this.retry++, 30000));
      };
      ws.onerror = (err) => { this.lastError = err?.message || "WebSocket error"; }; // a close event follows
    }
  }

  const streamer = new YahooStreamer();

  onServerProxyChange(() => streamer.restart());

  function handleStream(url, req, res) {
    const symbols = new Set((url.searchParams.get('symbols') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      ...CORS,
    });
    res.write('retry: 3000\n\n');
    let closed = false;
    const client = { symbols, send: (tick) => res.write(`data: ${JSON.stringify(tick)}\n\n`) };
    moomooOAuthStreamer.isConfigured().then(ok => { if (ok && !closed) moomooOAuthStreamer.attach(client); });
    streamer.attach(client);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      closed = true;
      clearInterval(ping);
      moomooOAuthStreamer.detach(client);
      streamer.detach(client);
    });
  }

  return { streamer, handleStream };
}
