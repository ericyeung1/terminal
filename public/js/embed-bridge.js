// @ts-check
// Cross-platform embed query parsing and origin-validated postMessage bridge so an external
// research dashboard can mount Wickline live charts, synchronize symbol/timeframe/theme/replay,
// and draw validated chart markers without modifying Terminal internals.

const SAFE_SYMBOL_RE = /^[A-Z0-9._:/^-]{1,40}$/;
const SAFE_TF_RE = /^[0-9]{1,3}[mhdwM]$/;
const SAFE_SOURCE_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const MARKER_POSITIONS = new Set(['aboveBar', 'belowBar', 'inBar']);
const MARKER_SHAPES = new Set(['arrowUp', 'arrowDown', 'circle', 'square']);
const MAX_MARKERS = 500;

/**
 * @typedef {Object} EmbedMarkerInput
 * @property {string} [id]
 * @property {number} time
 * @property {'aboveBar' | 'belowBar' | 'inBar'} position
 * @property {'arrowUp' | 'arrowDown' | 'circle' | 'square'} shape
 * @property {string} color
 * @property {string} [text]
 * @property {number} [size]
 */

/**
 * @typedef {Object} EmbedParams
 * @property {boolean} embed
 * @property {string | null} symbol
 * @property {string | null} tf
 * @property {'obsidian' | 'classic' | null} style
 * @property {'dark' | 'light' | null} mode
 * @property {number | null} replayTime
 */

/**
 * Normalizes a single external marker payload, returning null if invalid.
 * @param {unknown} raw
 * @returns {EmbedMarkerInput | null}
 */
export function sanitizeMarker(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const m = /** @type {Record<string, unknown>} */ (raw);
  const time = Number(m.time);
  if (!Number.isFinite(time) || time <= 0) return null;
  const position = typeof m.position === 'string' && MARKER_POSITIONS.has(m.position)
    ? /** @type {'aboveBar' | 'belowBar' | 'inBar'} */ (m.position)
    : 'aboveBar';
  const shape = typeof m.shape === 'string' && MARKER_SHAPES.has(m.shape)
    ? /** @type {'arrowUp' | 'arrowDown' | 'circle' | 'square'} */ (m.shape)
    : 'circle';
  const color = typeof m.color === 'string' && SAFE_COLOR_RE.test(m.color.trim())
    ? m.color.trim()
    : '#2962ff';
  /** @type {EmbedMarkerInput} */
  const out = { time: Math.floor(time), position, shape, color };
  if (typeof m.id === 'string' && m.id.trim()) out.id = m.id.trim().slice(0, 64);
  if (typeof m.text === 'string' && m.text.trim()) out.text = m.text.trim().slice(0, 80);
  if (m.size !== undefined) {
    const size = Number(m.size);
    if (Number.isFinite(size) && size >= 0 && size <= 4) out.size = size;
  }
  return out;
}

/**
 * Parses embed and deep-link parameters from location.search.
 * Supports `?embed=1&s=SYMBOL&tf=1h&mode=dark&t=1700000000`.
 * @param {string} [search]
 * @returns {EmbedParams}
 */
export function parseEmbedParams(search = '') {
  const p = new URLSearchParams(search || '');
  const embed = p.get('embed') === '1';
  const rawSym = (p.get('s') || p.get('symbol') || '').trim().toUpperCase();
  const symbol = SAFE_SYMBOL_RE.test(rawSym) ? rawSym : null;
  const rawTf = (p.get('tf') || '').trim();
  const tf = SAFE_TF_RE.test(rawTf) ? rawTf : null;
  const rawStyle = (p.get('style') || p.get('theme') || '').trim().toLowerCase();
  const style = (rawStyle === 'obsidian' || rawStyle === 'classic') ? rawStyle : null;
  const rawMode = (p.get('mode') || '').trim().toLowerCase();
  const mode = (rawMode === 'dark' || rawMode === 'light') ? rawMode : null;
  const rawTime = (p.get('t') || p.get('time') || '').trim();
  let replayTime = null;
  if (rawTime && /^\d{1,13}$/.test(rawTime)) {
    const n = Number(rawTime);
    if (Number.isFinite(n) && n > 0) {
      // Accept Unix seconds (or Unix milliseconds if >= 1e12, normalized to seconds).
      replayTime = n >= 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    }
  }
  return { embed, symbol, tf, style, mode, replayTime };
}

