import { MIME } from '../config/constants.mjs';

/**
 * History requests come only from Wickline's own page: they carry X-Wickline (which a page on another
 * site can't send without a preflight this server refuses), any Origin is this server's, and the Host
 * is an address or localhost, never a name (a DNS-rebinding page can't pretend to be this server).
 */
export function trustedRequest(req) {
  if (req.headers['x-wickline'] !== '1') return false;
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  if (!(hostname === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || /^\[[0-9a-f:.]+\]$/.test(hostname))) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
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
