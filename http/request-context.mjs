import { MIME } from '../config/constants.mjs';

function configuredAllowedOrigins() {
  const raw = [
    process.env.ALLOWED_ORIGINS,
    process.env.PUBLIC_ORIGIN,
    process.env.APP_URL,
    process.env.SHARED_APP_URL,
  ].filter(Boolean).join(',');
  const out = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.push({ origin: parsed.origin.toLowerCase(), host: parsed.host.toLowerCase() });
      }
    } catch { /* ignore invalid entries */ }
  }
  return out;
}

/**
 * History requests come only from Wickline's own page: they carry X-Wickline (which a page on another
 * site can't send without a preflight this server refuses), the Host is localhost, an IP address, or
 * a configured app origin host (blocking DNS rebinding), and any Origin matches Host or an allowlisted
 * app origin.
 */
export function trustedRequest(req) {
  if (req.headers['x-wickline'] !== '1') return false;
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  const allowed = configuredAllowedOrigins();
  const isLocalHost =
    hostname === 'localhost' ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
    /^\[[0-9a-f:.]+\]$/.test(hostname);
  const isAllowedHost = allowed.some((a) => a.host === host);
  if (!isLocalHost && !isAllowedHost) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.host.toLowerCase() === host) return true;
    return allowed.some((a) => a.origin === parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

export function readJson(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

/** Like sendJson, without the open CORS header: only Wickline's own page reads these. */
export function sendPrivate(res, status, body) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
