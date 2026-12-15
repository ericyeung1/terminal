// Security, session, proxy trust, deployment profile, and API versioning helpers:
// - /api/v1/* -> /api/* path normalization
// - Explicit CORS origin allowlist for non-public/write routes (never wildcard `*`)
// - Signed HttpOnly browser session cookie + derived HMAC CSRF token (no permanent token in HTML/JS)
// - Scoped Bearer token auth (TERMINAL_API_TOKEN) for machine calls
// - Trusted proxy allowlist (TRUSTED_PROXIES) — never blindly trusts X-Forwarded-For / X-Forwarded-Host
// - Deployment profile startup validation (TERMINAL_PROFILE=local|remote)

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { getEcoSsoMode, verifyEcoSessionToken } from '../lib/eco-sso.mjs';

export type RouteSecurityClass =
  | 'public-market'
  | 'oauth-callback'
  | 'session'
  | 'private-read'
  | 'private-mutation'
  | 'debug';

export type DeploymentProfile = 'local' | 'remote';

export interface TokenCheckResult {
  ok: boolean;
  reason?: string;
}

export interface AuthEvaluationOptions {
  securityClass: RouteSecurityClass;
  configuredToken?: string | null;
  sessionSecret: Buffer;
  allowedOrigins: readonly string[];
  trustedProxies: readonly string[];
  profile: DeploymentProfile;
}

export interface AuthEvaluationResult {
  ok: boolean;
  status?: number;
  reason?: string;
  authType?: 'public' | 'bearer' | 'session';
  sessionId?: string;
}

export const SESSION_COOKIE_NAME = 'wickline_session';
export const SESSION_HEADER_NAME = 'x-wickline-session-token';
const SESSION_TTL_SEC = 12 * 60 * 60; // 12 hours

/** Parses a comma-separated list of http(s) origins into normalized origin strings. */
export function parseOriginAllowlist(raw?: string | null): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.origin);
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return [...out];
}

/** Parses a comma-separated list of trusted proxy IPs. */
export function parseTrustedProxies(raw?: string | null): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of String(raw).split(',')) {
    const ip = normalizeIp(part);
    if (ip) out.add(ip);
  }
  return [...out];
}

export function normalizeIp(addr?: string | null): string {
  if (!addr) return '';
  let s = String(addr).trim().toLowerCase();
  if (s.startsWith('::ffff:')) s = s.slice('::ffff:'.length);
  return s;
}

/** Rewrites /api/v1/... to /api/... so versioned and unversioned routes share one implementation. */
export function normalizeApiPath(pathname: string): { pathname: string; versioned: boolean } {
  if (pathname === '/api/v1') return { pathname: '/api', versioned: true };
  if (pathname.startsWith('/api/v1/')) {
    return { pathname: '/api/' + pathname.slice('/api/v1/'.length), versioned: true };
  }
  return { pathname, versioned: false };
}

/** Whether a request targets a private, module, debug, session, or state-mutating route (never wildcard CORS `*`). */
export function isPrivateRoute(pathname: string, method = 'GET'): boolean {
  const m = method.toUpperCase();
  if (pathname.startsWith('/api/ai/')) return true;
  if (pathname.startsWith('/api/moomoo-oauth/') || pathname.startsWith('/api/moomoo/oauth/')) return true;
  if (pathname.startsWith('/api/history/')) return true;
  if (pathname.startsWith('/api/modules/')) return true;
  if (pathname.startsWith('/api/debug/')) return true;
  if (pathname === '/api/session') return true;
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') return true;
  return false;
}

