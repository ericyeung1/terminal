// Where stock data comes from. Wickline supports both a Node server (Yahoo source, no key needed)
// and a static site fallback (Twelve Data with visitor's key + Yahoo's live stream).
//
//  'server': the Wickline server (server.mjs) answered at <apiBase>/api/health.
//            Stocks, ETFs, forex, and indices come from Yahoo through it, no key needed.
//  'static': static hosting without a server (e.g. GitHub Pages). Crypto works without keys;
//            stocks fall back to Twelve Data with the visitor's own free key.

import { store } from './util.js';

const listeners = new Set();
const modeListeners = new Set();

export const settings = {
  /** Base URL of an optional Wickline server ('' = the same site the page came from). */
  get apiBase() { return store.get('apiBase', ''); },
  /** The visitor's own Twelve Data API key (stored only in this browser). */
  get tdKey() { return store.get('tdKey', ''); },
  /** Twelve Data requests per minute (8 on the free plan). */
  get tdRate() { return Number(store.get('tdRate', 8)) || 8; },
  set(key, value) {
    store.set(key, value);
    if (key === 'apiBase') resetDataMode();
    listeners.forEach((fn) => fn(key));
  },
};

export const onSettingsChange = (fn) => listeners.add(fn);
export const onDataModeChange = (fn) => {
  modeListeners.add(fn);
  return () => modeListeners.delete(fn);
};

/** URL of an endpoint on the server. Uses root-relative `/api/...` when apiBase is empty. */
export function apiUrl(path) {
  const clean = String(path || '').replace(/^\/+/, '');
  const base = settings.apiBase.trim();
  return base ? `${base.replace(/\/+$/, '')}/${clean}` : `/${clean}`;
}

let mode = null;
let detecting = null;
let features = [];
let staticConfirmed = false;

export function resetDataMode() {
  mode = null;
  detecting = null;
  features = [];
  staticConfirmed = false;
}

async function probeHealthOnce(timeoutMs = 5000) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const r = await fetch(apiUrl('api/health'), { cache: 'no-store', signal });
  if (r.status === 404 || r.status === 405) {
    return { kind: 'static-confirmed' };
  }
  if (!r.ok) {
    return { kind: 'transient' };
  }
  const j = await r.json().catch(() => null);
  if (j?.app === 'wickline') {
    return { kind: 'server', features: Array.isArray(j.features) ? j.features : [] };
  }
  return { kind: 'static-confirmed' };
}

/**
 * Resolves to 'server' or 'static'.
 * Never permanently latches 'static' on a cold-start timeout or transient 5xx/network error:
 * retries once automatically and re-probes on later calls so Yahoo server mode always recovers.
 */
export function dataMode({ force = false } = {}) {
  if (force) {
    detecting = null;
    staticConfirmed = false;
  }
  if (mode === 'server' && !force) return Promise.resolve('server');
  if (mode === 'static' && staticConfirmed && !force) return Promise.resolve('static');

  if (!detecting) {
    detecting = (async () => {
      const prev = mode;
      let res = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          res = await probeHealthOnce(attempt === 0 ? 5000 : 7000);
          if (res.kind !== 'transient') break;
        } catch {
          res = { kind: 'transient' };
        }
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }

      if (res?.kind === 'server') {
        mode = 'server';
        features = res.features;
        staticConfirmed = false;
      } else if (res?.kind === 'static-confirmed') {
        mode = 'static';
        features = [];
        staticConfirmed = true;
      } else {
        // Transient timeout / 5xx / server restart: return 'static' for now,
        // but clear `detecting` so the next request re-probes `/api/health`.
        mode = 'static';
        features = [];
        staticConfirmed = false;
        detecting = null;
      }

      if (prev !== mode) {
        modeListeners.forEach((fn) => fn(mode));
      }
      return mode;
    })();
  }
  return detecting;
}

export const isServerMode = () => mode === 'server';

/**
 * Whether this page's own server keeps downloaded history (js/history.js). Only for the server the
 * page came from: its history endpoints answer nothing else.
 */
export const hasHistory = () => mode === 'server' && features.includes('history') && !settings.apiBase.trim();
