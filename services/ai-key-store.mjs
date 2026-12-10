// Server-side store for AI provider keys saved from the UI. Keys live in a file in the data volume
// (owner-only permissions); they are never returned to the browser, logged, or put in error text.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

const KEY_RE = /^[A-Za-z0-9._~+/=:-]{8,200}$/;
export const KEY_ENV_VARS = { omniroute: 'OMNIROUTE_API_KEY' };

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function createAiKeyStore({ dataDir = process.env.WICKLINE_DATA_DIR } = {}) {
  const file = dataDir ? path.join(dataDir, 'ai-keys.json') : null;
  let cache = null;

  async function load() {
    if (cache) return cache;
    cache = {};
    if (!file) return cache;
    try {
      const data = JSON.parse(await readFile(file, 'utf8'));
      for (const id of Object.keys(KEY_ENV_VARS)) {
        if (typeof data?.[id] === 'string' && KEY_RE.test(data[id])) cache[id] = data[id];
      }
    } catch {
      // missing or unreadable file: no saved keys
    }
    return cache;
  }

  async function persist() {
    if (!file) throw httpError(503, 'No data directory is configured. Put the key in .env instead.');
    await mkdir(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
    await rename(tmp, file);
  }

  function assertProvider(id) {
    if (!Object.hasOwn(KEY_ENV_VARS, id)) throw httpError(400, 'Keys can only be saved for omniroute.');
  }

  return {
    async has(id) {
      return Boolean((await load())[id]);
    },
    async set(id, key) {
      assertProvider(id);
      if (typeof key !== 'string' || !KEY_RE.test(key.trim())) {
        throw httpError(400, 'That does not look like a valid API key (8-200 letters, digits or . _ ~ + / = : -).');
      }
      await load();
      cache[id] = key.trim();
      await persist();
    },
    async remove(id) {
      assertProvider(id);
      await load();
      delete cache[id];
      await persist();
    },
    // env with saved keys filled in; a key already set in the environment (.env) wins.
    async envWithSavedKeys(env) {
      const saved = await load();
      const merged = { ...env };
      for (const [id, envVar] of Object.entries(KEY_ENV_VARS)) {
        if (!String(merged[envVar] || '').trim() && saved[id]) merged[envVar] = saved[id];
      }
      return merged;
    },
  };
}
