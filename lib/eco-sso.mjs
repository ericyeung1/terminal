import crypto from 'node:crypto';

const SUB_RE = /^[a-zA-Z0-9._@-]{1,128}$/;

function base64UrlToBuffer(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function normalizePem(raw) {
  if (!raw) return null;
  const s = String(raw).trim().replace(/\\n/g, '\n');
  return s.includes('BEGIN PUBLIC KEY') ? s : null;
}

/**
 * Verify an Ed25519 `eco_session` JWS (JWT) per ECOSYSTEM_CONTRACTS.md §2.
 * @param {string} token
 * @param {object} [opts]
 * @param {string} [opts.publicKeyPem]
 * @param {string} [opts.nextPublicKeyPem]
 * @param {string} [opts.audience='terminal']
 * @param {number} [opts.nowSec]
 * @returns {{ ok: true, claims: { sub: string, iss: string, aud: string[], exp: number, [key: string]: unknown } } | { ok: false, reason: string }}
 */
export function verifyEcoSessionToken(token, opts = {}) {
  if (!token || typeof token !== 'string') {
    return { ok: false, reason: 'missing_token' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed_jwt' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let claims;
  try {
    header = JSON.parse(base64UrlToBuffer(headerB64).toString('utf8'));
    claims = JSON.parse(base64UrlToBuffer(payloadB64).toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  if (!header || header.alg !== 'EdDSA') {
    return { ok: false, reason: 'invalid_alg' };
  }
  if (!claims || claims.iss !== 'ecosystem-shell') {
    return { ok: false, reason: 'invalid_iss' };
  }
  const audience = opts.audience || 'terminal';
  if (!Array.isArray(claims.aud) || !claims.aud.includes(audience)) {
    return { ok: false, reason: 'invalid_aud' };
  }
  if (typeof claims.sub !== 'string' || !SUB_RE.test(claims.sub)) {
    return { ok: false, reason: 'invalid_sub' };
  }
  const nowSec = typeof opts.nowSec === 'number' ? opts.nowSec : Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - 60) {
    return { ok: false, reason: 'expired' };
  }

  const keys = [
    normalizePem(opts.publicKeyPem ?? process.env.ECOSYSTEM_JWT_PUBLIC_KEY),
    normalizePem(opts.nextPublicKeyPem ?? process.env.ECOSYSTEM_JWT_PUBLIC_KEY_NEXT),
  ].filter(Boolean);

  if (!keys.length) {
    return { ok: false, reason: 'no_public_key' };
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  let sig;
  try {
    sig = base64UrlToBuffer(sigB64);
  } catch {
    return { ok: false, reason: 'invalid_signature_encoding' };
  }

  for (const pem of keys) {
    try {
      const keyObj = crypto.createPublicKey(pem);
      if (crypto.verify(null, signingInput, keyObj, sig)) {
        return { ok: true, claims };
      }
    } catch {
      // try next key
    }
  }
  return { ok: false, reason: 'invalid_signature' };
}

export function getEcoSsoMode(env = process.env) {
  const mode = String(env.ECOSYSTEM_SSO || 'off').trim().toLowerCase();
  if (mode === 'optional' || mode === 'required') return mode;
  return 'off';
}

export function getOwnerSub(env = process.env) {
  const raw = String(env.ECOSYSTEM_OWNER_SUB || 'owner').trim();
  return SUB_RE.test(raw) ? raw : 'owner';
}
