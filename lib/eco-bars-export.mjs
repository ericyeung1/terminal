import crypto from 'node:crypto';

/**
 * Canonical JSON per ECOSYSTEM_CONTRACTS.md §7 E1:
 * object keys sorted lexicographically at every level, no whitespace,
 * numbers and strings serialised as JavaScript JSON.stringify does.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalJson(value[k]));
  }
  return '{' + parts.join(',') + '}';
}

export function computeBarsDigest(bars) {
  const json = canonicalJson(bars);
  const hex = crypto.createHash('sha256').update(json, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

/**
 * Aggregate 1h/intraday CanonicalBars into 4h buckets per ECOSYSTEM_CONTRACTS.md §6.2:
 * - 24x7: UTC buckets starting 00:00, 04:00, 08:00, 12:00, 16:00, 20:00
 * - XNYS rth: 09:30-13:30 and 13:30-16:00 America/New_York (DST-aware)
 */
export function aggregate4hBars(bars, { calendar = '24x7', sessionScope = '24x7', exchangeTimezone = 'UTC' } = {}) {
  if (!Array.isArray(bars) || !bars.length) return [];
  const isNyRth = calendar === 'XNYS' && sessionScope === 'rth';
  const buckets = new Map();
  const nyFmt = isNyRth
    ? new Intl.DateTimeFormat('en-CA', {
        timeZone: exchangeTimezone || 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : null;

  for (const bar of bars) {
    const t = Date.parse(bar.openTime);
    if (!Number.isFinite(t)) continue;
    let bucketKey;
    if (isNyRth && nyFmt) {
      const parts = Object.fromEntries(nyFmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
      const mins = Number(parts.hour) * 60 + Number(parts.minute);
      const session = mins < 13 * 60 + 30 ? 'AM' : 'PM';
      bucketKey = `${parts.year}-${parts.month}-${parts.day}-${session}`;
    } else {
      const d = new Date(t);
      const h = Math.floor(d.getUTCHours() / 4) * 4;
      const bucketStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, 0, 0, 0);
      bucketKey = new Date(bucketStart).toISOString();
    }

    const existing = buckets.get(bucketKey);
    if (!existing) {
      buckets.set(bucketKey, { ...bar, interval: '4h' });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.closeTime = bar.closeTime;
      existing.volume = (existing.volume || 0) + (bar.volume || 0);
      if (bar.status === 'partial') existing.status = 'partial';
    }
  }
  return Array.from(buckets.values());
}
