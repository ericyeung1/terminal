// @ts-check
// Cross-platform embed query parsing and hardened postMessage bridge:
// - Validates BOTH ev.origin AND ev.source === expectedSource (window.parent)
// - Supports versioned envelope { version: 1, requestId, type, payload } + handshake
//   alongside legacy flat { type: 'wickline:...', ... } compatibility
// - Replies ONLY to exact validated target origin (never '*')
// - Enforces message byte-size limit (MAX_BRIDGE_MESSAGE_BYTES) and marker count limit (MAX_MARKERS)
// - Uses single time-adapter.js (rejects raw milliseconds where Unix seconds are expected)
// - Preserves marker display time (time/eventTime) vs availability time (availableAt)

import { parseChartTimeInput } from './time-adapter.js';
import { resolveCanonicalInstrumentId } from './research-links.js';

const SAFE_SYMBOL_RE = /^[A-Z0-9._:/^-]{1,48}$/;
const SAFE_TF_RE = /^[0-9]{1,3}[mhdwMDW]$/;
const SAFE_SOURCE_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const MARKER_POSITIONS = new Set(['aboveBar', 'belowBar', 'inBar']);
const MARKER_SHAPES = new Set(['arrowUp', 'arrowDown', 'circle', 'square']);

export const BRIDGE_PROTOCOL_VERSION = 1;
export const MAX_MARKERS = 500;
export const MAX_BRIDGE_MESSAGE_BYTES = 65536;

/**
 * @typedef {Object} EmbedMarkerInput
 * @property {string} [id]
 * @property {string} [instrumentId]
 * @property {number} time
 * @property {string} [eventTime]
 * @property {string} [availableAt]
 * @property {'aboveBar' | 'belowBar' | 'inBar'} position
 * @property {'arrowUp' | 'arrowDown' | 'circle' | 'square'} shape
 * @property {string} color
 * @property {string} [text]
 * @property {number} [size]
 * @property {string} [strategyId]
 * @property {string} [backtestId]
 * @property {string} [datasetId]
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
 * Estimates UTF-8 byte length of a JSON-serializable postMessage payload.
 * @param {unknown} data
 * @returns {number}
 */
export function estimateMessageBytes(data) {
  try {
    const json = JSON.stringify(data);
    if (typeof json !== 'string') return 0;
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).length : json.length;
  } catch {
    return MAX_BRIDGE_MESSAGE_BYTES + 1;
  }
}

/**
 * Normalizes a single external marker payload, returning null if invalid.
 * Uses the single time adapter: accepts Unix seconds OR RFC3339 UTC string,
 * and rejects raw milliseconds. Preserves distinct display time vs availableAt metadata.
 * @param {unknown} raw
 * @returns {EmbedMarkerInput | null}
 */
export function sanitizeMarker(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const m = /** @type {Record<string, unknown>} */ (raw);
  const time = parseChartTimeInput(m.time);
  if (time === null || time <= 0) return null;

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
  const out = { time, position, shape, color };
  if (typeof m.id === 'string' && m.id.trim()) out.id = m.id.trim().slice(0, 64);
  if (typeof m.instrumentId === 'string' && SAFE_ID_RE.test(m.instrumentId.trim())) {
    out.instrumentId = m.instrumentId.trim();
  }
  if (typeof m.eventTime === 'string' && parseChartTimeInput(m.eventTime) !== null) {
    out.eventTime = m.eventTime.trim();
  }
  if (typeof m.availableAt === 'string' && parseChartTimeInput(m.availableAt) !== null) {
    out.availableAt = m.availableAt.trim();
  }
  if (typeof m.text === 'string' && m.text.trim()) out.text = m.text.trim().slice(0, 80);
  if (m.size !== undefined) {
    const size = Number(m.size);
    if (Number.isFinite(size) && size >= 0 && size <= 4) out.size = size;
  }
  if (typeof m.strategyId === 'string' && SAFE_ID_RE.test(m.strategyId.trim())) out.strategyId = m.strategyId.trim();
  if (typeof m.backtestId === 'string' && SAFE_ID_RE.test(m.backtestId.trim())) out.backtestId = m.backtestId.trim();
  if (typeof m.datasetId === 'string' && SAFE_ID_RE.test(m.datasetId.trim())) out.datasetId = m.datasetId.trim();
  return out;
}

