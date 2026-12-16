// Pure TradingView-style US market session classification and shading run helpers.
// Zero DOM dependencies — unit-tested in test/market-sessions.test.mjs.

const ET_FORMATTER = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
  : null;

const ET_WD_FORMATTER = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' })
  : null;

// Cache UTC->ET offset (in minutes) per UTC hour bucket so drawing hundreds of bars is O(1).
const _etOffsetByHour = new Map();
let _lastSessionSec = -1;
let _lastSessionVal = 'rth';

/**
 * Returns minutes since midnight (0..1439) in America/New_York (DST-aware) for a Unix timestamp in seconds.
 */
export function usEasternMinutesOfDay(unixSec) {
  const t = Number(unixSec);
  if (!Number.isFinite(t)) return null;
  const hourBucket = Math.floor(t / 3600);
  let offsetMin = _etOffsetByHour.get(hourBucket);
  if (offsetMin === undefined) {
    if (ET_FORMATTER) {
      const d = new Date(hourBucket * 3600 * 1000);
      const parts = ET_FORMATTER.formatToParts(d);
      const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
      const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
      const etTotalMin = h * 60 + m;
      const utcTotalMin = (((hourBucket * 60) % 1440) + 1440) % 1440;
      let diff = etTotalMin - utcTotalMin;
      if (diff > 720) diff -= 1440;
      if (diff < -720) diff += 1440;
      offsetMin = diff;
    } else {
      offsetMin = -300;
    }
    if (_etOffsetByHour.size > 4096) _etOffsetByHour.clear();
    _etOffsetByHour.set(hourBucket, offsetMin);
  }
  const utcMin = Math.floor(t / 60);
  return (((utcMin + offsetMin) % 1440) + 1440) % 1440;
}

/**
 * Returns an integer day key (UTC-shifted to America/New_York, DST-aware) for a Unix timestamp in seconds.
 * Two timestamps on the same America/New_York calendar date return the exact same integer.
 */
export function usEasternDateKey(unixSec) {
  const t = Number(unixSec);
  if (!Number.isFinite(t)) return null;
  // Ensure hour-bucket offset is populated
  usEasternMinutesOfDay(t);
  const hourBucket = Math.floor(t / 3600);
  const offsetMin = _etOffsetByHour.get(hourBucket) ?? -300;
  return Math.floor((t + offsetMin * 60) / 86400);
}


/**
 * Classifies a Unix timestamp (seconds) into TradingView's four US equity sessions:
 *  - 'pre'       : 04:00 – 09:30 ET (Pre-market)
 *  - 'rth'       : 09:30 – 16:00 ET (Regular trading hours)
 *  - 'post'      : 16:00 – 20:00 ET (Post-market / After-hours)
 *  - 'overnight' : 20:00 – 04:00 ET (Overnight)
 */
export function classifyUsMarketSession(unixSec) {
  const mins = usEasternMinutesOfDay(unixSec);
  if (mins == null) return null;
  if (mins >= 570 && mins < 960) return 'rth';
  if (mins >= 240 && mins < 570) return 'pre';
  if (mins >= 960 && mins < 1200) return 'post';
  return 'overnight';
}

/**
 * Returns the current US market session ('pre' | 'rth' | 'post' | 'overnight' | 'closed') for a Date/ms timestamp.
 * Cached per exact second so hot tick loops are O(1) with zero lag across the 09:30:00 / 16:00:00 ET boundary.
 */
export function currentUsMarketSession(nowMs = Date.now()) {
  const sec = Math.floor(nowMs / 1000);
  if (sec === _lastSessionSec) return _lastSessionVal;
  const wd = ET_WD_FORMATTER ? ET_WD_FORMATTER.format(new Date(sec * 1000)) : '';
  const val = (wd === 'Sat' || wd === 'Sun') ? 'closed' : (classifyUsMarketSession(sec) || 'rth');
  _lastSessionSec = sec;
  _lastSessionVal = val;
  return val;
}

/**
 * Returns true strictly during US Regular Trading Hours (Mon–Fri, 09:30:00–15:59:59 ET).
 */
