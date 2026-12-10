const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const cache = new Map();

/**
 * Fetch Yahoo Finance JSON with host failover and a small response cache.
 * On a transient failure, returns the most recent successful response when one exists.
 */
export async function yahooGet(pathAndQuery, ttlMs) {
  const hit = cache.get(pathAndQuery);
  if (hit && Date.now() - hit.t < ttlMs) return hit.data;

  let lastErr = new Error('Yahoo request failed');
  for (const host of YAHOO_HOSTS) {
    try {
      const r = await fetch(`https://${host}${pathAndQuery}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data) {
        const msg = data?.chart?.error?.description || data?.finance?.error?.description;
        lastErr = new Error(msg || `Yahoo HTTP ${r.status}`);
        lastErr.status = r.status === 404 ? 404 : 502;
        if (r.status === 404) break;
        continue;
      }
      if (cache.size > 400) cache.clear();
      cache.set(pathAndQuery, { t: Date.now(), data });
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  // Yahoo rate-limits bursts; serve the last good copy rather than failing.
  if (hit && lastErr.status !== 404) return hit.data;
  throw lastErr;
}
