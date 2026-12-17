import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MOOMOO_OAUTH_BASE = 'https://webapi.moomoo.com/oauth2';
const DEFAULT_CALLBACK_PATH = '/api/moomoo/oauth/callback';
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const MAX_PENDING_STATES = 200;

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function normalizeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function originCallbackUrl(rawOrigin, callbackPath = DEFAULT_CALLBACK_PATH) {
  const s = String(rawOrigin || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return `${u.origin}${callbackPath}`;
  } catch {
    return null;
  }
}

export class MoomooOAuth {
  constructor({ dataDir, redirectUri, clientId } = {}) {
    this.dataDir = dataDir || process.env.WICKLINE_DATA_DIR || '/data';
    this.tokenFile = path.join(this.dataDir, 'moomoo-oauth.json');
    this.explicitRedirectUri = normalizeHttpUrl(redirectUri || process.env.MOOMOO_REDIRECT_URI || '');
    this.envClientId = (clientId || process.env.MOOMOO_CLIENT_ID || '').trim() || null;
    this.state = null;
    this.pending = new Map();
    this.refreshPromise = null;
  }

  get redirectUri() {
    return this.resolveRedirectUri();
  }

  resolveRedirectUri(overrideRedirectUri = null) {
    if (this.explicitRedirectUri) return this.explicitRedirectUri;
    const explicitEnv = normalizeHttpUrl(process.env.MOOMOO_REDIRECT_URI || '');
    if (explicitEnv) return explicitEnv;
    const override = normalizeHttpUrl(overrideRedirectUri || '');
    if (override) return override;
    const envOrigin =
      originCallbackUrl(process.env.APP_URL) ||
      originCallbackUrl(process.env.PUBLIC_ORIGIN);
    if (envOrigin) return envOrigin;
    const port = Number(process.env.PORT) || 3000;
    return `http://localhost:${port}${DEFAULT_CALLBACK_PATH}`;
  }

  async load() {
    if (this.state) return this.state;
    try {
      const raw = await fs.readFile(this.tokenFile, 'utf8');
      this.state = JSON.parse(raw);
    } catch {
      this.state = {};
    }
    return this.state;
  }

  async save(next) {
    this.state = next;
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.tokenFile, JSON.stringify(next, null, 2), { mode: 0o600 });
    return this.state;
  }

  async ensureClientId(redirectUri = null) {
    const effectiveRedirectUri = this.resolveRedirectUri(redirectUri);
    const st = await this.load();
    if (this.envClientId) return this.envClientId;
    const clientsMap =
      st.clients_by_redirect_uri && typeof st.clients_by_redirect_uri === 'object'
        ? st.clients_by_redirect_uri
        : {};
    if (clientsMap[effectiveRedirectUri]) return clientsMap[effectiveRedirectUri];
    if (st.client_id && st.redirect_uri === effectiveRedirectUri) return st.client_id;

    const r = await fetch(`${MOOMOO_OAUTH_BASE}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [effectiveRedirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: 'Wickline Terminal',
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.client_id) {
      throw new Error(data.error_description || data.message || `Moomoo OAuth client registration failed (HTTP ${r.status})`);
    }
    await this.save({
      ...st,
      client_id: data.client_id,
      redirect_uri: effectiveRedirectUri,
      clients_by_redirect_uri: {
        ...clientsMap,
        [effectiveRedirectUri]: data.client_id,
      },
    });
    return data.client_id;
  }

  async createAuthorizeUrl({ redirectUri } = {}) {
    const effectiveRedirectUri = this.resolveRedirectUri(redirectUri);
    const clientId = await this.ensureClientId(effectiveRedirectUri);
    const state = base64Url(crypto.randomBytes(24));
    const codeVerifier = base64Url(crypto.randomBytes(48));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (now - v.createdAt > 10 * 60 * 1000) this.pending.delete(k);
    }
    while (this.pending.size >= MAX_PENDING_STATES) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }
    this.pending.set(state, { codeVerifier, clientId, redirectUri: effectiveRedirectUri, createdAt: now });

    const params = new URLSearchParams({
      client_id: clientId,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      redirect_uri: effectiveRedirectUri,
      response_type: 'code',
      state,
    });
    return `${MOOMOO_OAUTH_BASE}/authorize/confirm?${params.toString()}`;
  }

  async handleCallback(code, state) {
    if (!code || !state) throw new Error('Missing code or state');
    const entry = this.pending.get(state);
    if (!entry) throw new Error('Invalid or expired OAuth state');
    this.pending.delete(state);

    const effectiveRedirectUri = entry.redirectUri || this.resolveRedirectUri();

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: entry.clientId,
      redirect_uri: effectiveRedirectUri,
      code_verifier: entry.codeVerifier,
    });

    const r = await fetch(`${MOOMOO_OAUTH_BASE}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) {
      throw new Error(data.error_description || data.message || `Moomoo token exchange failed (HTTP ${r.status})`);
    }

    const st = await this.load();
    const expiresInSec = Number(data.expires_in) || 7200;
    return this.save({
      ...st,
      client_id: entry.clientId,
      redirect_uri: effectiveRedirectUri,
      access_token: data.access_token,
      refresh_token: data.refresh_token || st.refresh_token || null,
      scope: data.scope || '',
      expires_at: Date.now() + expiresInSec * 1000,
    });
  }

  async refreshAccessToken() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      const st = await this.load();
      const clientId = this.envClientId || st.client_id;
      if (!st.refresh_token || !clientId) {
        throw new Error('Moomoo OAuth not connected');
      }
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: st.refresh_token,
        client_id: clientId,
      });
      const r = await fetch(`${MOOMOO_OAUTH_BASE}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.access_token) {
        throw new Error(data.error_description || data.message || `Moomoo token refresh failed (HTTP ${r.status})`);
      }
      const expiresInSec = Number(data.expires_in) || 7200;
      const updated = await this.save({
        ...st,
        access_token: data.access_token,
        refresh_token: data.refresh_token || st.refresh_token,
        scope: data.scope || st.scope || '',
        expires_at: Date.now() + expiresInSec * 1000,
      });
      return updated.access_token;
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async getValidAccessToken() {
    const st = await this.load();
    if (!st.access_token && !st.refresh_token) return null;
    if (st.access_token && st.expires_at && Date.now() < st.expires_at - TOKEN_REFRESH_BUFFER_MS) {
      return st.access_token;
    }
    if (st.refresh_token) return this.refreshAccessToken();
    return null;
  }

  async isConfigured() {
    const st = await this.load();
    return Boolean(st.access_token || st.refresh_token);
  }

  async getStatus({ redirectUri } = {}) {
    const st = await this.load();
    const connected = Boolean(st.access_token || st.refresh_token);
    return {
      connected,
      scope: st.scope || '',
      expiresAt: st.expires_at || null,
      hasRefreshToken: Boolean(st.refresh_token),
      redirectUri: this.resolveRedirectUri(redirectUri),
    };
  }

  async logout() {
    const st = await this.load();
    await this.save({
      client_id: st.client_id || null,
      redirect_uri: st.redirect_uri || this.resolveRedirectUri(),
      ...(st.clients_by_redirect_uri ? { clients_by_redirect_uri: st.clients_by_redirect_uri } : {}),
    });
  }
}
