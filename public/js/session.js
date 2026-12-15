// @ts-check
// Browser session & CSRF token helper.
// Never stores or embeds any permanent server token, and never writes session
// credentials to localStorage/sessionStorage. Relies on the server-issued
// HttpOnly session cookie plus an in-memory ephemeral signed session token and
// per-session CSRF token from /api/session (for cross-site iframe contexts
// where browsers block third-party cookies).

/** @type {string | null} */
let cachedCsrfToken = null;
/** @type {string | null} */
let cachedSessionToken = null;
/** @type {Promise<string | null> | null} */
let inflight = null;

/**
 * Fetches or establishes a same-origin browser session and returns its per-session CSRF token.
 * @param {boolean} [force]
 * @returns {Promise<string | null>}
 */
export async function getCsrfToken(force = false) {
  if (force) {
    cachedCsrfToken = null;
    cachedSessionToken = null;
  }
  if (!force && cachedCsrfToken) return cachedCsrfToken;
  if (!force && inflight) return inflight;

  inflight = (async () => {
    try {
      /** @type {Record<string, string> | undefined} */
      const probeHeaders = cachedSessionToken
        ? { 'X-Wickline-Session-Token': cachedSessionToken }
        : undefined;
      const r = await fetch('/api/session', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: probeHeaders,
      });
      if (r.ok) {
        const d = await r.json().catch(() => null);
        if (d?.authenticated) {
          if (typeof d.sessionToken === 'string' && d.sessionToken) {
            cachedSessionToken = d.sessionToken;
          }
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
        if (d?.authenticated) {
          if (typeof d.sessionToken === 'string' && d.sessionToken) {
            cachedSessionToken = d.sessionToken;
          }
          if (typeof d.csrfToken === 'string' && d.csrfToken) {
            cachedCsrfToken = d.csrfToken;
            return cachedCsrfToken;
          }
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
 * Returns headers including the in-memory signed session token for private reads.
 * @param {Record<string, string>} [extra]
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function authHeaders(extra = {}, { force = false } = {}) {
  await getCsrfToken(force);
  return cachedSessionToken
    ? { ...extra, 'X-Wickline-Session-Token': cachedSessionToken }
    : { ...extra };
}

/**
 * Returns headers including X-CSRF-Token (and the in-memory signed session token)
 * for same-origin authenticated mutations.
 * @param {Record<string, string>} [extra]
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function csrfHeaders(extra = {}, { force = false } = {}) {
  const token = await getCsrfToken(force);
  /** @type {Record<string, string>} */
  const headers = { ...extra };
  if (cachedSessionToken) headers['X-Wickline-Session-Token'] = cachedSessionToken;
  if (token) headers['X-CSRF-Token'] = token;
  return headers;
}
