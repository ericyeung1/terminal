// Pure Watchlist layout, responsive column resolution, magnetic splitter snapping,
// filtering, section counting, and within-section sorting.
// Zero DOM dependencies — unit-tested in test/watchlist-layout.test.mjs.

import { isSection, sectionName, sectionOf } from './watchlist.js';

export const WL_LIMITS = Object.freeze({
  collapse: 140,
  min: 184,
  max: 520,
  defaultWidth: 204,
});

export const WL_PRESETS = Object.freeze([
  Object.freeze({ id: 'compact', label: 'Compact', width: 188 }),
  Object.freeze({ id: 'standard', label: 'Standard', width: 204 }),
  Object.freeze({ id: 'wide', label: 'Wide', width: 314 }),
  Object.freeze({ id: 'full', label: 'Full', width: 362 }),
]);

export const DEFAULT_COL_WIDTHS = Object.freeze({
  sym: 66,
  symCompact: 54,
  last: 58,
  chg: 46,
  ext: 56,
  extChg: 46,
  vol: 44,
  act: 12,
});

export const COL_WIDTH_LIMITS = Object.freeze({
  sym: Object.freeze([48, 140]),
  last: Object.freeze([48, 100]),
  chg: Object.freeze([40, 80]),
  ext: Object.freeze([48, 100]),
  extChg: Object.freeze([40, 80]),
  vol: Object.freeze([38, 86]),
});

export const DEFAULT_WL_PREFS = Object.freeze({
  mode: 'auto', // 'auto' | 'manual'
  density: 'default', // 'default' | 'compact'
  inlineExt: true,
  cols: Object.freeze({
    last: true,
    chg: true,
    ext: false,
    extChg: false,
    vol: false,
  }),
  colWidths: Object.freeze({}),
});

/** Classifies a Watchlist width (px) into one of four progressive tiers. */
export function widthTier(width) {
  const w = Number.isFinite(width) ? width : WL_LIMITS.defaultWidth;
  if (w < 198) return 'compact';
  if (w < 300) return 'standard';
  if (w < 356) return 'wide';
  return 'full';
}

/** Clamps a user-adjusted fixed pixel width for a specific Watchlist column. */
export function clampColWidth(col, px) {
  const bounds = COL_WIDTH_LIMITS[col];
  const fallback = DEFAULT_COL_WIDTHS[col] ?? 56;
  const n = Number(px);
  if (!bounds || !Number.isFinite(n)) return fallback;
  return Math.max(bounds[0], Math.min(bounds[1], Math.round(n)));
}

/** Resolves effective fixed pixel widths for each column key. */
export function effectiveColWidths(resolved, customWidths = {}) {
  const compact = Boolean(resolved?.compactTicker);
  const w = (col, def) => (
    customWidths && Number.isFinite(Number(customWidths[col]))
      ? clampColWidth(col, customWidths[col])
      : def
  );
  return {
    sym: w('sym', compact ? DEFAULT_COL_WIDTHS.symCompact : DEFAULT_COL_WIDTHS.sym),
    last: w('last', compact ? 56 : DEFAULT_COL_WIDTHS.last),
    chg: w('chg', compact ? 44 : DEFAULT_COL_WIDTHS.chg),
    ext: w('ext', DEFAULT_COL_WIDTHS.ext),
    extChg: w('extChg', DEFAULT_COL_WIDTHS.extChg),
    vol: w('vol', DEFAULT_COL_WIDTHS.vol),
    act: DEFAULT_COL_WIDTHS.act,
  };
}

/**
 * Builds strict fixed pixel CSS grid tracks for every visible column so spacing
 * stays locked and never stretches into wide gaps between Symbol and Last.
 */
export function buildGridTracks(resolved, customWidths = {}) {
  const cw = effectiveColWidths(resolved, customWidths);
  const tracks = [`${cw.sym}px`];
  if (resolved?.last) tracks.push(`${cw.last}px`);
  if (resolved?.chg) tracks.push(`${cw.chg}px`);
  if (resolved?.ext) tracks.push(`${cw.ext}px`);
  if (resolved?.extChg) tracks.push(`${cw.extChg}px`);
  if (resolved?.vol) tracks.push(`${cw.vol}px`);
  tracks.push(`${cw.act}px`);
  return tracks;
}

/** Total panel width (px) needed to fit the resolved fixed columns + gaps + padding cleanly. */
export function totalFixedWidth(resolved, customWidths = {}) {
  const tracks = buildGridTracks(resolved, customWidths);
  const sum = tracks.reduce((acc, t) => acc + parseInt(t, 10), 0);
  const gap = 4;
  const pad = 10;
  return sum + Math.max(0, tracks.length - 1) * gap + pad;
}

