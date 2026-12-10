// GET /api/logo/:SYMBOL -> a PNG logo for a listed ticker, fetched once from logoapi.sh and cached on disk.
// The browser only ever talks to this server, so the page's img-src stays 'self'.
// Only one fixed host is contacted and the symbol is validated, so no user input chooses the URL.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const MAX_BYTES = 200 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const MISS_TTL_MS = 60 * 60 * 1000;
const MAX_MISSES = 2000;
const CACHE_HEADERS = {
  'Content-Type': 'image/png',
  'Cache-Control': 'public, max-age=86400',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

export function createLogoRoutes({ sendJson, cacheDir = process.env.LOGO_CACHE_DIR || '/data/logos', fetchImpl = fetch } = {}) {
  const memCache = new Map();
  const MAX_MEM_LOGOS = 400;
  const misses = new Map();
  const inflight = new Map();
  let dirReady = null;

  const remember = (sym, buf) => {
    if (memCache.size >= MAX_MEM_LOGOS) {
      const oldest = memCache.keys().next().value;
      if (oldest) memCache.delete(oldest);
    }
    memCache.set(sym, buf);
  };

  const ensureDir = () => (dirReady ||= mkdir(cacheDir, { recursive: true }).catch(() => false));

  async function readCached(sym) {
    if (memCache.has(sym)) return memCache.get(sym);
    try {
      const buf = await readFile(path.join(cacheDir, `${sym}.png`));
      remember(sym, buf);
      return buf;
    } catch { return null; }
  }

  async function download(sym) {
    const r = await fetchImpl(`https://logoapi.sh/ticker/${encodeURIComponent(sym)}.png`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'error',
      headers: { Accept: 'image/png' },
    });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 8 || buf.length > MAX_BYTES || !buf.subarray(0, 4).equals(PNG_MAGIC)) return null;
    return buf;
  }

  async function getLogo(sym) {
    const cached = await readCached(sym);
    if (cached) return cached;
    const missAt = misses.get(sym);
    if (missAt && Date.now() - missAt < MISS_TTL_MS) return null;
    if (inflight.has(sym)) return inflight.get(sym);
    const job = (async () => {
      try {
        const buf = await download(sym);
        if (!buf) throw new Error('no logo');
        remember(sym, buf);
        if (await ensureDir()) await writeFile(path.join(cacheDir, `${sym}.png`), buf).catch(() => {});
        return buf;
      } catch {
        if (misses.size >= MAX_MISSES) misses.clear();
        misses.set(sym, Date.now());
        return null;
      } finally {
        inflight.delete(sym);
      }
    })();
    inflight.set(sym, job);
    return job;
  }

  return async function handleLogo(url, res) {
    const raw = decodeURIComponent(url.pathname.slice('/api/logo/'.length)).toUpperCase();
    if (!SYMBOL_RE.test(raw)) return sendJson(res, 400, { error: 'Bad symbol' });
    const buf = await getLogo(raw);
    if (!buf) return sendJson(res, 404, { error: 'No logo' });
    res.writeHead(200, { ...CACHE_HEADERS, 'Content-Length': buf.length });
    return res.end(buf);
  };
}
