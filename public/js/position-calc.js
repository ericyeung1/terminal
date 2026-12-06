// Pure position-sizing calculator, default settings persistence, and on-chart label formatting
// for Long and Short position drawings.

export const POSITION_DEFAULTS_KEY = 'wickline.positionDefaults';

export const DEFAULT_POSITION_SETTINGS = Object.freeze({
  accountSize: 10000,
  riskPct: 1,
  tpMode: 'rr',
  tpRr: 2,
  tpPct: 2,
});

function finiteOr(v, fallback) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

/** Normalizes position sizing settings to safe, finite numbers and valid TP mode ('rr' | 'pct'). */
export function sanitizePositionSettings(raw, fallback = DEFAULT_POSITION_SETTINGS) {
  const fb = fallback || DEFAULT_POSITION_SETTINGS;
  const accountSize = clamp(finiteOr(raw?.accountSize, fb.accountSize), 0, 1e12);
  const riskPct = clamp(finiteOr(raw?.riskPct, fb.riskPct), 0, 100);
  const tpMode = raw?.tpMode === 'pct' ? 'pct' : raw?.tpMode === 'rr' ? 'rr' : (fb.tpMode === 'pct' ? 'pct' : 'rr');
  const tpRr = clamp(finiteOr(raw?.tpRr, fb.tpRr ?? 2), 0, 1000);
  const tpPct = clamp(finiteOr(raw?.tpPct, fb.tpPct ?? 2), 0, 10000);
  return { accountSize, riskPct, tpMode, tpRr, tpPct };
}

function getStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Loads saved user defaults for new Long/Short position drafts. */
export function loadPositionDefaults(storage) {
  const st = getStorage(storage);
  if (!st) return { ...DEFAULT_POSITION_SETTINGS };
  try {
    const raw = st.getItem(POSITION_DEFAULTS_KEY);
    if (!raw) return { ...DEFAULT_POSITION_SETTINGS };
    return sanitizePositionSettings(JSON.parse(raw), DEFAULT_POSITION_SETTINGS);
  } catch {
    return { ...DEFAULT_POSITION_SETTINGS };
  }
}