export function isUsRthNow(nowMs = Date.now()) {
  return currentUsMarketSession(nowMs) === 'rth';
}

/**
 * Returns true when a canonical symbol ("YAHOO:SPY", "MOOMOO:US.AAPL") follows the US equity
 * Pre / Regular / Post / Overnight session schedule (excludes crypto, FX, futures, indices, and non-US markets).
 */
export function isUsSessionSymbol(full) {
  const s = String(full || '').trim();
  if (!s) return false;
  const colon = s.indexOf(':');
  const src = colon === -1 ? 'YAHOO' : s.slice(0, colon).toUpperCase();
  const raw = (colon === -1 ? s : s.slice(colon + 1)).trim().toUpperCase();
  if (!raw) return false;
  if (src === 'MOOMOO') {
    if (/^(HK|SH|SZ|SG|JP|AU|CA)\./.test(raw)) return false;
    const clean = raw.replace(/^US\./, '');
    return !/[\^=]|-USD$/i.test(clean);
  }
  if (src === 'YAHOO' || src === 'TWELVE') {
    if (/[\^=]|-USD$/i.test(raw)) return false;
    // Exclude obvious non-US Yahoo exchange suffixes (e.g. 0700.HK, SAP.DE, 7203.T)
    if (/\.(HK|DE|PA|L|T|TO|AX|SI|SS|SZ|KS|TW|SW|AS|MI|MC|ST|OL|CO|HE|BR|LS|VI|NS|BO|SA|MX)$/i.test(raw)) return false;
    return true;
  }
  return false;
}

/**
 * TradingView-matched vertical background band colors for Pre / Post / Overnight sessions.
 * Regular Trading Hours ('rth') remains unshaded (null) so price action stands out cleanly.
 */
export function sessionBandColors(theme = 'dark') {
  if (theme === 'light') {
    return Object.freeze({
      pre: 'rgba(245, 158, 11, 0.12)',
      post: 'rgba(37, 99, 235, 0.095)',
      overnight: 'rgba(147, 51, 234, 0.11)',
      overnightBorder: 'rgba(147, 51, 234, 0.24)',
      divider: 'rgba(15, 23, 42, 0.11)',
    });
  }
  return Object.freeze({
    pre: 'rgba(255, 152, 0, 0.105)',
    post: 'rgba(41, 98, 255, 0.115)',
    overnight: 'rgba(156, 39, 176, 0.145)',
    overnightBorder: 'rgba(186, 104, 200, 0.26)',
    divider: 'rgba(148, 163, 184, 0.16)',
  });
}

/**
 * Groups visible bars [i0..i1] into contiguous shaded session runs ('pre' | 'post' | 'overnight'),
 * returns vertical divider indices where sessions transition, and identifies `overnightGaps`
 * where a feed without 24h overnight candles jumps directly from Post/RTH across the 20:00-04:00 ET
 * overnight window into next-day Pre/RTH.
 * Pass `tzOffset` (seconds) when `bar.time` is already shifted to exchange/local chart time.
 */
export function computeSessionRuns(bars, i0, i1, tzOffset = 0) {
  const runs = [];
  const dividers = [];
  const overnightGaps = [];
  if (!Array.isArray(bars) || !bars.length) return { runs, dividers, overnightGaps };
  const start = Math.max(0, Math.floor(i0));
  const end = Math.min(bars.length - 1, Math.ceil(i1));
  if (end < start) return { runs, dividers, overnightGaps };
  const shift = Number.isFinite(tzOffset) ? tzOffset : 0;

  let prevSess = null;
  let prevTime = null;
  let runSess = null;
  let runStart = -1;

  for (let i = start; i <= end; i++) {
    const t = bars[i]?.time;
    const utcT = typeof t === 'number' ? t - shift : null;
    const sess = utcT != null ? classifyUsMarketSession(utcT) : null;
    if (prevSess && sess && sess !== prevSess) {
      dividers.push(i);
      // Detect an overnight gap (no 20:00–04:00 ET candles between end of day and next morning)
      if (
        prevSess !== 'overnight' &&
        sess !== 'overnight' &&
        prevTime != null &&
        utcT != null &&
        utcT - prevTime >= 4 * 3600 &&
        (prevSess === 'post' || (prevSess === 'rth' && sess === 'pre'))
      ) {
        overnightGaps.push(i);
      }
    }
    prevSess = sess;
    if (utcT != null) prevTime = utcT;
    const shaded = sess && sess !== 'rth' ? sess : null;
    if (shaded !== runSess) {
      if (runSess) runs.push({ session: runSess, startIdx: runStart, endIdx: i - 1 });
      runSess = shaded;
      runStart = i;
    }
  }
  if (runSess) runs.push({ session: runSess, startIdx: runStart, endIdx: end });

  return { runs, dividers, overnightGaps };
}