/** Human-readable tier name for tooltips and badges. */
export function tierLabel(tier) {
  switch (tier) {
    case 'compact': return 'Compact';
    case 'standard': return 'Standard';
    case 'wide': return 'Wide';
    case 'full': return 'Full';
    default: return 'Standard';
  }
}

/**
 * Applies clamping, drag-to-collapse detection, and magnetic snapping to preset widths.
 * Returns { width, collapsed, preset, tier }.
 */
export function snapWidth(rawWidth, { snapRadius = 14 } = {}) {
  const w = Number(rawWidth);
  if (!Number.isFinite(w)) {
    return {
      width: WL_LIMITS.defaultWidth,
      collapsed: false,
      preset: 'standard',
      tier: 'standard',
    };
  }
  if (w < WL_LIMITS.collapse) {
    return {
      width: WL_LIMITS.min,
      collapsed: true,
      preset: null,
      tier: 'compact',
    };
  }
  const clamped = Math.max(WL_LIMITS.min, Math.min(WL_LIMITS.max, Math.round(w)));
  for (const p of WL_PRESETS) {
    if (Math.abs(clamped - p.width) <= snapRadius) {
      return {
        width: p.width,
        collapsed: false,
        preset: p.id,
        tier: widthTier(p.width),
      };
    }
  }
  return {
    width: clamped,
    collapsed: false,
    preset: null,
    tier: widthTier(clamped),
  };
}

/** Normalizes persisted preferences safely onto defaults. */
export function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const colsSrc = src.cols && typeof src.cols === 'object' ? src.cols : src;
  const cols = {
    last: colsSrc.last !== undefined ? Boolean(colsSrc.last) : true,
    chg: colsSrc.chg !== undefined ? Boolean(colsSrc.chg) : true,
    ext: Boolean(colsSrc.ext),
    extChg: Boolean(colsSrc.extChg),
    vol: Boolean(colsSrc.vol),
  };
  const colWidths = {};
  if (src.colWidths && typeof src.colWidths === 'object') {
    for (const k of Object.keys(COL_WIDTH_LIMITS)) {
      if (src.colWidths[k] != null && Number.isFinite(Number(src.colWidths[k]))) {
        colWidths[k] = clampColWidth(k, src.colWidths[k]);
      }
    }
  }
  return {
    mode: src.mode === 'manual' ? 'manual' : 'auto',
    density: src.density === 'compact' || src.density === 'card' ? src.density : 'default',
    inlineExt: src.inlineExt !== undefined ? Boolean(src.inlineExt) : true,
    cols,
    colWidths,
  };
}

/**
 * Resolves the effective visible columns and presentation flags for a given panel width and prefs.
 */
export function resolveColumns(width, rawPrefs = DEFAULT_WL_PREFS) {
  const prefs = normalizePrefs(rawPrefs);
  const tier = widthTier(width);
  let cols;
  if (prefs.mode === 'auto') {
    if (tier === 'compact' || tier === 'standard') {
      cols = { last: true, chg: true, ext: false, extChg: false, vol: false };
    } else if (tier === 'wide') {
      cols = { last: true, chg: true, ext: true, extChg: true, vol: false };
    } else {
      cols = { last: true, chg: true, ext: true, extChg: true, vol: true };
    }
  } else {
    cols = { ...prefs.cols };
  }
  // Phones (<= 640px) hide the separate Ext/Ext%/Vol columns in CSS, so Ext is shown inline
  // under Last and Chg% instead.
  const isPhone = typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 640px)').matches;
  if (isPhone) cols = { ...cols, ext: false, extChg: false, vol: false };
  const showInlineExt = Boolean(
    prefs.inlineExt
    && !cols.ext
    && !cols.extChg
    && cols.last
    && (tier !== 'compact' || isPhone)
    && prefs.density !== 'compact',
  );
  return {
    ...cols,
    tier,
    mode: prefs.mode,
    density: prefs.density,
    compactTicker: tier === 'compact',
    showInlineExt,
  };
}

/** Minimum comfortable width (px) needed for a manual column combination. */
export function minWidthForColumns(cols, customWidths = {}) {
  const total = totalFixedWidth({ ...cols, compactTicker: false }, customWidths);
  return Math.max(WL_LIMITS.min, Math.min(WL_LIMITS.max, total));
}

