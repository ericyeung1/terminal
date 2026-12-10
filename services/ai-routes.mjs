// Ask AI routes: provider list, chat proxy, and saving the OmniRoute key server-side.
// API keys stay on the server; responses never contain key material and carry no CORS header.
import { getAvailableProviders, chatWithProvider } from '../lib/ai-assistant.mjs';
import { createAiKeyStore, KEY_ENV_VARS } from './ai-key-store.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const KEY_WRITES_PER_MIN = 5;

function send(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body ?? {}));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Request body too large.');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        const err = new Error('Request body must be valid JSON.');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// Only accept the app's own origin; strict mode also rejects requests with no Origin header.
function sameOrigin(req, strict = false) {
  const origin = req.headers.origin;
  if (!origin) return !strict;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function createAiRoutes({ env = process.env, chat = chatWithProvider, store = createAiKeyStore() } = {}) {
  const writes = [];
  function rateLimited() {
    const now = Date.now();
    while (writes.length && now - writes[0] > 60000) writes.shift();
    if (writes.length >= KEY_WRITES_PER_MIN) return true;
    writes.push(now);
    return false;
  }

  async function handleKey(url, req, res) {
    if (!sameOrigin(req, true)) return send(res, 403, { error: 'Cross-origin requests are not allowed.' });
    if (rateLimited()) return send(res, 429, { error: 'Too many key changes. Wait a minute and try again.' });
    try {
      if (req.method === 'PUT') {
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          return send(res, 415, { error: 'Content-Type must be application/json.' });
        }
        const body = await readJsonBody(req);
        await store.set(String(body?.provider || ''), body?.key);
        return send(res, 200, { ok: true, hasKey: true });
      }
      if (req.method === 'DELETE') {
        await store.remove(url.searchParams.get('provider') || 'omniroute');
        return send(res, 200, { ok: true, hasKey: false });
      }
      return send(res, 405, { error: 'Use PUT or DELETE.' });
    } catch (e) {
      return send(res, e.status || 500, { error: e.message || 'Could not save the key.' });
    }
  }

  return async function handleAi(url, req, res) {
    if (url.pathname === '/api/ai/key') {
      await handleKey(url, req, res);
      return true;
    }
    if (url.pathname === '/api/ai/providers' && req.method === 'GET') {
      const live = await store.envWithSavedKeys(env);
      const keys = {};
      for (const id of Object.keys(KEY_ENV_VARS)) keys[id] = Boolean(String(live[KEY_ENV_VARS[id]] || '').trim());
      send(res, 200, { ...getAvailableProviders(live), keys });
      return true;
    }
    if (url.pathname === '/api/ai/chat') {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'Use POST.' });
        return true;
      }
      if (!sameOrigin(req)) {
        send(res, 403, { error: 'Cross-origin requests are not allowed.' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        send(res, 200, await chat(body, { env: await store.envWithSavedKeys(env) }));
      } catch (e) {
        send(res, e.status || 502, { error: e.message || 'AI request failed.' });
      }
      return true;
    }
    return false;
  };
}