/**
 * Parses embed and legacy deep-link parameters from location.search.
 * Supports `?embed=1&s=SYMBOL&tf=1h&mode=dark&t=1700000000` (rejects ms timestamps).
 * @param {string} [search]
 * @returns {EmbedParams}
 */
export function parseEmbedParams(search = '') {
  const p = new URLSearchParams(search || '');
  const embed = p.get('embed') === '1';
  const rawInst = (p.get('instrumentId') || '').trim();
  const instSym = rawInst ? resolveCanonicalInstrumentId(rawInst) : null;
  const rawSym = (p.get('s') || p.get('symbol') || '').trim().toUpperCase();
  const symbol = instSym || (SAFE_SYMBOL_RE.test(rawSym) ? rawSym : null);
  const rawTf = (p.get('tf') || '').trim();
  const tf = SAFE_TF_RE.test(rawTf) ? rawTf : null;
  const rawStyle = (p.get('style') || p.get('theme') || '').trim().toLowerCase();
  const style = (rawStyle === 'obsidian' || rawStyle === 'classic') ? rawStyle : null;
  const rawMode = (p.get('mode') || '').trim().toLowerCase();
  const mode = (rawMode === 'dark' || rawMode === 'light') ? rawMode : null;
  const rawTime = (p.get('at') || p.get('t') || p.get('time') || '').trim();
  const replayTime = rawTime ? parseChartTimeInput(rawTime) : null;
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
 * Unwraps either a canonical versioned envelope `{ version: 1, requestId, type, payload }`
 * or a legacy flat `{ type: 'wickline:...', ... }` message.
 * @param {unknown} data
 */
function unwrapMessage(data) {
  if (!data || typeof data !== 'object') return { error: null, envelope: false, requestId: null, type: null, body: null };
  const msg = /** @type {Record<string, unknown>} */ (data);
  if (typeof msg.type !== 'string') return { error: null, envelope: false, requestId: null, type: null, body: null };

  const hasVersion = 'version' in msg;
  if (hasVersion) {
    if (msg.version !== BRIDGE_PROTOCOL_VERSION) {
      return {
        error: { code: 'unsupported_version', message: `Unsupported bridge version ${String(msg.version)}` },
        envelope: true,
        requestId: typeof msg.requestId === 'string' ? msg.requestId.slice(0, 64) : null,
        type: msg.type,
        body: null,
      };
    }
    const requestId = typeof msg.requestId === 'string' && msg.requestId.trim()
      ? msg.requestId.trim().slice(0, 64)
      : null;
    const payload = msg.payload && typeof msg.payload === 'object'
      ? /** @type {Record<string, unknown>} */ (msg.payload)
      : {};
    return { error: null, envelope: true, requestId, type: msg.type, body: payload };
  }

  return { error: null, envelope: false, requestId: null, type: msg.type, body: msg };
}

/**
 * Validates an incoming postMessage command from a parent host platform.
 * Supports both versioned `{ version: 1, requestId, type, payload }` and legacy flat shapes.
 * @param {unknown} data
 */
export function parseBridgeMessage(data) {
  const unwrapped = unwrapMessage(data);
  if (unwrapped.error || !unwrapped.type || !unwrapped.body) return null;
  const body = unwrapped.body;

  switch (unwrapped.type) {
    case 'wickline:hello': {
      return { type: /** @type {const} */ ('hello') };
    }
    case 'wickline:setSymbol': {
      const rawInst = typeof body.instrumentId === 'string' ? body.instrumentId.trim() : '';
      const fromInst = rawInst ? resolveCanonicalInstrumentId(rawInst) : null;
      const rawSym = String(body.symbol || '').trim().toUpperCase();
      const sym = fromInst || (SAFE_SYMBOL_RE.test(rawSym) ? rawSym : null);
      if (!sym) return null;
      return rawInst
        ? { type: /** @type {const} */ ('setSymbol'), symbol: sym, instrumentId: rawInst }
        : { type: /** @type {const} */ ('setSymbol'), symbol: sym };
    }
    case 'wickline:setTimeframe': {
      const tf = String(body.tf || '').trim();
      return SAFE_TF_RE.test(tf) ? { type: /** @type {const} */ ('setTimeframe'), tf } : null;
    }
    case 'wickline:setStyle':
    case 'wickline:setTheme': {
      const style = String(body.style || body.theme || '').trim().toLowerCase();
      if (style === 'obsidian' || style === 'classic') {
        return { type: /** @type {const} */ ('setStyle'), style: /** @type {'obsidian' | 'classic'} */ (style) };
      }
      if (style === 'dark' || style === 'light') {
        return { type: /** @type {const} */ ('setMode'), mode: /** @type {'dark' | 'light'} */ (style) };
      }
      return null;
    }
    case 'wickline:setMode': {
      const mode = String(body.mode || '').trim().toLowerCase();
      return (mode === 'dark' || mode === 'light')
        ? { type: /** @type {const} */ ('setMode'), mode: /** @type {'dark' | 'light'} */ (mode) }
        : null;
    }
    case 'wickline:setReplayTime': {
      if (body.time === null) return { type: /** @type {const} */ ('setReplayTime'), time: null };
      const parsedTime = parseChartTimeInput(body.time);
      if (parsedTime === null) return null;
      return { type: /** @type {const} */ ('setReplayTime'), time: parsedTime };
    }
    case 'wickline:addMarkers': {
      if (!Array.isArray(body.markers)) return null;
      if (body.markers.length > MAX_MARKERS) return null;
      const rawSource = typeof body.source === 'string' && SAFE_SOURCE_RE.test(body.source.trim())
        ? body.source.trim()
        : 'embed';
      /** @type {EmbedMarkerInput[]} */
      const markers = [];
      for (const item of body.markers) {
        const clean = sanitizeMarker(item);
        if (clean) markers.push(clean);
      }
      return { type: /** @type {const} */ ('addMarkers'), source: rawSource, markers };
    }
    case 'wickline:clearMarkers': {
      const source = typeof body.source === 'string' && SAFE_SOURCE_RE.test(body.source.trim())
        ? body.source.trim()
        : null;
      return { type: /** @type {const} */ ('clearMarkers'), source };
    }
    default:
      return null;
  }
}

/**
 * Installs origin- and event.source-validated postMessage listeners and emits outgoing embed events
 * strictly to the validated host origin (never '*').
 * @param {Object} [options]
 * @param {boolean} [options.embed]
 * @param {string[]} [options.allowedOrigins]
 * @param {(symbol: string, instrumentId?: string | null) => void} [options.onSymbol]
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
  let useEnvelopeReplies = false;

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

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [payload]
   * @param {{ requestId?: string | null, forceEnvelope?: boolean }} [meta]
   */
  const postEvent = (type, payload = {}, meta = {}) => {
    if (!embed || typeof window === 'undefined' || !window.parent || window.parent === window) return;
    if (!replyOrigin || !isOriginAllowed(replyOrigin, allowlist, ownOrigin)) return;
    const envelope = Boolean(meta.forceEnvelope || useEnvelopeReplies || meta.requestId);
    const out = envelope
      ? {
          version: BRIDGE_PROTOCOL_VERSION,
          ...(meta.requestId ? { requestId: meta.requestId } : {}),
          type,
          payload,
        }
      : { type, ...payload };
    try {
      window.parent.postMessage(out, replyOrigin);
    } catch {
      // Ignore cross-origin postMessage restrictions.
    }
  };

  /** @param {MessageEvent} ev */
  const onMessage = (ev) => {
    if (!isOriginAllowed(ev?.origin, allowlist, ownOrigin)) return;

    // Validate event.source strictly matches window.parent when embedded (rejects sibling iframes / popups / spoofed sources).
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
      if (!ev?.source || ev.source !== window.parent) return;
    }

    const rawData = ev?.data;
    if (!rawData || typeof rawData !== 'object') return;
    const rawType = typeof rawData.type === 'string' ? rawData.type : '';
    const isWicklineMsg = rawType.startsWith('wickline:');
    const unwrapped = unwrapMessage(rawData);

    // Enforce maximum message byte size BEFORE parsing payload arrays.
    const byteSize = estimateMessageBytes(rawData);
    if (byteSize > MAX_BRIDGE_MESSAGE_BYTES) {
      if (isWicklineMsg) {
        replyOrigin = ev.origin;
        postEvent(
          'wickline:error',
          { code: 'message_too_large', message: `Bridge message exceeds ${MAX_BRIDGE_MESSAGE_BYTES} bytes.` },
          { requestId: unwrapped.requestId, forceEnvelope: unwrapped.envelope },
        );
      }
      return;
    }

    if (unwrapped.error) {
      replyOrigin = ev.origin;
      postEvent('wickline:error', unwrapped.error, { requestId: unwrapped.requestId, forceEnvelope: true });
      return;
    }

    // Explicit marker count limit check with clear error code.
    if (rawType === 'wickline:addMarkers' && Array.isArray(unwrapped.body?.markers) && unwrapped.body.markers.length > MAX_MARKERS) {
      replyOrigin = ev.origin;
      postEvent(
        'wickline:error',
        { code: 'too_many_markers', message: `Marker count exceeds limit of ${MAX_MARKERS}.` },
        { requestId: unwrapped.requestId, forceEnvelope: unwrapped.envelope },
      );
      return;
    }

    const cmd = parseBridgeMessage(rawData);
    if (!cmd) {
      if (isWicklineMsg) {
        replyOrigin = ev.origin;
        postEvent(
          'wickline:error',
          { code: 'invalid_payload', message: `Invalid payload for ${rawType}` },
          { requestId: unwrapped.requestId, forceEnvelope: unwrapped.envelope },
        );
      }
      return;
    }

    replyOrigin = ev.origin;
    if (unwrapped.envelope) useEnvelopeReplies = true;

    try {
      if (cmd.type === 'hello') {
        postEvent(
          'wickline:ready',
          {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            maxMessageBytes: MAX_BRIDGE_MESSAGE_BYTES,
            maxMarkers: MAX_MARKERS,
            capabilities: ['setSymbol', 'setTimeframe', 'setReplayTime', 'addMarkers', 'clearMarkers', 'markerClicked'],
          },
          { requestId: unwrapped.requestId, forceEnvelope: true },
        );
      } else if (cmd.type === 'setSymbol') {
        onSymbol?.(cmd.symbol, cmd.instrumentId);
      } else if (cmd.type === 'setTimeframe') {
        onTimeframe?.(cmd.tf);
      } else if (cmd.type === 'setStyle') {
        onStyle?.(cmd.style);
      } else if (cmd.type === 'setMode') {
        onMode?.(cmd.mode);
      } else if (cmd.type === 'setReplayTime') {
        onReplayTime?.(cmd.time);
      } else if (cmd.type === 'addMarkers') {
        onAddMarkers?.(cmd.source, cmd.markers);
      } else if (cmd.type === 'clearMarkers') {
        onClearMarkers?.(cmd.source);
      }
    } catch (err) {
      postEvent(
        'wickline:error',
        { code: 'handler_error', message: err instanceof Error ? err.message : String(err) },
        { requestId: unwrapped.requestId, forceEnvelope: unwrapped.envelope },
      );
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('message', onMessage);
  }

  if (embed) postEvent('wickline:ready');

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
    notifySymbol: (symbol, tf) => postEvent('wickline:symbolChanged', { symbol, tf }),
    /** @param {EmbedMarkerInput} marker @param {string} symbol @param {string} tf */
    notifyMarkerClicked: (marker, symbol, tf) => postEvent('wickline:markerClicked', { marker, symbol, tf }),
    /** @param {boolean} active @param {number | null} time @param {string} symbol */
    notifyReplayChanged: (active, time, symbol) => postEvent('wickline:replayChanged', { active, time, symbol }),
    /** @param {string} code @param {string} message */
    notifyError: (code, message) => postEvent('wickline:error', { code, message }),
    destroy: () => {
      if (typeof window !== 'undefined') window.removeEventListener('message', onMessage);
    },
  };
}