/** Cycles column sort state: numeric cols go desc -> asc -> off; symbol goes asc -> desc -> off. */
export function nextSortState(current, col) {
  const cur = current && current.col ? current : { col: null, dir: null };
  const firstDir = col === 'sym' ? 'asc' : 'desc';
  const secondDir = firstDir === 'asc' ? 'desc' : 'asc';
  if (cur.col !== col) return { col, dir: firstDir };
  if (cur.dir === firstDir) return { col, dir: secondDir };
  return { col: null, dir: null };
}

/** Counts how many symbols belong to each section name. */
export function countSectionSymbols(items) {
  const counts = new Map();
  let activeSec = null;
  for (const it of items) {
    if (it.section != null) {
      activeSec = it.section;
      counts.set(activeSec, 0);
    } else if (activeSec != null) {
      counts.set(activeSec, (counts.get(activeSec) || 0) + 1);
    }
  }
  return counts;
}

/**
 * Filters Watchlist items by query while keeping section headers only when they have matches.
 * Preserves original indices on returned items via `origIndex` so drag/remove stay accurate.
 */
export function filterWatchlistItems(items, query, getMeta = () => ({})) {
  const q = String(query ?? '').trim().toLowerCase();
  const indexed = items.map((it, idx) => ({ ...it, origIndex: it.origIndex ?? idx }));
  if (!q) return indexed;

  const out = [];
  let pendingSec = null;
  let secHasMatch = false;

  const flushPending = () => {
    pendingSec = null;
    secHasMatch = false;
  };

  for (const it of indexed) {
    if (it.section != null) {
      flushPending();
      pendingSec = { ...it, collapsed: false }; // expand matching sections while filtering
      continue;
    }
    const meta = getMeta(it) || {};
    const hay = `${it.full || ''} ${meta.ticker || ''} ${meta.name || ''} ${meta.source || ''}`.toLowerCase();
    if (hay.includes(q)) {
      if (pendingSec && !secHasMatch) {
        out.push(pendingSec);
        secHasMatch = true;
      }
      out.push(it);
    }
  }
  return out;
}

function numericField(quote, col) {
  if (!quote) return null;
  let v = null;
  if (col === 'last') v = quote.price;
  else if (col === 'chg') v = quote.change;
  else if (col === 'ext') v = quote.extPrice;
  else if (col === 'extChg') v = quote.extChange;
  else if (col === 'vol') v = quote.volume;
  return Number.isFinite(v) ? v : null;
}

/**
 * Sorts Watchlist symbols WITHIN each section (and leading ungrouped block)
 * without moving section headers or mixing symbols across sections.
 */
export function sortWatchlistItems(items, quotesMap, sortState, getTicker = (full) => full) {
  if (!sortState || !sortState.col || !sortState.dir) return items;
  const { col, dir } = sortState;
  const mul = dir === 'asc' ? 1 : -1;

  const cmp = (a, b) => {
    if (col === 'sym') {
      const ta = String(getTicker(a.full) || a.full || '').toUpperCase();
      const tb = String(getTicker(b.full) || b.full || '').toUpperCase();
      return ta.localeCompare(tb) * mul;
    }
    const va = numericField(quotesMap?.get(a.full), col);
    const vb = numericField(quotesMap?.get(b.full), col);
    if (va === null && vb === null) return 0;
    if (va === null) return 1; // missing values always at the bottom
    if (vb === null) return -1;
    if (va === vb) return 0;
    return (va - vb) * mul;
  };

  const out = [];
  let bucket = [];
  const flushBucket = () => {
    if (bucket.length) {
      bucket.sort(cmp);
      out.push(...bucket);
      bucket = [];
    }
  };
  for (const it of items) {
    if (it.section != null) {
      flushBucket();
      out.push(it);
    } else {
      bucket.push(it);
    }
  }
  flushBucket();
  return out;
}

/**
 * Inserts a symbol at the end of a named section in the raw watchlist array
 * (right before the next section heading, or at the end if it is the last section).
 * If the symbol already exists in the list, moves it into that section without duplicating.
 */
export function insertIntoSection(list, full, targetSection) {
  if (!full) return list;
  const without = list.filter((e) => e !== full);
  if (!targetSection) return [...without, full];
  const heading = sectionOf(targetSection);
  const start = without.indexOf(heading);
  if (start === -1) return [...without, full];
  let end = start + 1;
  while (end < without.length && !isSection(without[end])) end++;
  return [...without.slice(0, end), full, ...without.slice(end)];
}