/** TradingView-aligned horizontal price-line colors for Pre / Post / Overnight quotes. */
export const EXT_LINE_COLORS = Object.freeze({
  pre: '#FF9800',
  post: '#2962FF',
  overnight: '#A855F7',
});

/**
 * Resolves TradingView-aligned price line & right-axis label state for a chart.
 * - During US RTH, and always for Crypto, Non-US/24h symbols, or Replay:
 *   uses the series' native price line + last-value label (exact candle/HA close alignment).
 * - Outside US RTH on US equities when an extended-hours quote exists:
 *   hides the native price line/label and renders session-colored Pre/Post/Overnight line + bar-colored Close line.
 * - Outside US RTH on US equities with no extended-hours quote (e.g., weekend/holiday):
 *   falls back to the single native price line + last-value label to avoid duplicate axis badges.
 */
export function resolvePriceLineState({
  isUsEquity,
  isCrypto,
  isReplay,
  session,
  barColor,
  metaPrice,
  ext,
}) {
  if (isReplay || isCrypto || !isUsEquity) {
    return {
      priceLineVisible: true,
      priceLineColor: barColor,
      lastValueVisible: true,
      clearExt: !!isReplay,
      extLine: null,
      rthCloseLine: null,
    };
  }
  if (session === 'rth') {
    return {
      priceLineVisible: true,
      priceLineColor: barColor,
      lastValueVisible: true,
      clearExt: true,
      extLine: null,
      rthCloseLine: null,
    };
  }
  const hasExt = !!(ext && Number.isFinite(ext.price));
  if (!hasExt) {
    return {
      priceLineVisible: true,
      priceLineColor: barColor,
      lastValueVisible: true,
      clearExt: false,
      extLine: null,
      rthCloseLine: null,
    };
  }
  const key = ext.session === 0 ? 'pre'
    : ext.session === 2 ? 'post'
    : ext.session === 3 ? 'overnight'
    : (session === 'pre' || session === 'post' || session === 'overnight' ? session : 'post');
  const extColor = EXT_LINE_COLORS[key] || EXT_LINE_COLORS.post;
  return {
    priceLineVisible: false,
    priceLineColor: barColor,
    lastValueVisible: false,
    clearExt: false,
    extLine: {
      price: ext.price,
      color: extColor,
      axisLabelColor: extColor,
      axisLabelTextColor: '#FFFFFF',
      key,
    },
    rthCloseLine: Number.isFinite(metaPrice)
      ? {
          price: metaPrice,
          color: barColor,
          axisLabelColor: barColor,
          axisLabelTextColor: '#FFFFFF',
          title: 'Close',
        }
      : null,
  };
}

/** Display metadata for the TradingView-style chart title session badge. */
export function sessionBadgeMeta(session) {
  switch (session) {
    case 'pre':
      return { id: 'pre', label: 'Pre-market', short: 'Pre', tone: 'pre' };
    case 'post':
      return { id: 'post', label: 'Post-market', short: 'Post', tone: 'post' };
    case 'overnight':
      return { id: 'overnight', label: 'Overnight', short: 'Night', tone: 'overnight' };
    case 'closed':
      return { id: 'closed', label: 'Market closed', short: 'Closed', tone: 'closed' };
    default:
      return { id: 'rth', label: 'Market open', short: 'Open', tone: 'rth' };
  }
}
