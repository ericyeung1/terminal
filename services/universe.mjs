export function createUniverse({ fetchUsList, gzipSync }) {
  const UNIVERSE_TTL = 10 * 60 * 1000;
  const universeCache = new Map();

  async function loadUniverse(id) {
    const hit = universeCache.get(id);
    if (hit && Date.now() - hit.t < UNIVERSE_TTL) return hit;
    try {
      const rows = await fetchUsList(id);
      const entry = { t: Date.now(), rows, body: gzipSync(JSON.stringify(rows)) };
      universeCache.set(id, entry);
      return entry;
    } catch (e) {
      if (hit) return hit; // serve the last good copy
      throw Object.assign(new Error(`Couldn't load the market list: ${e.message}`), { status: 502 });
    }
  }
  const universe = async (id) => (await loadUniverse(id)).body;

  return { loadUniverse, universe };
}
