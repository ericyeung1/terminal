// Security & API versioning helpers:
// - /api/v1/* -> /api/* path normalization
// - Explicit CORS origin allowlist for non-public/write routes (never wildcard `*`)
// - Optional Bearer token auth (TERMINAL_API_TOKEN) for non-localhost requests
// - EMBED_ALLOWED_ORIGINS allowlist parsing

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface TokenCheckResult {
  ok: boolean;
  reason?: string;
}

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

/** Rewrites /api/v1/... to /api/... so versioned and unversioned routes share one implementation. */
export function normalizeApiPath(pathname: string): { pathname: string; versioned: boolean } {
  if (pathname === '/api/v1') return { pathname: '/api', versioned: true };
  if (pathname.startsWith('/api/v1/')) {
    return { pathname: '/api/' + pathname.slice('/api/v1/'.length), versioned: true };
  }
  return { pathname, versioned: false };
}

/**
 * Whether a request targets a private or state-mutating route that must not use wildcard CORS.
 * Module routes (/api/modules/*) are always private: modules may hold wallets, signals or other
 * user data, so they never get `Access-Control-Allow-Origin: *`.
 */
export function isPrivateRoute(pathname: string, method = 'GET'): boolean {
  const m = method.toUpperCase();
  if (pathname.startsWith('/api/ai/')) return true;
  if (pathname.startsWith('/api/modules/')) return true;
  if (pathname.startsWith('/api/moomoo-oauth/') || pathname.startsWith('/api/moomoo/oauth/')) return true;
  if (pathname.startsWith('/api/history/') && m !== 'GET') return true;
  return false;
}

/** Returns true if an IP address is loopback/localhost. */
export function isLocalhostAddress(addr?: string | null): boolean {
  if (!addr) return false;
  const normalized = addr.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === 'localhost'
  );
}

/**
 * Resolves the explicit Access-Control-Allow-Origin value for a non-public route.
 * Returns null if the request has no Origin header or its origin is not allowed.
 * Never returns `*`.
 */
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
  // Same-origin is always allowed.
  if (req.headers.host && parsed.host === req.headers.host) return parsed.origin;
  if (allowedOrigins.includes(parsed.origin)) return parsed.origin;
  return null;
}

/** Constant-time string equality check to prevent token timing leaks. */
function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Checks optional TERMINAL_API_TOKEN authentication for non-localhost API requests.
 * - If no token is configured, requests are allowed.
 * - Loopback requests (127.0.0.1 / ::1) without proxy forwarding headers are allowed locally.
 * - Remote requests (or forwarded requests) must supply `Authorization: Bearer <token>`.
 */
export function checkApiToken(
  req: Pick<IncomingMessage, 'headers'> & { socket?: { remoteAddress?: string | null } },
  configuredToken?: string | null,
): TokenCheckResult {
  const token = String(configuredToken || '').trim();
  if (!token) return { ok: true };

  const forwarded = Boolean(req.headers['x-forwarded-for']);
  const remoteAddr = req.socket?.remoteAddress || null;
  if (!forwarded && isLocalhostAddress(remoteAddr)) {
    return { ok: true };
  }

  const auth = String(req.headers.authorization || '').trim();
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return { ok: false, reason: 'Missing Bearer token.' };
  if (!timingSafeEqualStr(match[1].trim(), token)) {
    return { ok: false, reason: 'Invalid API token.' };
  }
  return { ok: true };
}