/**
 * Checks whether an incoming postMessage origin is allowed.
 * @param {string | null | undefined} origin
 * @param {readonly string[]} allowedOrigins
 * @param {string} [ownOrigin]
 * @returns {boolean}
 */
export function isOriginAllowed(origin, allowedOrigins = [], ownOrigin = '') {
  if (!origin || typeof origin !== 'string' || origin === 'null') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const normalized = parsed.origin;
  if (ownOrigin && normalized === ownOrigin) return true;
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(normalized);
  }
  // When no explicit allowlist is configured, allow same-machine loopback hosts during local development.
  if (ownOrigin) {
    try {
      const own = new URL(ownOrigin);
      /** @param {string} h */
      const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
      if (isLoopback(own.hostname) && isLoopback(parsed.hostname)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Validates an incoming postMessage command from a parent host platform.
 * @param {unknown} data
 */
export function parseBridgeMessage(data) {
  if (!data || typeof data !== 'object') return null;
  const msg = /** @type {Record<string, unknown>} */ (data);
  if (typeof msg.type !== 'string') return null;
  switch (msg.type) {
    case 'wickline:setSymbol': {
      const sym = String(msg.symbol || '').trim().toUpperCase();
      return SAFE_SYMBOL_RE.test(sym) ? { type: /** @type {const} */ ('setSymbol'), symbol: sym } : null;
    }
    case 'wickline:setTimeframe': {
      const tf = String(msg.tf || '').trim();
      return SAFE_TF_RE.test(tf) ? { type: /** @type {const} */ ('setTimeframe'), tf } : null;
    }
    case 'wickline:setStyle':
    case 'wickline:setTheme': {
      const style = String(msg.style || msg.theme || '').trim().toLowerCase();
      if (style === 'obsidian' || style === 'classic') {
        return { type: /** @type {const} */ ('setStyle'), style: /** @type {'obsidian' | 'classic'} */ (style) };
      }
      if (style === 'dark' || style === 'light') {
        return { type: /** @type {const} */ ('setMode'), mode: /** @type {'dark' | 'light'} */ (style) };
      }
      return null;
    }
    case 'wickline:setMode': {
      const mode = String(msg.mode || '').trim().toLowerCase();
      return (mode === 'dark' || mode === 'light')
        ? { type: /** @type {const} */ ('setMode'), mode: /** @type {'dark' | 'light'} */ (mode) }
        : null;
    }
    case 'wickline:setReplayTime': {
      if (msg.time === null) return { type: /** @type {const} */ ('setReplayTime'), time: null };
      const raw = Number(msg.time);
      if (!Number.isFinite(raw) || raw < 0) return null;
      const time = raw >= 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
      return { type: /** @type {const} */ ('setReplayTime'), time };
    }
    case 'wickline:addMarkers': {
      if (!Array.isArray(msg.markers)) return null;
      const rawSource = typeof msg.source === 'string' && SAFE_SOURCE_RE.test(msg.source.trim())
        ? msg.source.trim()
        : 'embed';
      /** @type {EmbedMarkerInput[]} */
      const markers = [];
      for (const item of msg.markers.slice(0, MAX_MARKERS)) {
        const clean = sanitizeMarker(item);
        if (clean) markers.push(clean);
      }
      return { type: /** @type {const} */ ('addMarkers'), source: rawSource, markers };
    }
    case 'wickline:clearMarkers': {
      const source = typeof msg.source === 'string' && SAFE_SOURCE_RE.test(msg.source.trim())
        ? msg.source.trim()
        : null;
      return { type: /** @type {const} */ ('clearMarkers'), source };
    }
    default:
      return null;
  }
}

/**
 * Installs origin-validated postMessage listeners and emits outgoing embed events to the validated host origin.
 * @param {Object} [options]
 * @param {boolean} [options.embed]
 * @param {string[]} [options.allowedOrigins]
 * @param {(symbol: string) => void} [options.onSymbol]
 * @param {(tf: string) => void} [options.onTimeframe]
 * @param {(style: 'obsidian' | 'classic') => void} [options.onStyle]
 * @param {(mode: 'dark' | 'light') => void} [options.onMode]
 * @param {(time: number | null) => void} [options.onReplayTime]
 * @param {(source: string, markers: EmbedMarkerInput[]) => void} [options.onAddMarkers]
 * @param {(source: string | null) => void} [options.onClearMarkers]
 */
export function installEmbedBridge({
  embed = false,
  allowedOrigins = [],
  onSymbol,
  onTimeframe,
  onStyle,
  onMode,
  onReplayTime,
  onAddMarkers,
  onClearMarkers,
} = {}) {
  let allowlist = Array.isArray(allowedOrigins) ? [...allowedOrigins] : [];
  const ownOrigin = typeof window !== 'undefined' && window.location ? window.location.origin : '';

  /** @type {string | null} */
  let replyOrigin = null;
  if (typeof document !== 'undefined' && document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin;
      if (isOriginAllowed(refOrigin, allowlist, ownOrigin)) replyOrigin = refOrigin;
    } catch {
      // Ignore invalid referrer.
    }
  }
  if (!replyOrigin && ownOrigin && ownOrigin !== 'null') {
    replyOrigin = ownOrigin;
  }

  /** @param {Record<string, unknown>} payload */
  const post = (payload) => {
    if (!embed || typeof window === 'undefined' || !window.parent || window.parent === window) return;
    if (!replyOrigin || !isOriginAllowed(replyOrigin, allowlist, ownOrigin)) return;
    try {
      window.parent.postMessage(payload, replyOrigin);
    } catch {
      // Ignore cross-origin postMessage restrictions.
    }
  };

  /** @param {MessageEvent} ev */
  const onMessage = (ev) => {
    if (!isOriginAllowed(ev?.origin, allowlist, ownOrigin)) return;
    const cmd = parseBridgeMessage(ev?.data);
    if (!cmd) {
      if (ev?.data && typeof ev.data === 'object' && typeof ev.data.type === 'string' && ev.data.type.startsWith('wickline:')) {
        replyOrigin = ev.origin;
        post({ type: 'wickline:error', code: 'invalid_payload', message: `Invalid payload for ${ev.data.type}` });
      }
      return;
    }
    replyOrigin = ev.origin;
    try {
      if (cmd.type === 'setSymbol') onSymbol?.(cmd.symbol);
      else if (cmd.type === 'setTimeframe') onTimeframe?.(cmd.tf);
      else if (cmd.type === 'setStyle') onStyle?.(cmd.style);
      else if (cmd.type === 'setMode') onMode?.(cmd.mode);
      else if (cmd.type === 'setReplayTime') onReplayTime?.(cmd.time);
      else if (cmd.type === 'addMarkers') onAddMarkers?.(cmd.source, cmd.markers);
      else if (cmd.type === 'clearMarkers') onClearMarkers?.(cmd.source);
    } catch (err) {
      post({
        type: 'wickline:error',
        code: 'handler_error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('message', onMessage);
  }

  if (embed) post({ type: 'wickline:ready' });

  return {
    /** @param {string[]} origins */
    setAllowedOrigins: (origins) => {
      if (!Array.isArray(origins)) return;
      allowlist = origins.filter((o) => typeof o === 'string' && o.trim());
      if (replyOrigin && !isOriginAllowed(replyOrigin, allowlist, ownOrigin)) {
        replyOrigin = ownOrigin && isOriginAllowed(ownOrigin, allowlist, ownOrigin) ? ownOrigin : null;
      }
    },
    /** @param {string} symbol @param {string} tf */
    notifySymbol: (symbol, tf) => post({ type: 'wickline:symbolChanged', symbol, tf }),
    /** @param {EmbedMarkerInput} marker @param {string} symbol @param {string} tf */
    notifyMarkerClicked: (marker, symbol, tf) => post({ type: 'wickline:markerClicked', marker, symbol, tf }),
    /** @param {boolean} active @param {number | null} time @param {string} symbol */
    notifyReplayChanged: (active, time, symbol) => post({ type: 'wickline:replayChanged', active, time, symbol }),
    /** @param {string} code @param {string} message */
    notifyError: (code, message) => post({ type: 'wickline:error', code, message }),
    destroy: () => {
      if (typeof window !== 'undefined') window.removeEventListener('message', onMessage);
    },
  };
}
