// @ts-check
// Single time-conversion adapter for Wickline Terminal & cross-platform chart bridge.
// Policy:
// - Stored/wire instants use RFC3339 UTC strings (ending with 'Z' or '+00:00').
// - Chart bridge & Lightweight Charts explicitly use integer Unix epoch SECONDS.
// - Passing epoch milliseconds where seconds are expected is explicitly REJECTED.

const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/;
// Threshold separating Unix seconds (e.g. 1.7e9 in 2026; 1e11 is year 5138) from Unix milliseconds (~1.7e12).
export const MS_THRESHOLD = 1e11;

/**
 * Validates that a numeric value is in Unix epoch SECONDS (positive integer/finite)
 * and explicitly rejects Unix milliseconds (>= 1e11).
 * @param {unknown} value
 * @returns {number}
 */
export function assertEpochSeconds(value) {
  const n = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value.trim())
    : typeof value === 'number'
      ? value
      : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError('Expected positive Unix epoch seconds.');
  }
  if (n >= MS_THRESHOLD) {
    throw new RangeError(`Expected Unix epoch seconds, received milliseconds (${n}).`);
  }
  return Math.floor(n);
}

/**
 * Converts a strict RFC3339 UTC timestamp string to integer Unix epoch SECONDS.
 * Rejects local/offset timestamps (e.g. '-05:00') so UTC invariants cannot silently drift.
 * @param {string} iso
 * @returns {number}
 */
export function rfc3339ToEpochSeconds(iso) {
  if (typeof iso !== 'string') {
    throw new TypeError('Expected RFC3339 UTC string.');
  }
  const trimmed = iso.trim();
  if (!RFC3339_UTC_RE.test(trimmed)) {
    throw new RangeError(`Invalid RFC3339 UTC timestamp: "${trimmed}".`);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`Unparseable RFC3339 UTC timestamp: "${trimmed}".`);
  }
  return Math.floor(ms / 1000);
}

/**
 * Explicit adapter converting Unix epoch MILLISECONDS (>= 1e11) to integer Unix epoch SECONDS.
 * Rejects values that look like seconds (< 1e11) to catch unit mix-ups early.
 * @param {number} ms
 * @returns {number}
 */
export function epochMsToEpochSeconds(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MS_THRESHOLD) {
    throw new RangeError(`Expected Unix epoch milliseconds (>= ${MS_THRESHOLD}), received ${ms}.`);
  }
  return Math.floor(ms / 1000);
}

/**
 * Formats integer Unix epoch SECONDS as a canonical RFC3339 UTC timestamp string.
 * @param {number} sec
 * @returns {string}
 */
export function epochSecondsToRfc3339(sec) {
  const valid = assertEpochSeconds(sec);
  return new Date(valid * 1000).toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * Parses a chart/replay/link time input into integer Unix epoch SECONDS.
 * Accepts either:
 *   - Strict RFC3339 UTC string (e.g. '2026-03-08T14:30:00Z'), OR
 *   - Unix epoch seconds (number or digit string < 1e11).
 * Explicitly returns null for raw milliseconds (>= 1e11) or invalid inputs.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseChartTimeInput(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (RFC3339_UTC_RE.test(trimmed)) {
      try {
        return rfc3339ToEpochSeconds(trimmed);
      } catch {
        return null;
      }
    }
    if (/^\d{1,15}$/.test(trimmed)) {
      try {
        return assertEpochSeconds(Number(trimmed));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof value === 'number') {
    try {
      return assertEpochSeconds(value);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Formats a Unix epoch SECONDS instant in an IANA exchange timezone ('YYYY-MM-DD HH:MM'),
 * handling DST spring-forward and fall-back transitions accurately via Intl.DateTimeFormat.
 * @param {number} epochSec
 * @param {string} [ianaTimezone]
 * @returns {string}
 */
export function formatInExchangeTimezone(epochSec, ianaTimezone = 'UTC') {
  const sec = assertEpochSeconds(epochSec);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ianaTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(sec * 1000));
  /** @type {Record<string, string>} */
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}
