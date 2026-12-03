import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const serverPath = path.join(ROOT, 'server.mjs');
const cssPath = path.join(ROOT, 'public', 'css', 'style.css');

function backup(file) {
  const bak = `${file}.pre-moomoo-src.bak`;
  if (fs.existsSync(file) && !fs.existsSync(bak)) fs.copyFileSync(file, bak);
}

backup(serverPath);
let srv = fs.readFileSync(serverPath, 'utf8');

if (!srv.includes('async function moomooRestGet')) {
  const helperCode = `
const MOOMOO_KTYPE = {
  '1m': 1, '3m': 10, '5m': 6, '10m': 26, '15m': 7, '30m': 8,
  '1h': 9, '2h': 14, '3h': 29, '4h': 15, '1D': 2, '1W': 3, '1M': 4,
};

async function moomooRestGet(pathAndQuery) {
  const token = await moomooOAuth.getValidAccessToken();
  if (!token) throw Object.assign(new Error('Moomoo OAuth not connected'), { status: 401 });
  const r = await fetch(\`https://webapi.moomoo.com\${pathAndQuery}\`, {
    headers: { Authorization: \`Bearer \${token}\`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  const json = await r.json().catch(() => null);
  if (!r.ok || !json || (json.ret_code !== undefined && json.ret_code !== 0)) {
    throw Object.assign(new Error(json?.ret_msg || json?.message || \`Moomoo HTTP \${r.status}\`), { status: r.status === 401 ? 401 : 502 });
  }
  return json.data || json;
}

async function moomooSearch(q) {
  const data = await moomooRestGet(\`/api/v1.0/quote/search-quote?keyword=\${encodeURIComponent(q)}&page_size=15\`);
  return (data.items || []).map((x) => ({
    symbol: x.code,
    name: x.name || x.code,
    exchange: x.market || 'US',
    type: x.sec_type || 'Stock',
  }));
}

async function moomooChart(symbol, tf = '1D', prepost = false) {
  const code = symbol.includes('.') ? symbol.toUpperCase() : \`US.\${symbol.toUpperCase()}\`;
  const ktype = MOOMOO_KTYPE[tf] || 2;
  const ext = prepost && ktype !== 2 && ktype !== 3 && ktype !== 4 ? 1 : 0;
  const data = await moomooRestGet(\`/api/v1.0/quote/\${encodeURIComponent(code)}/cur-kline?num=370&ktype=\${ktype}&autype=1&extended_time=\${ext}\`);
  const list = data.kline_list || [];
  const bars = list.map((k) => {
    const t = Math.floor(Number(k.time_key) / 1000);
    return {
      time: t,
      utcTime: t,
      open: Number(k.open_price),
      high: Number(k.high_price),
      low: Number(k.low_price),
      close: Number(k.close_price),
      volume: Number(k.volume || 0),
    };
  }).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close));
  const last = bars[bars.length - 1];
  const first = list[0] || {};
  return {
    meta: {
      symbol: code,
      name: first.name || code,
      currency: code.startsWith('HK.') ? 'HKD' : 'USD',
      exchange: code.split('.')[0] || 'US',
      type: 'EQUITY',
      precision: 2,
      price: last?.close ?? null,
      tzOffset: 0,
      sessionOpen: null,
    },
    bars,
  };
}

function handleMoomooStream(url, req, res) {
  const symbols = new Set((url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().replace(/^US\\./i, '').toUpperCase()).filter(Boolean).slice(0, 100));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...CORS });
  res.write('retry: 3000\\n\\n');
  const client = { symbols, send: (tick) => res.write(\`data: \${JSON.stringify(tick)}\\n\\n\`) };
  moomooOAuthStreamer.attach(client);
  const ping = setInterval(() => res.write(': ping\\n\\n'), 20000);
  req.on('close', () => { clearInterval(ping); moomooOAuthStreamer.detach(client); });
}
`;
  srv = srv.replace(
    'const moomooOAuthStreamer = new MoomooOAuthStreamer(moomooOAuth);',
    'const moomooOAuthStreamer = new MoomooOAuthStreamer(moomooOAuth);\n' + helperCode
  );
}

if (!srv.includes('/api/moomoo-oauth/search')) {
  const extraRoutes = `
  if (url.pathname === '/api/moomoo-oauth/search') {
    const q = (p.get('q') || '').trim();
    return sendJson(res, 200, q ? await moomooSearch(q) : []);
  }
  if (url.pathname === '/api/moomoo-oauth/chart') {
    const symbol = p.get('symbol');
    if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
    return sendJson(res, 200, await moomooChart(symbol, p.get('tf') || '1D', p.get('prepost') === '1'));
  }
  if (url.pathname === '/api/moomoo-oauth/stream') {
    return handleMoomooStream(url, req, res);
  }
`;
  srv = srv.replace(
    "if (url.pathname === '/api/moomoo-oauth/status')",
    extraRoutes + "\n  if (url.pathname === '/api/moomoo-oauth/status')"
  );
}

fs.writeFileSync(serverPath, srv, 'utf8');
execFileSync(process.execPath, ['--check', serverPath], { stdio: 'inherit' });
console.log('Patched server.mjs with Moomoo OAuth search, chart, and WebSocket stream endpoints.');

if (fs.existsSync(cssPath)) {
  backup(cssPath);
  let css = fs.readFileSync(cssPath, 'utf8');
  if (!css.includes('.src-moomoo')) {
    css += `\n.src-moomoo, [data-source="MOOMOO"] .src-dot { color: #ff6a00; }\n`;
    fs.writeFileSync(cssPath, css, 'utf8');
  }
}