/** Returns true if an IP address is loopback/localhost. */
export function isLocalhostAddress(addr?: string | null): boolean {
  const normalized = normalizeIp(addr);
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/** Returns the deployment profile ('local' default, or 'remote'). */
export function getDeploymentProfile(env: Record<string, string | undefined> = process.env): DeploymentProfile {
  const raw = String(env.TERMINAL_PROFILE || 'local').trim().toLowerCase();
  return raw === 'remote' ? 'remote' : 'local';
}

/**
 * Validates startup configuration for the active deployment profile.
 * In 'remote' profile, refuses startup without configured authentication AND secure ingress.
 */
export function validateStartupConfig(
  env: Record<string, string | undefined> = process.env,
  host = '127.0.0.1',
): { profile: DeploymentProfile; host: string } {
  const profile = getDeploymentProfile(env);
  if (profile === 'remote') {
    const hasToken = Boolean(String(env.TERMINAL_API_TOKEN || '').trim());
    const hasSessionSecret = Boolean(String(env.TERMINAL_SESSION_SECRET || '').trim());
    if (!hasToken && !hasSessionSecret) {
      throw new Error(
        'Refusing remote startup without authentication: configure TERMINAL_API_TOKEN or TERMINAL_SESSION_SECRET.',
      );
    }
    const secureIngress =
      env.TERMINAL_SECURE_INGRESS === '1' ||
      env.TERMINAL_SECURE_INGRESS === 'true' ||
      parseTrustedProxies(env.TRUSTED_PROXIES).length > 0 ||
      String(env.PUBLIC_ORIGIN || '').trim().toLowerCase().startsWith('https://');
    if (!secureIngress) {
      throw new Error(
        'Refusing remote startup without secure transport at ingress: set TERMINAL_SECURE_INGRESS=1, TRUSTED_PROXIES, or an https:// PUBLIC_ORIGIN.',
      );
    }
  }
  return { profile, host };
}

/**
 * Resolves the real client IP, honoring X-Forwarded-For ONLY when the direct socket peer
 * is explicitly listed in `trustedProxies`. Never trusts spoofed proxy headers.
 */
export function getClientIp(
  req: Pick<IncomingMessage, 'headers'> & { socket?: { remoteAddress?: string | null } },
  trustedProxies: readonly string[] = [],
): string {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (!peer) return '';
  if (trustedProxies.length > 0 && trustedProxies.includes(peer)) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const chain = xff.split(',').map((s) => normalizeIp(s)).filter(Boolean);
      for (let i = chain.length - 1; i >= 0; i--) {
        if (!trustedProxies.includes(chain[i])) return chain[i];
      }
      if (chain.length > 0) return chain[0];
    }
  }
  return peer;
}

/** Checks whether the request's Origin matches Host or ALLOWED_ORIGINS. */
export function resolvePrivateCorsOrigin(
  req: Pick<IncomingMessage, 'headers'>,
  allowedOrigins: readonly string[],
): string | null {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin || typeof rawOrigin !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // Same-origin (exact Host match — intentionally ignores untrusted X-Forwarded-Host).
  const reqHost = String(req.headers.host || '').trim().toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) return parsed.origin;
  if (allowedOrigins.includes(parsed.origin)) return parsed.origin;
  return null;
}

/** Returns true when an Origin header is present and NOT same-origin or allowlisted. */
export function isForeignOrigin(
  req: Pick<IncomingMessage, 'headers'>,
  allowedOrigins: readonly string[],
): boolean {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  return resolvePrivateCorsOrigin(req, allowedOrigins) === null;
}