/** Saves user defaults for future Long/Short position drafts. */
export function savePositionDefaults(settings, storage) {
  const clean = sanitizePositionSettings(settings, DEFAULT_POSITION_SETTINGS);
  const st = getStorage(storage);
  if (st) {
    try {
      st.setItem(POSITION_DEFAULTS_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage quota or restricted context errors.
    }
  }
  return clean;
}

/**
 * Computes a Take Profit price from entry and default TP %.
 * Returns null if entry <= 0, tpPct <= 0, or a short target would be <= 0.
 */
export function calcTargetPrice(entry, tpPct, side = 'long') {
  const e = Number(entry);
  const pct = Number(tpPct);
  if (!Number.isFinite(e) || e <= 0 || !Number.isFinite(pct) || pct <= 0) return null;
  const mult = side === 'short' ? 1 - pct / 100 : 1 + pct / 100;
  if (mult <= 0) return null;
  return e * mult;
}

/**
 * Computes a Take Profit price from entry, stop, and desired Risk:Reward multiple (e.g. 2 => 2R).
 * Returns null if prices are invalid, stop distance is 0, tpRr <= 0, or a short target would be <= 0.
 */
export function calcTargetPriceByRr(entry, stop, tpRr, side = 'long') {
  const e = Number(entry);
  const s = Number(stop);
  const rr = Number(tpRr);
  if (!Number.isFinite(e) || e <= 0 || !Number.isFinite(s) || !Number.isFinite(rr) || rr <= 0) return null;
  const stopDist = Math.abs(e - s);
  if (stopDist <= 0) return null;
  const target = side === 'short' ? e - stopDist * rr : e + stopDist * rr;
  if (!Number.isFinite(target) || target <= 0) return null;
  return target;
}

/**
 * Computes suggested position size (qty), notional position value, max risk amount,
 * estimated TP profit, SL loss, and risk/reward ratio.
 */
export function calcPositionMetrics({ side = 'long', entry, target, stop, accountSize, riskPct }) {
  const isLong = side !== 'short';
  const e = Number(entry);
  const t = Number(target);
  const s = Number(stop);
  const acc = Number(accountSize);
  const rPct = Number(riskPct);

  const validPrices = Number.isFinite(e) && e > 0 && Number.isFinite(t) && Number.isFinite(s);
  const stopDist = validPrices ? Math.abs(e - s) : 0;
  const targetDist = validPrices ? Math.abs(t - e) : 0;
  const riskAmount = Number.isFinite(acc) && acc > 0 && Number.isFinite(rPct) && rPct > 0
    ? acc * (rPct / 100)
    : 0;

  const qty = stopDist > 0 && riskAmount > 0 ? riskAmount / stopDist : 0;
  const positionValue = qty > 0 && validPrices ? qty * e : 0;

  const tpDelta = validPrices ? (isLong ? t - e : e - t) : 0;
  const slDelta = validPrices ? (isLong ? s - e : e - s) : 0;
  const tpProfit = qty * tpDelta;
  const slLoss = qty * slDelta;
  const tpPct = validPrices ? (tpDelta / e) * 100 : 0;
  const slPct = validPrices ? (slDelta / e) * 100 : 0;
  const rr = stopDist > 0 ? targetDist / stopDist : 0;
  const signedRr = stopDist > 0 ? tpDelta / stopDist : 0;

  return {
    valid: qty > 0,
    qty,
    positionValue,
    riskAmount,
    tpProfit,
    slLoss,
    rr,
    signedRr,
    tpPct,
    slPct,
    stopDist,
    targetDist,
  };
}

/** Formats suggested quantity/shares/units cleanly across equities and high-priced crypto. */
export function formatQty(qty) {
  if (!Number.isFinite(qty) || qty <= 0) return '—';
  let decimals = 2;
  if (qty >= 1000) decimals = 0;
  else if (qty >= 10) decimals = 2;
  else if (qty >= 1) decimals = 3;
  else if (qty >= 0.01) decimals = 4;
  else decimals = 6;
  const rounded = Number(qty.toFixed(decimals));
  return rounded.toLocaleString('en-US', { maximumFractionDigits: decimals });
}

/** Formats a USD currency value, optionally with leading +/- sign. */
export function formatMoney(amount, { signed = false } = {}) {
  if (!Number.isFinite(amount)) return '—';
  const sign = amount < 0 ? '-' : (signed && amount > 0 ? '+' : '');
  const abs = Math.abs(amount);
  const decimals = abs >= 10000 ? 0 : 2;
  const body = abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${sign}$${body}`;
}

export function formatPct(pct) {
  if (!Number.isFinite(pct)) return '0.00%';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

export function formatRr(rr) {
  if (!Number.isFinite(rr)) return '0.00R';
  return `${rr.toFixed(2)}R`;
}

/** Builds the three concise canvas pill texts for a Long/Short position drawing. */
export function formatPositionLabels({
  side = 'long',
  entry,
  target,
  stop,
  formatPrice = (v) => String(v),
  pos,
  labels = {},
}) {
  const cfg = sanitizePositionSettings(pos, DEFAULT_POSITION_SETTINGS);
  const metrics = calcPositionMetrics({
    side,
    entry,
    target,
    stop,
    accountSize: cfg.accountSize,
    riskPct: cfg.riskPct,
  });

  const stopLabel = labels.stopLabel || 'Stop';
  const sideLabel = labels.sideLabel || (side === 'short' ? 'Short' : 'Long');

  const tPct = entry ? ((target - entry) / entry) * 100 : 0;
  const sPct = entry ? ((stop - entry) / entry) * 100 : 0;

  const tpRrTag = formatRr(metrics.signedRr);
  const targetBase = `TP ${tpRrTag} · ${formatPrice(target)} (${formatPct(tPct)})`;
  const stopBase = `${stopLabel} ${formatPrice(stop)} (${formatPct(sPct)})`;
  const centerBase = `${sideLabel} · R:R ${metrics.rr.toFixed(2)}`;

  if (!metrics.valid) {
    return { targetText: targetBase, centerText: centerBase, stopText: stopBase, metrics };
  }

  const riskPctStr = Number(cfg.riskPct.toFixed(2));
  return {
    targetText: `${targetBase} · ${formatMoney(metrics.tpProfit, { signed: true })}`,
    centerText: `${sideLabel} · Qty ${formatQty(metrics.qty)} · ${formatMoney(metrics.positionValue)}`,
    stopText: `${stopBase} · ${formatMoney(metrics.slLoss, { signed: true })} (${riskPctStr}%)`,
    metrics,
  };
}
