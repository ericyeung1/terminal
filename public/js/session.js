// @ts-check
// Browser session & CSRF token helper.
// Never stores or embeds any permanent server token; relies exclusively on the
// server-issued HttpOnly session cookie and per-session CSRF token from /api/session.

/** @type {string | null} */
let cachedCsrfToken = null;
/** @type {Promise<string | null> | null} */
let inflight = null;

/**
 * Fetches or establishes a same-origin browser session and returns its per-session CSRF token.
 * @param {boolean} [force]
 * @returns {Promise<string | null>}
 */
export async function getCsrfToken(force = false) {
  if (!force && cachedCsrfToken) return cachedCsrfToken;
  if (!force && inflight) return inflight;

  inflight = (async () => {
    try {
      const r = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
      if (r.ok) {
        const d = await r.json().catch(() => null);
        if (d?.authenticated) {
          if (typeof d.csrfToken === 'string' && d.csrfToken) {
            cachedCsrfToken = d.csrfToken;
            return cachedCsrfToken;
          }
          if (d.authType === 'eco_session') return null;
        }
      }
      const created = await fetch('/api/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Wickline': '1' },
      });
      if (created.ok) {
        const d = await created.json().catch(() => null);
        if (d?.authenticated && typeof d.csrfToken === 'string' && d.csrfToken) {
          cachedCsrfToken = d.csrfToken;
          return cachedCsrfToken;
        }
      }
    } catch {
      // Static-site mode (no backend server): no session needed.
    }
    return null;
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}

/**
 * Returns headers including X-CSRF-Token for same-origin cookie-authenticated mutations.
 * @param {Record<string, string>} [extra]
 * @returns {Promise<Record<string, string>>}
 */
export async function csrfHeaders(extra = {}) {
  const token = await getCsrfToken();
  return token ? { ...extra, 'X-CSRF-Token': token } : { ...extra };
}