/** Constant-time string equality check to prevent token timing leaks. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Parses Cookie header into a key -> value map. */
export function parseCookies(cookieHeader?: string | string[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : String(cookieHeader);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/** Creates a signed session token `<sid>.<exp>.<sig>` and corresponding Set-Cookie header. */
export function mintSession(
  secret: Buffer,
  { secure = false, ttlSec = SESSION_TTL_SEC }: { secure?: boolean; ttlSec?: number } = {},
): { sessionId: string; token: string; csrfToken: string; cookieHeader: string } {
  const sessionId = crypto.randomBytes(18).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${sessionId}.${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const token = `${payload}.${sig}`;
  const csrfToken = deriveCsrfToken(sessionId, secret);
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${ttlSec}`,
  ];
  if (secure) parts.push('Secure', 'Partitioned');
  return { sessionId, token, csrfToken, cookieHeader: parts.join('; ') };
}

export function clearSessionCookieHeader({ secure = false }: { secure?: boolean } = {}): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure', 'Partitioned');
  return parts.join('; ');
}

/** Derives a per-session CSRF token from the session ID using HMAC-SHA256. */
export function deriveCsrfToken(sessionId: string, secret: Buffer): string {
  return crypto.createHmac('sha256', secret).update(`csrf:${sessionId}`).digest('base64url');
}

/** Verifies a signed session cookie value; returns sessionId if valid and unexpired. */
export function verifySessionToken(rawToken: string | undefined, secret: Buffer): { ok: boolean; sessionId?: string } {
  if (!rawToken || typeof rawToken !== 'string') return { ok: false };
  const parts = rawToken.split('.');
  if (parts.length !== 3) return { ok: false };
  const [sessionId, expStr, sig] = parts;
  if (!sessionId || !/^\d{10,12}$/.test(expStr) || !sig) return { ok: false };
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return { ok: false };
  const expectedSig = crypto.createHmac('sha256', secret).update(`${sessionId}.${expStr}`).digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) return { ok: false };
  return { ok: true, sessionId };
}

/**
 * Verifies a browser session from either the HttpOnly `wickline_session` cookie
 * or the signed `X-Wickline-Session-Token` request header (used when cross-site
 * iframe cookie partitioning/blocking prevents third-party cookies from being sent).
 */
export function verifyRequestSession(
  req: Pick<IncomingMessage, 'headers'>,
  secret: Buffer,
): { ok: boolean; sessionId?: string; rawToken?: string } {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const fromCookie = verifySessionToken(cookieToken, secret);
    if (fromCookie.ok && fromCookie.sessionId) {
      return { ok: true, sessionId: fromCookie.sessionId, rawToken: cookieToken };
    }
  }
  const rawHeader = req.headers[SESSION_HEADER_NAME];
  const headerToken = (Array.isArray(rawHeader) ? rawHeader[0] : String(rawHeader || '')).trim();
  if (headerToken) {
    const fromHeader = verifySessionToken(headerToken, secret);
    if (fromHeader.ok && fromHeader.sessionId) {
      return { ok: true, sessionId: fromHeader.sessionId, rawToken: headerToken };
    }
  }
  return { ok: false };
}

/** Checks Bearer token against configured TERMINAL_API_TOKEN (constant-time). */
export function verifyBearerToken(
  req: Pick<IncomingMessage, 'headers'>,
  configuredToken?: string | null,
): boolean {
  const token = String(configuredToken || '').trim();
  if (!token) return false;
  const auth = String(req.headers.authorization || '').trim();
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return false;
  return timingSafeEqualStr(match[1].trim(), token);
}

/**
 * Legacy helper retained for compatibility with existing callers/tests.
 * Never trusts spoofed X-Forwarded-For headers from untrusted peers.
 */
export function checkApiToken(
  req: Pick<IncomingMessage, 'headers'> & { socket?: { remoteAddress?: string | null } },
  configuredToken?: string | null,
  trustedProxies: readonly string[] = [],
): TokenCheckResult {
  const token = String(configuredToken || '').trim();
  if (!token) return { ok: true };

  if (verifyBearerToken(req, token)) return { ok: true };

  // Never trust X-Forwarded-For to become localhost; and if peer is NOT localhost, require Bearer.
  const effectiveIp = getClientIp(req, trustedProxies);
  const hasForwarded = Boolean(req.headers['x-forwarded-for'] || req.headers.forwarded);
  if (!hasForwarded && isLocalhostAddress(effectiveIp)) {
    return { ok: true };
  }

  const auth = String(req.headers.authorization || '').trim();
  if (!/^Bearer\s+/i.test(auth)) return { ok: false, reason: 'Missing Bearer token.' };
  return { ok: false, reason: 'Invalid API token.' };
}

/**
 * Enforces route-level authentication, Origin/Host allowlisting, and CSRF protection.
 * - CORS is NEVER the sole access control.
 * - Loopback (127.0.0.1) and Docker bridge IPs (172.17.x.x) are NEVER treated as admin identity.
 * - Foreign origins are ALWAYS rejected on private mutations (403).
 * - Private reads, private mutations, and debug routes require either:
 *   1. Valid scoped Bearer token (`Authorization: Bearer <TERMINAL_API_TOKEN>`), OR
 *   2. Valid signed HttpOnly session cookie (`wickline_session`), PLUS valid `X-CSRF-Token` on mutations.
 */
export function evaluateRequestAuth(
  req: Pick<IncomingMessage, 'headers' | 'method'> & { socket?: { remoteAddress?: string | null } },
  options: AuthEvaluationOptions,
): AuthEvaluationResult {
  const { securityClass, configuredToken, sessionSecret, allowedOrigins } = options;

  if (securityClass === 'public-market' || securityClass === 'oauth-callback') {
    return { ok: true, authType: 'public' };
  }

  if (securityClass === 'session') {
    if (isForeignOrigin(req, allowedOrigins)) {
      return { ok: false, status: 403, reason: 'Cross-origin request rejected.' };
    }
    return { ok: true, authType: 'public' };
  }

  const isMutation = securityClass === 'private-mutation';

  // Always reject foreign origins on state-changing requests (even on loopback or with valid credentials).
  if (isMutation && isForeignOrigin(req, allowedOrigins)) {
    return { ok: false, status: 403, reason: 'Cross-origin mutation rejected.' };
  }

  // 1. Machine credential: Authorization: Bearer <token>
  const rawAuth = String(req.headers.authorization || '').trim();
  if (rawAuth) {
    if (verifyBearerToken(req, configuredToken)) {
      return { ok: true, authType: 'bearer' };
    }
    return { ok: false, status: 401, reason: 'Invalid API token.' };
  }

  // 2. Browser UI session: HttpOnly signed wickline_session cookie or X-Wickline-Session-Token header
  const cookies = parseCookies(req.headers.cookie);
  const sess = verifyRequestSession(req, sessionSecret);
  if (sess.ok && sess.sessionId) {
    if (isMutation) {
      const providedCsrf = String(req.headers['x-csrf-token'] || '').trim();
      const expectedCsrf = deriveCsrfToken(sess.sessionId, sessionSecret);
      if (!providedCsrf || !timingSafeEqualStr(providedCsrf, expectedCsrf)) {
        return { ok: false, status: 403, reason: 'Missing or invalid CSRF token.' };
      }
    }
    return { ok: true, authType: 'session', sessionId: sess.sessionId };
  }

  // 3. Ecosystem Shell SSO cookie (`eco_session`) when ECOSYSTEM_SSO is optional or required
  if (getEcoSsoMode(process.env) !== 'off' && cookies.eco_session) {
    const eco = verifyEcoSessionToken(cookies.eco_session, { audience: 'terminal' });
    if (eco.ok) {
      return { ok: true, authType: 'session', sessionId: `eco:${eco.claims.sub}` };
    }
  }

  return { ok: false, status: 401, reason: 'Authentication required.' };
}

/** Scope required to read/export Smart Money snapshots for research consumption. */
export const SMART_MONEY_SNAPSHOT_SCOPE = 'smart-money.snapshots.read';

export interface ScopedAuthorizationOptions {
  requiredScope: string;
  configuredToken?: string | null;
  sessionSecret: Buffer;
  allowedOrigins: readonly string[];
  /** Scopes granted to a valid service Bearer credential (defaults to [requiredScope]). */
  serviceScopes?: readonly string[];
  /** Scopes granted to a valid signed browser session (defaults to [requiredScope]). */
  userScopes?: readonly string[];
}

export interface ScopedAuthorizationResult {
  ok: boolean;
  status?: number;
  reason?: string;
  authType?: 'service' | 'user';
  principal?: string;
  scopes?: string[];
}

/**
 * Enforces scoped service/user authorization for module export/read endpoints.
 * - A valid `Authorization: Bearer <TERMINAL_API_TOKEN>` is a service principal.
 * - A valid signed HttpOnly session is a user principal.
 * - The peer address (loopback/Docker bridge) is NEVER consulted for identity, so localhost/IP
 *   spoofing headers cannot grant admin or export access.
 * - Foreign origins are rejected for defence in depth even on GET exports.
 */
export function authorizeScopedRequest(
  req: Pick<IncomingMessage, 'headers'>,
  options: ScopedAuthorizationOptions,
): ScopedAuthorizationResult {
  if (isForeignOrigin(req, options.allowedOrigins)) {
    return { ok: false, status: 403, reason: 'Cross-origin request rejected.' };
  }

  const rawAuth = String(req.headers.authorization || '').trim();
  if (rawAuth) {
    if (!verifyBearerToken(req, options.configuredToken)) {
      return { ok: false, status: 401, reason: 'Invalid API token.' };
    }
    const scopes = [...(options.serviceScopes ?? [options.requiredScope])];
    if (!scopes.includes(options.requiredScope)) {
      return { ok: false, status: 403, reason: 'Missing required export scope.' };
    }
    return { ok: true, authType: 'service', principal: 'service:bearer', scopes };
  }

  const sess = verifyRequestSession(req, options.sessionSecret);
  if (sess.ok && sess.sessionId) {
    const scopes = [...(options.userScopes ?? [options.requiredScope])];
    if (!scopes.includes(options.requiredScope)) {
      return { ok: false, status: 403, reason: 'Missing required export scope.' };
    }
    const digest = crypto.createHash('sha256').update(String(sess.sessionId)).digest('hex').slice(0, 16);
    return { ok: true, authType: 'user', principal: `session:${digest}`, scopes };
  }

  return { ok: false, status: 401, reason: 'Authentication required.' };
}
