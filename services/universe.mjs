import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_UNIVERSE_IDS = new Set(['us-stocks', 'us-etfs']);

export function createUniverse({ fetchUsList, gzipSync, dataDir = null, logger = null }) {
  const UNIVERSE_TTL = 10 * 60 * 1000;
  const universeCache = new Map();

  async function readSnapshot(id) {
    if (!dataDir || !ALLOWED_UNIVERSE_IDS.has(id)) return null;
    try {
      const raw = await readFile(path.join(dataDir, `${id}.json`), 'utf8');
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || !rows.length) return null;
      return { t: Date.now(), rows, body: gzipSync(JSON.stringify(rows)), source: 'snapshot' };
    } catch {
      return null;
    }
  }

  async function loadUniverse(id) {
    const hit = universeCache.get(id);
    if (hit && Date.now() - hit.t < UNIVERSE_TTL) return hit;
    try {
      const rows = await fetchUsList(id);
      const entry = { t: Date.now(), rows, body: gzipSync(JSON.stringify(rows)), source: 'nasdaq' };
      universeCache.set(id, entry);
      return entry;
    } catch (e) {
      if (hit) {
        hit.t = Date.now();
        return hit; // serve the last good copy without hammering Nasdaq on every request
      }
      const fallback = await readSnapshot(id);
      if (fallback) {
        universeCache.set(id, fallback);
        logger?.warn?.('universe using bundled snapshot fallback', { id, reason: e.message });
        return fallback;
      }
      throw Object.assign(new Error(`Couldn't load the market list: ${e.message}`), { status: 502 });
    }
  }
  const universe = async (id) => (await loadUniverse(id)).body;

  return { loadUniverse, universe };
}
