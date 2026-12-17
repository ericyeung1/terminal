
function _emitReplayClock(replay) {
  const raw = replay ? (replay._lastBarTime ?? replay.all?.[replay.idx]?.t ?? replay.all?.[replay.idx]?.time ?? replay.clock ?? 0) : 0;
  const clock = typeof raw === 'number' ? raw
    : (typeof raw === 'string' ? Math.floor(Date.parse(raw) / 1000)
    : (raw && typeof raw === 'object' && raw.year ? Math.floor(Date.UTC(raw.year, raw.month - 1, raw.day) / 1000) : 0));
  if (window.__wicklineReplayClock === clock) return;
  window.__wicklineReplayClock = clock;
  window.dispatchEvent(new CustomEvent('wickline-replay-change', { detail: { clock } }));
}
// One chart cell: its own symbol, timeframe, data feed, indicators (built-in and scripts),
// compare symbols, drawings, alerts lines and legend. The app shell creates one per layout cell.
// Bar replay also lives here: the chart shows history up to a chosen candle and steps forward.

import * as LWC from '../vendor/lightweight-charts.mjs';
window.__LWC = LWC;
import { createFeed, tfById, parseSymbol, displayTicker, isCryptoSymbol, sourceName, extendedHours } from './datafeed.js';
import { apiUrl } from './env.js';
import { computeSessionRuns, sessionBandColors, currentUsMarketSession, isUsRthNow, sessionBadgeMeta, isUsSessionSymbol, resolvePriceLineState } from './market-sessions.js';
import { logoSymbolFor, fallbackBadgeFor, fallbackNameFor } from './watchlist-icons.js';
import { tfIdOf } from './timeframes.js';
import { INDICATORS, PALETTE, UP, DOWN, defaultParams, indicatorLabel, optionLabel, heikinAshi, heikinAshiAt } from './indicators.js';
import { DrawingLayer, DRAW_COLORS, SYMBOL_SIZE, TOOLS, isSymbol } from './drawings.js';
import { ShiftDragMeasure } from './shift-measure.js';
import { PriceAxisActions } from './price-axis-actions.js';
import { alertLineStyle, alertAtCoordinate, ALERT_LINE_ID_PREFIX } from './alert-line-style.js';
import { applyEntryVisibility, isHidden, setHiddenFlag, syncMarkers } from './entry-visibility.js';
import { closeFibPanel, fibPanelId, openFibPanel } from './fib-panel.js';
import { closePointEditor, editablePoints, openPointEditor, pointEditorId, refreshPointEditor } from './point-editor.js';
import { calcPositionMetrics, formatQty, loadPositionDefaults, sanitizePositionSettings } from './position-calc.js';
import { STROKE_STYLES, STROKE_TOOLS, STROKE_WIDTH, clampWidth, strokeOf } from './stroke.js';
import { BandFill, Countdown, TradeLines, VolumeProfilePrimitive, EventMarkersPrimitive } from './primitives.js';
import { engine, scriptStore } from './scripts.js';
import { strategyNeedsBenchmark, strategyNeedsSmartMoney, benchmarkSymbolFor } from './strategy-spec.js';
import { authHeaders } from './session.js';
import { canRunCommunity } from './community.js';
import { LIMITS, coerceParam, coerceParams, safeColor } from './script-sanitize.js';
import { esc, formatNumber, formatVolume, uid, withAlpha, fixed, decimalComma, store } from './util.js';
import { t, lang, locale } from './i18n.js';
import { createTemplates, drawingStyleOf, stylePatch } from './templates.js';
import { savedListHtml, bindSavedList, openPopover, closePopover, popoverOpen } from './saved-list.js';
import { askConfirm } from './confirm-dialog.js';
import { startDownload, whenDownloaded, formatBytes } from './history.js';
import { barStartUtc, barEndUtc, sliceForClock, findCrosshairIndex } from './multi-replay.js';

const DAY = 86400;
const FLUSH_MS = 100;        // live redraws at most ~10 times per second per chart
const SCRIPT_MIN_MS = 250;   // user scripts re-run at most ~4 times per second on edits/replay
const SCRIPT_LIVE_MS = 1000; // intra-bar live tick throttle for script indicators
const STRATEGY_LIVE_MS = 2000; // intra-bar live tick throttle for full strategy backtests
const COMPARE_COLORS = ['#FF9800', '#E040FB', '#00BCD4', '#FFEB3B', '#4CAF50', '#F06292'];

export const CHART_TYPES = ['candles', 'hollow', 'heikin', 'bars', 'line', 'linemarkers', 'stepline', 'area', 'baseline', 'columns']
  .map((id) => [id, t(`chart.type.${id}`)]);

export const THEMES = {
  dark: {
    bg: '#0F1012', text: '#A9A49B', grid: 'rgba(36, 39, 43, 0.5)', border: '#24272B',
    crosshair: '#7A766F', label: '#2B2E33', separator: '#24272B', strong: '#D9D5CD', level: '#8E8A82',
  },
  light: {
    bg: '#FCFBF8', text: '#1E1B17', grid: 'rgba(36, 39, 43, 0.07)', border: '#E7E2D8',
    crosshair: '#9A948A', label: '#0F1012', separator: '#E7E2D8', strong: '#0F1012', level: '#9A948A',
  },
};

let currentTheme = 'dark';
const VIEWS = new Set();
let _sessionWatchTimer = null;
let _lastWatchedUsSession = null;

function _syncSessionWatcher() {
  if (VIEWS.size === 0) {
    if (_sessionWatchTimer) { clearInterval(_sessionWatchTimer); _sessionWatchTimer = null; }
    _lastWatchedUsSession = null;
    return;
  }
  if (_sessionWatchTimer) return;
  _lastWatchedUsSession = currentUsMarketSession();
  _sessionWatchTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    const sess = currentUsMarketSession();
    if (sess === _lastWatchedUsSession) return;
    _lastWatchedUsSession = sess;
    for (const v of VIEWS) {
      if (v.destroyed || !isUsSessionSymbol(v.state.symbol)) continue;
      v.syncSessionBadge();
      if (!v.replay) {
        v.applyExtLine();
        v.updateLegend(v.lastCrosshair);
      }
    }
  }, 1000);
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    for (const v of VIEWS) {
      if (!v.destroyed && v.dirtyFrom !== Infinity) v.flush();
    }
  });
}

/** Saved layouts, indicator templates and drawing templates (#43), shared with the app shell. */
export const templates = createTemplates(store);

// --- Drawing templates: the popover from the drawing toolbar's bookmark button ---------------
const drawTpl = { view: null, id: null, bound: false };

function renderDrawTemplates(anchor) {
  const d = drawTpl.view?.drawings.selected;
  if (!d) { closeDrawTemplates(); return; }
  const tool = TOOLS[d.type]?.label || '';
  const items = templates.list('drawing', d.type).map((e) => ({ id: e.id, name: e.name, swatch: safeColor(e.data.color, null) }));
  const hasDefault = !!templates.defaultStyle(d.type);
  const el = openPopover(anchor, `
    <div class="pop-title">${esc(t('tpl.drawTitle', { tool }))}</div>
    ${savedListHtml({ items, placeholder: t('tpl.drawName'), empty: t('tpl.drawEmpty') })}
    <div class="pop-section"></div>
    <p class="pop-note">${esc(t(hasDefault ? 'tpl.defaultOn' : 'tpl.defaultHint', { tool }))}</p>
    <div class="tpl-defaults">
      <button type="button" class="btn-ghost" data-tpl-default="set">${esc(t('tpl.setDefault'))}</button>
      ${hasDefault ? `<button type="button" class="btn-ghost" data-tpl-default="reset">${esc(t('tpl.resetDefault'))}</button>` : ''}
    </div>`, { owner: '[data-db="tpl"]', className: 'tpl-draw' });
  drawTpl.id = d.id;
  if (drawTpl.bound) return;
  drawTpl.bound = true;
  const refresh = () => { const b = drawTpl.view?.q('[data-db="tpl"]'); if (b) renderDrawTemplates(b); };
  const selected = () => drawTpl.view?.drawings.selected || null;
  bindSavedList(el, {
    onApply: (id) => {
      const e = templates.get('drawing', id);
      if (e && selected()) drawTpl.view.drawings.updateSelected(stylePatch(e.data));
      closeDrawTemplates();
    },
    onDelete: async (id) => {
      const e = templates.get('drawing', id);
      if (e && await askConfirm(t('tpl.confirmDelete', { name: e.name }))) { templates.remove('drawing', id); refresh(); }
    },
    onSave: async (name) => {
      const cur = selected();
      if (!cur) return;
      const old = templates.find('drawing', name, cur.type);
      if (old && !await askConfirm(t('tpl.confirmReplace', { name: old.name }), { ok: t('tpl.replace'), danger: false })) return;
      if (selected() !== cur) return; // deselected while asking
      templates.save('drawing', name, drawingStyleOf(cur), cur.type);
      refresh();
    },
  });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tpl-default]');
    const cur = selected();
    if (!b || !cur || !el.classList.contains('tpl-draw')) return;
    templates.setDefaultStyle(cur.type, b.dataset.tplDefault === 'set' ? drawingStyleOf(cur) : null);
    refresh();
  });
}

function closeDrawTemplates() {
  if (popoverOpen('tpl-draw')) closePopover();
  drawTpl.id = null;
}
// Test hook for the end-to-end tests (test/e2e.mjs), only when the page is opened with ?e2e.
if (typeof location !== "undefined" && new URLSearchParams(location.search).has("e2e")) window.__wickline = { views: () => [...VIEWS] };
export const currentThemeName = () => currentTheme;

let calendarCache = { at: 0, promise: null, data: null };
let showChartEvents = store.get('showEvents', true) !== false;

export function eventMarkersEnabled() { return showChartEvents; }

export function setEventMarkersEnabled(on) {
  showChartEvents = !!on;
  store.set('showEvents', showChartEvents);
  for (const v of VIEWS) {
    v.eventMarkers?.setHidden(!showChartEvents);
    if (showChartEvents) v.refreshEventMarkers();
    else v.hideEventTip?.();
  }
}

async function fetchCalendarCached() {
  if (calendarCache.data && Date.now() - calendarCache.at < 300_000) return calendarCache.data;
  if (calendarCache.promise) return calendarCache.promise;
  calendarCache.promise = fetch(apiUrl('api/calendar'), { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (d && typeof d === 'object') {
        calendarCache.data = d;
        calendarCache.at = Date.now();
      }
      calendarCache.promise = null;
      return calendarCache.data;
    })
    .catch(() => {
      calendarCache.promise = null;
      return calendarCache.data;
    });
  return calendarCache.promise;
}

function chartOptions(themeName) {
  const t = THEMES[themeName];
  return {
    layout: {
      background: { type: LWC.ColorType.Solid, color: t.bg },
      textColor: t.text,
      fontSize: 12,
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Ubuntu, sans-serif',
      panes: { separatorColor: t.separator, separatorHoverColor: alpha(CANDLES.accent, 0.3), enableResize: true },
    },
    grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
    crosshair: {
      mode: LWC.CrosshairMode.Normal,
      vertLine: { color: t.crosshair, labelBackgroundColor: t.label },
      horzLine: { color: t.crosshair, labelBackgroundColor: t.label },
    },
    rightPriceScale: { borderColor: t.border },
    timeScale: { borderColor: t.border },
  };
}

// Series colors of the current theme (see theme.js).
let CANDLES = { up: UP, down: DOWN, wickUp: UP, wickDown: DOWN, line: '#E5484D', accent: '#E5484D' };
const alpha = withAlpha;

/** Applies a full palette from theme.js: chart colors for a mode, plus candle and line colors. */
export function setChartPalette(mode, chart, candles) {
  currentTheme = mode === 'light' ? 'light' : 'dark';
  THEMES[currentTheme] = { ...THEMES[currentTheme], ...chart };
  const changed = JSON.stringify(candles) !== JSON.stringify(CANDLES);
  CANDLES = { ...candles };
  for (const v of VIEWS) v.restyle(changed);
}

// Re-run scripts on every chart when a script is saved or deleted.
scriptStore.onChange((id) => {
  for (const v of VIEWS) {
    for (const entry of v.live.values()) {
      if (entry.script && (id === null || entry.inst.scriptId === id)) { entry.sig = null; entry.halted = false; v.runScript(entry, true); }
    }
  }
});

export const defaultIndicators = () => [
  { id: uid(), type: 'volume', params: {} },
  { id: uid(), type: 'ema', params: { length: 21, source: 'close' }, colors: { ma: '#F2A33A' } },
  { id: uid(), type: 'rsi', params: { length: 14, source: 'close' } },
];

/** A saved indicator, checked: it comes from storage or a pop-out link, so nothing in it is trusted. */
function normalizeIndicator(i) {
  const colors = {};
  if (i.colors && typeof i.colors === 'object') {
    for (const [k, c] of Object.entries(i.colors)) if (/^[A-Za-z_][\w]{0,40}$/.test(k) && safeColor(c, null)) colors[k] = safeColor(c);
  }
  const out = { ...i, id: typeof i.id === 'string' && i.id ? i.id.slice(0, 64) : uid(), colors };
  setHiddenFlag(out, i.hidden === true); // hidden from the legend's eye button
  if (i.type === 'script') {
    // The script declares its settings when it runs (applyScriptResult coerces them then); keep plain values.
    const params = {};
    for (const [k, v] of Object.entries(i.params && typeof i.params === 'object' ? i.params : {})) {
      if (/^in\d{1,3}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string')) {
        params[k] = typeof v === 'string' ? v.slice(0, LIMITS.text) : v;
      }
    }
    out.scriptId = String(i.scriptId).slice(0, 64);
    out.params = params;
    if (out.strategy != null && typeof out.strategy !== 'object') delete out.strategy;
  } else {
    out.params = coerceParams(i.params, INDICATORS[i.type].params);
  }
  return out;
}

export function normalizeChartState(s = {}) {
  return {
    symbol: typeof s.symbol === 'string' && s.symbol ? s.symbol.slice(0, 100) : 'BINANCE:BTCUSDT',
    tf: tfIdOf(s.tf) || '1h', // any timeframe (timeframes.js); saved ids stay as they are
    chartType: CHART_TYPES.some(([k]) => k === s.chartType) ? s.chartType : 'candles',
    logScale: !!s.logScale,
    indicatorLegendCollapsed: s.indicatorLegendCollapsed === true,
    activeStrategy: typeof s.activeStrategy === 'string' && s.activeStrategy ? s.activeStrategy.slice(0, 64) : null, // the strategy shown on the chart
    indicators: (Array.isArray(s.indicators) ? s.indicators : defaultIndicators())
      .filter((i) => i && typeof i === 'object' && (i.type === 'script' ? (typeof i.scriptId === 'string' && i.scriptId) : Object.hasOwn(INDICATORS, i.type)))
      .map(normalizeIndicator),
    compares: Array.isArray(s.compares)
      ? s.compares.filter((c) => typeof c?.symbol === 'string' && c.symbol)
        .map((c) => ({ ...c, symbol: c.symbol.slice(0, 100), color: safeColor(c.color, COMPARE_COLORS[0]) }))
      : [],
  };
}

/** Deep copy of a chart state with fresh indicator ids (for new cells and pop-outs). */
export function cloneChartState(s, overrides = {}) {
  const copy = JSON.parse(JSON.stringify(s));
  const ids = new Map();
  copy.indicators = copy.indicators.map((i) => { const id = uid(); ids.set(i.id, id); return { ...i, id }; });
  if (copy.activeStrategy) copy.activeStrategy = ids.get(copy.activeStrategy) || null; // the same strategy, by its new id
  return { ...copy, ...overrides };
}

/** Charts ("symbol|timeframe") whose "a free Alpaca key gives years more" bar was closed: not again there until the app restarts. */
const alpacaHintClosed = new Set();

const ICON_GEAR = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.4 7.4 0 0 0-1.7-1L15 3h-4l-.3 2.9a7.4 7.4 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.4 7.4 0 0 0 1.7 1L11 21h4l.3-2.9a7.4 7.4 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" transform="translate(-1 0)"/></svg>';
const ICON_X = '<svg viewBox="0 0 24 24" width="14" height="14"><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>';
const ICON_CODE = '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M9 7l-5 5 5 5M15 7l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_MAX = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const ICON_POP = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7.5 5.5h3v13h-3zM13.5 5.5h3v13h-3z" fill="currentColor"/></svg>';
const ICON_STEP = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 5.5v13l9-6.5z" fill="currentColor"/><path d="M16.5 5.5h2.5v13h-2.5z" fill="currentColor"/></svg>';
const ICON_CUT = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v18" stroke="currentColor" stroke-width="1.8" stroke-dasharray="2.5 2.5"/><path d="M5 9l-2 3 2 3M19 9l2 3-2 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const REPLAY_SPEEDS = [[0.5, '0.5×'], [1, '1×'], [2, '2×'], [3, '3×'], [5, '5×'], [10, '10×']];
const ICON_TO_LATEST = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 7l5 5-5 5M12 7l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_BELL = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const EYE = '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>';
const eyeIcon = (extra = '') => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${EYE}${extra}</svg>`;
const ICON_EYE = eyeIcon();
const ICON_EYE_OFF = eyeIcon('<path d="M4 4l16 16"/>');
// One sample of each line style, for the buttons in the drawing's toolbar.
const STROKE_ICONS = {
  solid: '<path d="M3 12h18"/>',
  dashed: '<path d="M2.5 12h4M10 12h4M17.5 12h4"/>',
  dotted: '<path d="M3.5 12h.01M8.5 12h.01M13.5 12h.01M18.5 12h.01" stroke-width="3"/>',
};
const strokeIcon = (style) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">${STROKE_ICONS[style]}</svg>`;
const ICON_TEMPLATE = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_DUPLICATE = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><rect x="8" y="8" width="12" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
const ICON_LOCK = '<svg viewBox="0 0 24 24" width="16" height="16"><rect x="5" y="11" width="14" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 11V8a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const ICON_UNLOCK = '<svg viewBox="0 0 24 24" width="16" height="16"><rect x="5" y="11" width="14" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 11V8a4 4 0 0 1 7.5-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_LABELS = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 7V5h11v2M9.5 5v13M7.5 18h4M14 12h6M17 12v6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * A series' price format with p decimals. Lightweight Charts writes its scale with a dot, so where
 * the UI language writes a decimal comma (es, pt-BR) the scale and crosshair use one too.
 */
const priceFormatOf = (p) => (decimalComma
  ? { type: 'custom', minMove: 1 / 10 ** p, formatter: (v) => fixed(v, p) }
  : { type: 'price', precision: p, minMove: 1 / 10 ** p });

const sameBar = (a, b) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;

function plotColor(inst, plot) {
  return inst.colors?.[plot.key] || (plot.color === 'auto' ? PALETTE[0] : plot.color) || '#4FA3F7';
}

/** Turns a script run result into an indicator definition the chart understands. */
function scriptDef(res) {
  return {
    name: res.meta.name,
    short: res.meta.short || res.meta.name,
    overlay: res.meta.overlay,
    precision: res.meta.precision ?? undefined,
    script: true,
    strategy: !!res.meta.strategy,
    params: res.inputs.map((i) => ({
      key: i.key, label: i.title, def: i.def,
      type: i.type === 'number' ? undefined : i.type,
      options: i.options,
      min: i.min ?? -1e12, max: i.max ?? 1e12,
      step: i.step ?? (Number.isInteger(i.def) ? 1 : 0.01),
    })),
    plots: res.plots.map((p) => ({ key: p.key, title: p.title, color: p.color, colorsArr: p.colors, type: p.type, width: p.width })),
    levels: res.hlines.map((h) => h.price),
    levelColors: res.hlines.map((h) => h.color),
    fills: res.fills.map((f) => ({ ...f, consts: res.consts })),
  };
}

// ---------------------------------------------------------------------------
// Indicator settings popover (one shared element for all charts)
// ---------------------------------------------------------------------------

const settings = { el: null, view: null, id: null };

function initSettings() {
  if (settings.el) return;
  settings.el = document.getElementById('ind-settings');
  const onEdit = (e) => settings.view?.onSettingsInput(settings.id, e.target);
  settings.el.addEventListener('input', onEdit);
  settings.el.addEventListener('change', (e) => { if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') onEdit(e); });
  settings.el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') closeSettings();
    if (act === 'defaults') settings.view?.resetIndicator(settings.id);
  });
  document.addEventListener('mousedown', (e) => {
    if (!settings.el.hidden && !settings.el.contains(e.target) && !e.target.closest('[data-act="settings"]')) closeSettings();
  });
}

export function closeSettings() {
  if (settings.el) settings.el.hidden = true;
  settings.view = null;
  settings.id = null;
}

export const settingsOpen = () => !!settings.el && !settings.el.hidden;

// ---------------------------------------------------------------------------

class SessionShading {
  constructor(view) {
    this.view = view;
    this.chart = null;
    this._requestUpdate = null;
    this._paneView = {
      zOrder: () => 'bottom',
      renderer: () => ({
        draw: (target) => this.draw(target),
      }),
    };
  }
  attached({ chart, requestUpdate }) {
    this.chart = chart;
    this._requestUpdate = requestUpdate || null;
  }
  detached() {
    this.chart = null;
    this._requestUpdate = null;
  }
  updateAllViews() {
    this._requestUpdate?.();
  }
  paneViews() { return [this._paneView]; }
  draw(target) {
    const v = this.view;
    if (!this.chart || !v || v.tf?.daily || !extendedHours.on || !v.bars?.length || !isUsSessionSymbol(v.state.symbol)) return;
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range) return;
    const bars = v.bars;
    const i0 = Math.max(0, Math.floor(range.from) - 2);
    const i1 = Math.min(bars.length - 1, Math.ceil(range.to) + 2);
    if (i1 < i0) return;

    const palette = sessionBandColors(currentTheme === 'light' ? 'light' : 'dark');
    const tzOffset = v.meta?.tzOffset || 0;
    const cacheKey = `${bars.length}|${i0}|${i1}|${bars[i0]?.time}|${bars[i1]?.time}|${tzOffset}`;
    if (!this._cache || this._cacheKey !== cacheKey || this._cacheBars !== bars) {
      const res = computeSessionRuns(bars, i0, i1, tzOffset);
      this._cache = { ...res, gapSet: new Set(res.overnightGaps) };
      this._cacheKey = cacheKey;
      this._cacheBars = bars;
    }
    const { runs, dividers, overnightGaps, gapSet } = this._cache;
    const liveSess = currentUsMarketSession();
    const showTrailingOvernight = !v.replay && i1 === bars.length - 1 && liveSess === 'overnight';
    if (!runs.length && !dividers.length && !overnightGaps.length && !showTrailingOvernight) return;

    const barSpacing = ts.options().barSpacing || 8;
    const half = barSpacing / 2;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const h = mediaSize.height;
      const w = mediaSize.width;
      for (const run of runs) {
        const x1 = ts.logicalToCoordinate(run.startIdx);
        const x2 = ts.logicalToCoordinate(run.endIdx);
        if (x1 == null || x2 == null) continue;
        const left = Math.max(0, x1 - half);
        const right = Math.min(w, x2 + half);
        if (right <= left) continue;
        ctx.fillStyle = palette[run.session];
        ctx.fillRect(left, 0, right - left, h);
      }

      // When a feed has no 20:00-04:00 ET candles yet (e.g. Yahoo before Moomoo connects),
      // render the Overnight violet zone at each Post -> Pre transition so the full 4-session
      // TradingView layout is visible and ready for 24h Moomoo candles.
      if (overnightGaps.length) {
        const seamW = Math.max(10, Math.min(26, barSpacing * 1.8));
        const seamHalf = seamW / 2;
        ctx.save();
        for (const idx of overnightGaps) {
          const x = ts.logicalToCoordinate(idx);
          if (x == null) continue;
          const cx = x - half;
          const left = Math.max(0, cx - seamHalf);
          const right = Math.min(w, cx + seamHalf);
          if (right <= left) continue;
          ctx.fillStyle = palette.overnight;
          ctx.fillRect(left, 0, right - left, h);
          ctx.strokeStyle = palette.overnightBorder;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          const lpx = Math.round(left) + 0.5;
          const rpx = Math.round(right) + 0.5;
          if (lpx >= 0 && lpx <= w) {
            ctx.beginPath();
            ctx.moveTo(lpx, 0);
            ctx.lineTo(lpx, h);
            ctx.stroke();
          }
          if (rpx >= 0 && rpx <= w) {
            ctx.beginPath();
            ctx.moveTo(rpx, 0);
            ctx.lineTo(rpx, h);
            ctx.stroke();
          }
        }
        ctx.restore();
      }

      // Live Overnight session layout past the latest candle when currently in 20:00-04:00 ET
      if (showTrailingOvernight) {
        const xLast = ts.logicalToCoordinate(bars.length - 1);
        if (xLast != null) {
          const left = Math.max(0, xLast + half);
          const right = Math.min(w, left + Math.max(44, barSpacing * 6));
          if (right > left) {
            ctx.save();
            ctx.fillStyle = palette.overnight;
            ctx.fillRect(left, 0, right - left, h);
            ctx.strokeStyle = palette.overnightBorder;
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            const lpx = Math.round(left) + 0.5;
            if (lpx >= 0 && lpx <= w) {
              ctx.beginPath();
              ctx.moveTo(lpx, 0);
              ctx.lineTo(lpx, h);
              ctx.stroke();
            }
            ctx.restore();
          }
        }
      }

      if (dividers.length) {
        ctx.save();
        ctx.strokeStyle = palette.divider;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        for (const idx of dividers) {
          if (gapSet.has(idx)) continue;
          const x = ts.logicalToCoordinate(idx);
          if (x == null) continue;
          const px = Math.round(x - half) + 0.5;
          if (px < 0 || px > w) continue;
          ctx.beginPath();
          ctx.moveTo(px, 0);
          ctx.lineTo(px, h);
          ctx.stroke();
        }
        ctx.restore();
      }
    });
  }
}

export class ChartView {
  /**
   * hooks: onActivate, onChange, onStatus, onUpdate, onCrosshair, onToolChange, onMaximize,
   *        onPopout, onSearch, onEditScript, onCreateAlert, onEditAlertLine — called with (view, ...)
   */
  constructor(host, state, hooks = {}) {
    initSettings();
    this.state = normalizeChartState(state);
    this.hooks = hooks;

    this.el = document.createElement('div');
    this.el.className = 'cell';
    const legendId = `indicator-legend-${uid()}`;
    this.el.innerHTML = `
      <div class="chart-host"></div>
      <div class="legend">
        <div class="lg-title"><span class="lg-logo" aria-hidden="true"></span><span class="lg-name"></span><button type="button" class="lg-sess" hidden></button><span class="lg-meta"></span>
          <button class="lg-all" data-act="all-eye" hidden></button>
          <div class="qt" hidden>
            <button class="qt-sell" data-qt="sell" title="${t('chart.qtSellTitle')}"><small>${t('common.sell')}</small><b class="qt-px">—</b></button>
            <input class="qt-qty" type="number" min="0" step="any" aria-label="${t('chart.quantity')}" title="${t('chart.quantity')}">
            <button class="qt-buy" data-qt="buy" title="${t('chart.qtBuyTitle')}"><small>${t('common.buy')}</small><b class="qt-px">—</b></button>
          </div>
        </div>
        <div class="lg-ohlc"></div>
        <div class="lg-ind" id="${legendId}"></div>
        <button type="button" class="lg-toggle" aria-controls="${legendId} ${legendId}-panes" hidden>
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span hidden></span>
        </button>
      </div>
      <div class="pane-legends" id="${legendId}-panes"></div>
      <div class="draw-bar" hidden>
        <div class="db-colors">${DRAW_COLORS.map((c) => `<button data-color="${c}" style="--c:${c}" aria-label="${t('chart.colorAria', { color: c })}"></button>`).join('')}</div>
        <div class="db-stroke" hidden>
          ${STROKE_STYLES.map((s) => `<button data-stroke="${s}" title="${t(`draw.style.${s}`)}" aria-label="${t(`draw.style.${s}`)}">${strokeIcon(s)}</button>`).join('')}
          <label class="db-width" title="${t('draw.width')}"><input type="number" min="${STROKE_WIDTH.min}" max="${STROKE_WIDTH.max}" step="1" aria-label="${t('draw.width')}">px</label>
        </div>
        <input class="db-text" placeholder="${t('draw.tool.text')}" maxlength="80" hidden>
        <label class="db-size" title="${t('chart.symbolSize')}" hidden>
          <input type="range" min="${SYMBOL_SIZE.min}" max="${SYMBOL_SIZE.max}" step="1" aria-label="${t('chart.symbolSize')}"><output></output>
        </label>
        <button data-db="alert" title="${t('chart.alertAtPrice')}" hidden>${ICON_BELL}</button>
        <button data-db="bands" class="db-bands" title="Toggle ±1σ / ±2σ standard deviation bands" hidden>±σ</button>
        <button data-db="labels" class="db-labels" hidden>${ICON_LABELS}</button>
        <button data-db="pos" class="db-pos" title="Position sizing &amp; risk calculator" aria-label="Position sizing and risk calculator" hidden></button>
        <button data-db="edit" title="${t('draw.edit')}" aria-label="${t('draw.edit')}" hidden>${ICON_EDIT}</button>
        <button data-db="fib" title="${t('common.settings')}" aria-label="${t('common.settings')}" hidden>${ICON_GEAR}</button>
        <button data-db="tpl" title="${t('tpl.drawButton')}" aria-label="${t('tpl.drawButton')}" aria-haspopup="dialog">${ICON_TEMPLATE}</button>
        <button data-db="duplicate" title="${t('draw.duplicate')}" aria-label="${t('draw.duplicate')}">${ICON_DUPLICATE}</button>
        <button data-db="lock" title="${t('draw.lock')}" aria-label="${t('draw.lock')}" aria-pressed="false">${ICON_UNLOCK}</button>
        <button data-db="delete" title="${t('chart.deleteDel')}">${ICON_TRASH}</button>
      </div>
      <div class="ev-tip" hidden></div>
      <div class="rp-pick" hidden><div class="rp-dim"></div></div>
      <div class="rp-banner" hidden>
        <span>${t('chart.replay.pickHint')}</span>
        <button data-rp="random" class="tb-btn">${t('chart.replay.random')}</button>
        <input class="rp-date" type="datetime-local" aria-label="${t('chart.replay.startDate')}">
        <button data-rp="date" class="tb-btn">${t('chart.replay.go')}</button>
        <button data-rp="cancel" class="tb-btn">${t('common.cancel')}</button>
      </div>
      <div class="hist-hint" hidden>
        <span class="ha-text"></span>
        <button data-hh="key" class="tb-btn ha-yes">${t('hist.alpacaAdd')}</button>
        <button data-hh="close" class="tb-btn" title="${t('common.close')}" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="hist-ask" hidden>
        <span class="ha-text"></span>
        <button data-ha="yes" class="tb-btn ha-yes">${t('hist.download')}</button>
        <button data-ha="no" class="tb-btn">${t('hist.notNow')}</button>
      </div>
      <div class="hist-loading" hidden>${t('hist.loadingOlder')}</div>
      <div class="replay-bar" hidden>
        <button data-rp="pick" title="${t('chart.replay.pickAgain')}" aria-label="${t('chart.replay.pickAgain')}">${ICON_CUT}</button>
        <button data-rp="play" title="${t('chart.replay.playTitle')}" aria-label="${t('chart.replay.playAria')}">${ICON_PLAY}</button>
        <button data-rp="step" title="${t('chart.replay.stepTitle')}" aria-label="${t('chart.replay.stepAria')}">${ICON_STEP}</button>
        <select data-rp="speed" title="${t('chart.replay.speedTitle')}" aria-label="${t('chart.replay.speedAria')}">${REPLAY_SPEEDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
        <span class="rp-time"></span>
        <button data-rp="exit" class="rp-exit" title="${t('chart.replay.exitTitle')}">${t('chart.replay.exit')}</button>
      </div>
      <div class="cell-tools">
        <button data-cell="max" title="${t('chart.maxTitle')}" aria-label="${t('chart.maxAria')}">${ICON_MAX}</button>
        <button data-cell="pop" title="${t('chart.popout')}" aria-label="${t('chart.popout')}">${ICON_POP}</button>
      </div>
      <button class="to-latest" hidden title="${t('chart.toLatest')}" aria-label="${t('chart.toLatest')}">${ICON_TO_LATEST}</button>
      <button type="button" class="ext-toggle" data-action="extended" title="Extended Trading Hours (Pre/Post)" hidden>EXT</button>
      <button type="button" class="goto-btn" data-action="goto" title="Go to Date / Time" hidden>Go to</button>
      <div class="goto-pop" hidden>
        <input class="goto-input" type="datetime-local" aria-label="Go to date and time">
        <button type="button" class="tb-btn goto-go">Go</button>
      </div>
      <div class="overlay loading" hidden><div class="spinner"></div></div>
      <div class="overlay error" hidden></div>`;
    host.append(this.el);
    this.chartEl = this.el.querySelector('.chart-host');

    this.chart = LWC.createChart(this.chartEl, {
      ...chartOptions(currentTheme),
      autoSize: true,
      // Month names and the crosshair's date in the UI language ('23 Nov '26'; 2026-11-23 in zh/ja).
      localization: { locale, ...(lang === 'en' ? {} : { dateFormat: 'yyyy-MM-dd' }) },
      rightPriceScale: { borderColor: THEMES[currentTheme].border, scaleMargins: { top: 0.1, bottom: 0.12 } },
      timeScale: { borderColor: THEMES[currentTheme].border, rightOffset: 10, barSpacing: 8, timeVisible: true, secondsVisible: false },
    });
    this.main = null;
    this.bars = [];
    this.ha = [];
    this.meta = { precision: 2, name: '', exchange: '', symbol: '', tzOffset: 0 };
    this.feed = null;
    this.loadGen = 0;
    this.loadingOlder = false;
    this.lastCrosshair = null;
    this.hoveredAlertId = null;
    this.live = new Map();      // indicator id -> entry
    this.compareEntries = new Map();
    this.alertList = [];
    this.alertLines = []; this.extLine = null; this.rthCloseLine = null;
    this.constCache = new Map();
    this.rebuilding = false;
    this.status = 'connecting';
    this.seriesLen = 0;
    this.dirtyFrom = Infinity;
    this.flushTimer = null;
    this.lastFlush = 0;
    this.lastTickAt = 0;
    this.destroyed = false;
    this.replay = null; _emitReplayClock(null);          // { all, idx, clock, playing, speed, timer } while replaying
    this.replayPick = false;     // choosing the replay's first candle
    this.paperLines = new Map(); // id -> { spec, line } (paper-trading positions, stops, orders)
    this.paperFills = [];
    this.paperMarkers = null;
    this.drag = null;

    this.drawings = new DrawingLayer({
      formatPrice: (v) => this.formatPrice(v),
      onToolChange: (t) => this.hooks.onToolChange?.(this, t),
      onSelect: (d) => this.showDrawBar(d),
      onHistoryChange: () => this.hooks.onDrawingHistory?.(this),
      theme: { bg: THEMES[currentTheme].bg, text: THEMES[currentTheme].strong },
      styleFor: (tool) => templates.defaultStyle(tool),
    });
    this.countdown = new Countdown(this, { up: CANDLES.up, down: CANDLES.down });
    this.sessionShading = new SessionShading(this);
    this.chartEvents = [];
    this.eventMarkers = new EventMarkersPrimitive(() => this.chartEvents);
    this.eventMarkers.setHidden(!showChartEvents);

    VIEWS.add(this);
    _syncSessionWatcher();
    this.bindEvents();
    this._bindChartContextMenu();
    this.rebuildSeries();
    this.priceAxisActions = new PriceAxisActions(this);
    for (const c of this.state.compares) this.startCompare(c);
  }

  // --- small helpers ---------------------------------------------------------
  q(sel) { return this.el.querySelector(sel); }
  get tf() { return tfById(this.state.tf); }
  get ticker() { return displayTicker(this.state.symbol); }
  get source() { return parseSymbol(this.state.symbol).source; }
  get isCrypto() { return isCryptoSymbol(this.state.symbol); }
  get lastBar() { return this.bars[this.bars.length - 1]; }
  mainValueAt(i) { return this.state.chartType === 'heikin' && this.ha[i] ? this.ha[i].close : this.bars[i]?.close; }

  // meta.compact: values in the trillions (crypto market cap) read as 2.04T, like volume.
  priceFormat() {
    if (this.meta.compact) return { type: 'custom', formatter: formatVolume, minMove: 1 };
    return priceFormatOf(this.meta.precision ?? 2);
  }

  formatPrice(v) { return this.meta.compact ? formatVolume(v) : formatNumber(v, this.meta.precision ?? 2); }

  indicatorFormat(def) {
    if (def.format === 'volume') return { type: 'custom', formatter: formatVolume, minMove: 1 };
    if (def.precision != null) return priceFormatOf(def.precision);
    return this.priceFormat();
  }

  formatIndicator(def, v) {
    if (!Number.isFinite(v)) return '—';
    if (def.format === 'volume') return formatVolume(v);
    if (def.precision != null) return formatNumber(v, def.precision);
    if (this.meta.compact) return formatVolume(v); // in the chart's own units (an EMA of TOTAL: 742.46B)
    const p = this.meta.precision ?? 2;
    return formatNumber(v, Math.abs(v) < 1 && p < 4 ? 4 : p);
  }

  constArray(value, n) {
    const key = `${value}|${n}`;
    let a = this.constCache.get(key);
    if (!a) { a = new Array(n).fill(value); if (this.constCache.size > 50) this.constCache.clear(); this.constCache.set(key, a); }
    return a;
  }

  indexOfTime(t) {
    const b = this.bars;
    let lo = 0, hi = b.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (b[mid].time === t) return mid;
      if (b[mid].time < t) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  indexAtOrBefore(t) {
    const b = this.bars;
    let lo = 0, hi = b.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (b[mid].time <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  /** Converts a chart time to real UTC seconds (charts show exchange or local time). */
  utcAt(time) { return time - (this.meta.tzOffset || 0); }

  /** (x, y) of a mouse event relative to the price pane, or null when outside its plot area. */
  paneCoords(e, allowOutside = false) {
    const pane = this.chart.panes()[0];
    const paneEl = pane?.getHTMLElement();
    if (!paneEl) return null;
    const x = e.clientX - this.chartEl.getBoundingClientRect().left;
    const y = e.clientY - paneEl.getBoundingClientRect().top;
    if (!allowOutside && !(x >= 0 && x <= this.chart.timeScale().width() && y >= 0 && y <= pane.getHeight())) return null;
    return { x, y };
  }

  middleEraseTarget(e, hit) {
    if (!this.chartEl.contains(hit)) return null;
    const pane = this.chart.panes()[0]?.getHTMLElement();
    const point = !this.replayPick && !this.drag && pane?.contains(hit) ? this.paneCoords(e) : null;
    return { layer: this.drawings, host: this.chartEl, point };
  }

  /** Hit a visible alert line/title/price label, without stealing drawing or trading gestures. */
  alertLineHit(e) {
    if (!this.alertLines?.length) return null;
    const d = this.drawings;
    if (!this.hooks.onEditAlertLine || this.destroyed || this.rebuilding || this.replayPick || this.drag
      || !this.main || !this.bars.length || d.key !== this.state.symbol || d.tool !== 'cursor'
      || d.pending || d.drag || d.measuring || d.erasing || this.shiftMeasure?.session
      || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || (e.button != null && e.button > 0)
      || !this.q('.overlay.loading').hidden || !this.q('.overlay.error').hidden) return null;
    const pane = this.chart.panes()[0], paneEl = pane?.getHTMLElement();
    if (!paneEl) return null;
    const r = this.chartEl.getBoundingClientRect(), pr = paneEl.getBoundingClientRect();
    const left = this.chart.priceScale('left').width(), right = left + this.chart.timeScale().width();
    const x = e.clientX - r.left, y = e.clientY - pr.top;
    if (!(x >= left && x <= right + this.chart.priceScale('right').width() && y >= 0 && y < pane.getHeight())) return null;
    // Leave a title-sized strip plus the right scale available even when a drawing shares the level.
    const label = x >= right - Math.max(60, this.chart.options().layout.fontSize * 6);
    const a = alertAtCoordinate(this.alertList, this.state.symbol, y,
      (price) => this.main.priceToCoordinate(price), label ? 12 : 6, this.hoveredAlertId);
    if (!a) return null;
    if (x < right && this.paperHit(y)) return null;
    if (!label && d.hitTest(x - left, y)) return null; // ordinary drawing bodies retain priority
    return { id: a.id, label };
  }

  // --- events ----------------------------------------------------------------
  bindEvents() {
    this.shiftMeasure = new ShiftDragMeasure(this.chartEl, this.drawings, {
      canStart: (point) => !this.destroyed && !this.rebuilding && !this.replayPick && !this.drag
        && this.drawings.tool === 'cursor' && !this.drawings.pending && !this.drawings.drag && this.q('.overlay.loading').hidden
        && (!point || !this.paperHit(point.y)),
      pointAt: (e, outside) => {
        const p = this.paneCoords(e, outside);
        if (!p) return null;
        return { x: Math.max(0, Math.min(this.chart.timeScale().width(), p.x)),
          y: Math.max(0, Math.min(this.chart.panes()[0].getHeight(), p.y)) };
      },
    });
    this.el.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('.lg-toggle')) this.hooks.onActivate?.(this);
    }, true);

    // Clicks and drags for drawings are read from the DOM: the chart library drops a second click
    // within ~500 ms of the first, prevents synthetic clicks after touchend on mobile, and dragging
    // a drawing must not pan the chart.
    let down = null;
    let lastTouchHandledAt = 0;
    const clampPane = (pt) => pt && ({
      x: Math.max(0, Math.min(this.chart.timeScale().width(), pt.x)),
      y: Math.max(0, Math.min(this.chart.panes()[0].getHeight(), pt.y)),
    });
    const emitToolStatus = () => {
      const tool = this.drawings.tool;
      window.dispatchEvent(new CustomEvent('wickline:tool', {
        detail: {
          tool,
          label: TOOLS[tool]?.label || '',
          points: TOOLS[tool]?.points || 0,
          pending: !!this.drawings.pending,
          step: this.drawings.pending?.step || 0,
        },
      }));
    };

    // Keep Lightweight Charts from stealing single-finger touch gestures while actively placing a drawing.
    this.chartEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      if (this.drawings.tool === 'cursor' || this.replayPick) return;
      const t0 = e.touches[0];
      const p = this.paneCoords({ clientX: t0.clientX, clientY: t0.clientY });
      if (!p) return;
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
    }, { capture: true, passive: false });

    this.chartEl.addEventListener('pointerdown', (e) => {
      const isTouch = e.pointerType === 'touch';
      down = { x: e.clientX, y: e.clientY, touch: isTouch };
      this.dragged = false;
      if (!isTouch && e.button !== 0) return;
      if (isTouch && !e.isPrimary) return;
      if (this.alertLineHit(e)?.label) return; // a title click must not begin a co-located drawing drag
      const p = this.paneCoords(e);
      if (!p || this.replayPick) return;
      if (this.beginPaperDrag(p, e)) return;

      // Mobile / touch placement: Lightweight Charts calls preventDefault() on touchend (suppressing
      // synthetic click), so handle both tap-tap and press-drag-release directly via Pointer Events.
      if (isTouch && this.drawings.tool !== 'cursor') {
        e.stopPropagation();
        const pointerId = e.pointerId;
        const start = { x: e.clientX, y: e.clientY, p };
        const wasPending = !!this.drawings.pending;
        const pointsNeeded = TOOLS[this.drawings.tool]?.points || 0;
        let moved = false;
        this.chart.applyOptions({ handleScroll: false, handleScale: false });
        const move = (ev) => {
          if (ev.pointerId !== pointerId) return;
          const q = clampPane(this.paneCoords(ev, true));
          if (!q) return;
          if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 12) {
            moved = true;
            if (pointsNeeded >= 2 && !this.drawings.pending) {
              this.drawings.handleClick({ point: start.p, shift: false, touch: true });
              emitToolStatus();
            }
          }
          if (moved || this.drawings.pending) this.drawings.handleMove({ point: q });
        };
        const finish = (ev) => {
          if (ev.pointerId !== pointerId) return;
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          this.chart.applyOptions({ handleScroll: true, handleScale: true });
          if (ev.type === 'pointercancel') {
            if (!wasPending && moved && this.drawings.pending) this.drawings.cancel();
            emitToolStatus();
            return;
          }
          lastTouchHandledAt = Date.now();
          const q = clampPane(this.paneCoords(ev, true)) || start.p;
          this.drawings.handleClick({ point: q, shift: false, touch: true });
          emitToolStatus();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
        return;
      }

      if (this.drawings.beginDrag(p.x, p.y, { touch: isTouch })) {
        this.chart.applyOptions({ handleScroll: false, handleScale: false });
        const pointerId = e.pointerId;
        const move = (ev) => {
          if (isTouch && ev.pointerId !== pointerId) return;
          const q = this.paneCoords(ev, true);
          if (q) this.drawings.dragMove(q.x, q.y, ev.shiftKey);
        };
        const up = (ev) => {
          if (isTouch && ev.pointerId !== pointerId) return;
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          if (isTouch) lastTouchHandledAt = Date.now();
          this.drawings.endDrag();
          this.chart.applyOptions({ handleScroll: true, handleScale: true });
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        return;
      }

      // Touch tap in cursor mode (select / deselect drawing or edit alert line when click is suppressed).
      if (isTouch) {
        const pointerId = e.pointerId;
        const start = { x: e.clientX, y: e.clientY };
        let multi = false;
        const onSecond = (ev) => { if (ev.pointerType === 'touch' && ev.pointerId !== pointerId) multi = true; };
        const up = (ev) => {
          if (ev.pointerId !== pointerId) return;
          window.removeEventListener('pointerdown', onSecond, true);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          if (ev.type === 'pointercancel' || multi) return;
          if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 12) return;
          lastTouchHandledAt = Date.now();
          const alert = this.alertLineHit(ev);
          if (alert) { this.hooks.onEditAlertLine(this, alert.id); return; }
          const q = this.paneCoords(ev);
          if (q) this.drawings.handleClick({ point: q, shift: false, touch: true });
        };
        window.addEventListener('pointerdown', onSecond, true);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      }
    }, true);
    this.chartEl.addEventListener('dblclick', (e) => {
      const p = this.paneCoords(e);
      if (!p || this.replayPick || this.drawings.tool !== 'cursor') return;
      const id = this.drawings.hitTest(p.x, p.y);
      if (!id) return;
      e.preventDefault();
      this.drawings.select(id);
      this.openPointEditorFor(this.drawings.selected, { x: e.clientX, y: e.clientY });
    });
    this.chartEl.addEventListener('click', (e) => {
      if (Date.now() - lastTouchHandledAt < 450) { down = null; return; }
      const start = down;
      down = null;
      const slop = start?.touch ? 14 : 4;
      if (!start || Math.hypot(e.clientX - start.x, e.clientY - start.y) > slop) return; // a drag
      if (this.dragged) { this.dragged = false; return; }
      if (this.replayPick) { this.pickReplayAt(this.paneCoords(e)); return; }
      const alert = this.alertLineHit(e);
      if (alert) { e.preventDefault(); this.hooks.onEditAlertLine(this, alert.id); return; }
      this.drawings.handleClick({ point: this.paneCoords(e), shift: e.shiftKey, touch: !!start.touch });
      emitToolStatus();
    }, true);

    this.chart.subscribeCrosshairMove((param) => {
      if (this.rebuilding) return;
      const real = !!param.sourceEvent; // false when another chart moved our crosshair
      if (real || !param.point) {
        const id = param.hoveredObjectId;
        this.hoveredAlertId = typeof id === 'string' && id.startsWith(ALERT_LINE_ID_PREFIX) ? id.slice(ALERT_LINE_ID_PREFIX.length) : null;
      }
      if (real) this.drawings.handleMove(param);
      if (this.replayPick) {
        this.movePick(param);
        if (real || !param.point) this.hooks.onReplayAction?.(this, 'pickMove', param);
      }
      else if (real && !this.drag) {
        const evHit = (param.point && this.chartEvents?.length) ? this.eventMarkers?.hitTest(param.point.x, param.point.y) : null;
        if (evHit) {
          if (this._lastCursor !== 'pointer') { this._lastCursor = 'pointer'; this.chartEl.style.cursor = 'pointer'; }
          this.showEventTip(evHit);
        } else {
          if (this._evTipOpen) this.hideEventTip();
          const nextCursor = param.point && this.paperHit(param.point.y) ? 'ns-resize'
            : !param.sourceEvent.buttons && this.alertLineHit(param.sourceEvent) ? 'pointer' : '';
          if (this._lastCursor !== nextCursor) { this._lastCursor = nextCursor; this.chartEl.style.cursor = nextCursor; }
        }
      }
      this.scheduleLegendUpdate(param);
      if (param.sourceEvent?.buttons && this._hasPaneLegends && !this._paneLegendRaf) {
        this._paneLegendRaf = requestAnimationFrame(() => { this._paneLegendRaf = 0; this.positionPaneLegends(); });
      }
      if (real || !param.point) this.hooks.onCrosshair?.(this, param);
    });

    this.chart.subscribeClick((param) => {
      if (this.rebuilding) return;
      if (param?.point) {
        const evHit = this.eventMarkers?.hitTest(param.point.x, param.point.y);
        if (evHit) { this.showEventTip(evHit, true); return; }
      }
      this.hideEventTip();
      if (!param?.time || !this.resolvedExternalMarkers?.length) return;
      const clickedTime = Number(param.time);
      const hit = this.resolvedExternalMarkers.find((entry) => entry.barTime === clickedTime);
      if (hit) this.hooks.onMarkerClick?.(hit.marker, this);
    });

    this.q('.ext-toggle')?.addEventListener('click', (e) => { e.stopPropagation(); this.toggleExtendedHours(); });
    this.q('.lg-sess')?.addEventListener('click', (e) => { e.stopPropagation(); this.toggleExtendedHours(); });
    this.q('.goto-btn')?.addEventListener('click', (e) => { e.stopPropagation(); this.toggleGoToDate(); });
    const gotoPop = this.q('.goto-pop');
    const gotoInput = this.q('.goto-input');
    this.q('.goto-go')?.addEventListener('click', (e) => { e.stopPropagation(); this.jumpToDate(gotoInput.value); });
    gotoInput?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') this.jumpToDate(gotoInput.value);
      if (e.key === 'Escape') gotoPop.hidden = true;
    });
    gotoPop?.addEventListener('pointerdown', (e) => e.stopPropagation());
    const toLatest = this.q('.to-latest');
    toLatest.addEventListener('click', () => { this.chart.timeScale().scrollToRealTime(); toLatest.hidden = true; });
    this.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      this.updateToLatest(range);
      this.loadOlderAhead(range);
      this.syncAlpacaHint(range);
      for (const entry of this.live.values()) {
        if (entry.def?.vpvr) entry.vpvrPrim?.requestRedraw();
      }
    });

    const rpBar = this.q('.replay-bar');
    const banner = this.q('.rp-banner');
    const onReplayClick = (e) => {
      const act = e.target.closest('[data-rp]')?.dataset.rp;
      if (!act) return;
      if (this.hooks.onReplayAction) {
        if (act === 'play') this.hooks.onReplayAction(this, 'togglePlay');
        else if (act === 'step') this.hooks.onReplayAction(this, 'step');
        else if (act === 'pick') this.hooks.onReplayAction(this, 'pick');
        else if (act === 'exit') this.hooks.onReplayAction(this, 'stop');
        else if (act === 'cancel') this.hooks.onReplayAction(this, 'cancelPick');
        else if (act === 'random') this.hooks.onReplayAction(this, 'random');
        else if (act === 'date') this.replayToDate(this.q('.rp-date').value);
        return;
      }
      if (act === 'play') this.toggleReplayPlay();
      if (act === 'step') { this.pauseReplay(); this.replayStep(); }
      if (act === 'pick') this.startReplayPick();
      if (act === 'exit') this.stopReplay();
      if (act === 'cancel') this.cancelReplayPick();
      if (act === 'random') this.replayRandom();
      if (act === 'date') this.replayToDate(this.q('.rp-date').value);
    };
    rpBar.addEventListener('click', onReplayClick);
    banner.addEventListener('click', onReplayClick);
    rpBar.querySelector('[data-rp="speed"]').addEventListener('change', (e) => {
      const sp = Number(e.target.value);
      if (this.hooks.onReplayAction) this.hooks.onReplayAction(this, 'speed', sp);
      else this.setReplaySpeed(sp);
    });
    for (const el of [rpBar, banner, this.q('.qt')]) el.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    this.q('.hist-ask').addEventListener('click', (e) => { const b = e.target.closest('[data-ha]'); if (b) this.answerHistory(b.dataset.ha === 'yes'); });
    this.q('.hist-hint').addEventListener('click', (e) => {
      const b = e.target.closest('[data-hh]');
      if (!b) return;
      this.q('.hist-hint').hidden = true;
      if (b.dataset.hh === 'key') this.hooks.onAlpacaKey?.(this);
      else alpacaHintClosed.add(`${this.state.symbol}|${this.tf.id}`); // this chart only
    });
    this.q('.qt').addEventListener('click', (e) => {
      const side = e.target.closest('[data-qt]')?.dataset.qt;
      if (side) this.hooks.onQuickTrade?.(this, side, Number(this.q('.qt-qty').value));
    });
    this.q('.qt-qty').addEventListener('change', (e) => this.hooks.onQuickQty?.(this, Number(e.target.value)));

    this.resizeObserver = new ResizeObserver(() => this.positionPaneLegends());
    this.resizeObserver.observe(this.chartEl);
    this.chartEl.addEventListener('mouseup', () => requestAnimationFrame(() => this.positionPaneLegends()));

    const onLegendClick = (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      e.stopPropagation();
      if (btn.dataset.act === 'all-eye') { this.setAllIndicatorsHidden(btn.getAttribute('aria-pressed') === 'true'); return; }
      const row = btn.closest('.lg-row');
      if (btn.dataset.act === 'rm-cmp') { this.removeCompare(row.dataset.cmp); return; }
      const id = row.dataset.id;
      if (btn.dataset.act === 'eye') this.setIndicatorHidden(id, !isHidden(this.live.get(id)?.inst));
      else if (btn.dataset.act === 'remove') this.removeIndicator(id);
      else if (btn.dataset.act === 'code') this.hooks.onEditScript?.(this, this.live.get(id)?.inst.scriptId);
      else this.openSettings(id, btn);
    };
    this.q('.legend').addEventListener('click', onLegendClick);
    this.q('.pane-legends').addEventListener('click', onLegendClick);

    const legendToggle = this.q('.lg-toggle');
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'touchstart', 'touchend', 'wheel', 'keydown', 'keyup']) {
      legendToggle.addEventListener(type, (e) => e.stopPropagation());
    }
    legendToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleIndicatorLegend();
    });

    this.q('.cell-tools').addEventListener('click', (e) => {
      const act = e.target.closest('[data-cell]')?.dataset.cell;
      if (act === 'max') this.hooks.onMaximize?.(this);
      if (act === 'pop') this.hooks.onPopout?.(this);
    });

    const bar = this.q('.draw-bar');
    bar.addEventListener('click', (e) => {
      const color = e.target.closest('[data-color]')?.dataset.color;
      if (color) { this.drawings.updateSelected({ color }); return; }
      const style = e.target.closest('[data-stroke]')?.dataset.stroke;
      if (style) { this.drawings.updateSelected({ style }); return; }
      const act = e.target.closest('[data-db]')?.dataset.db;
      if (act === 'delete') this.drawings.deleteSelected();
      if (act === 'duplicate') this.drawings.duplicateSelected();
      if (act === 'tpl') {
        const btn = e.target.closest('[data-db="tpl"]');
        if (popoverOpen('tpl-draw') && drawTpl.view === this) closeDrawTemplates();
        else { closeFibPanel(); closePointEditor(); drawTpl.view = this; renderDrawTemplates(btn); }
      }
      if (act === 'lock') this.drawings.toggleLockSelected();
      if (act === 'labels') {
        const d = this.drawings.selected;
        if (d) this.drawings.updateSelected({ labels: d.labels === false ? undefined : false });
      }
      if (act === 'bands') {
        const d = this.drawings.selected;
        if (d && d.type === 'avwap') this.drawings.updateSelected({ bands: d.bands === false ? true : false });
      }
      if (act === 'alert') {
        const d = this.drawings.selected;
        if (d) this.hooks.onCreateAlert?.(this, d.p1.price);
      }
      if (act === 'fib') this.toggleFibPanel(e.target.closest('[data-db="fib"]'));
      if (act === 'pos') this.togglePointEditor(e.target.closest('[data-db="pos"]'));
      if (act === 'edit') this.togglePointEditor(e.target.closest('[data-db="edit"]'));
    });
    bar.querySelector('.db-text').addEventListener('input', (e) => this.drawings.updateSelected({ text: e.target.value }));
    bar.querySelector('.db-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    bar.querySelector('.db-size input').addEventListener('input', (e) => {
      this.drawings.updateSelected({ size: Number(e.target.value) });
    });
    bar.querySelector('.db-width input').addEventListener('input', (e) => {
      if (e.target.value !== '' && Number.isFinite(Number(e.target.value))) this.drawings.updateSelected({ width: clampWidth(e.target.value) });
    });
    bar.addEventListener('keydown', (e) => e.stopPropagation());
  }

  /** The gear on a selected Fib: its levels and options (fib-panel.js). The Fib keeps them in `d.fib`. */
  toggleFibPanel(anchor) {
    const d = this.drawings.selected;
    if (!d || d.type !== 'fib') return;
    if (fibPanelId() === d.id) { closeFibPanel(); return; }
    closeSettings();
    closeDrawTemplates();
    openFibPanel(anchor, d, {
      onChange: (fib) => this.drawings.updateSelected({ fib }),
      onReset: () => this.drawings.updateSelected({ fib: undefined, labels: undefined }),
    });
  }

  /** Exact prices, dates and a label for the selected drawing (issue #6; point-editor.js). */
  openPointEditorFor(d, anchor) {
    if (!d || !editablePoints(d).length) return;
    closeFibPanel();
    closeSettings();
    closeDrawTemplates();
    openPointEditor(anchor, d, {
      title: TOOLS[d.type]?.label || '',
      daily: this.tf.daily,
      precision: this.meta?.precision ?? 2,
      decimalComma: (1.5).toLocaleString(locale).includes(','),
      onChange: (patch) => this.drawings.updateSelected(patch),
    });
  }

  togglePointEditor(anchor) {
    const d = this.drawings.selected;
    if (!d) return;
    if (pointEditorId() === d.id) { closePointEditor(); return; }
    this.openPointEditorFor(d, anchor);
  }

  showDrawBar(d) {
    const bar = this.q('.draw-bar');
    bar.hidden = !d;
    if (!d || fibPanelId() !== d.id) closeFibPanel(); // the panel belongs to the Fib that was selected
    if (drawTpl.view === this && (!d || drawTpl.id !== d.id)) closeDrawTemplates(); // and the templates to that drawing
    if (!d || pointEditorId() !== d.id) closePointEditor();
    else refreshPointEditor(d); // dragged or edited: show the new values
    if (!d) return;
    bar.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === d.color));
    const text = bar.querySelector('.db-text');
    const symbol = isSymbol(d.type);
    text.hidden = d.type !== 'text' && !symbol;
    if ((d.type === 'text' || symbol) && document.activeElement !== text) text.value = d.text || '';
    const size = bar.querySelector('.db-size');
    size.hidden = !symbol;
    if (symbol) {
      const range = size.querySelector('input');
      if (document.activeElement !== range) range.value = d.size ?? SYMBOL_SIZE.default;
      size.querySelector('output').textContent = `${d.size ?? SYMBOL_SIZE.default}px`;
    }
    if (symbol && this.drawings.focusText) { // just placed: type its label straight away
      this.drawings.focusText = false;
      requestAnimationFrame(() => { text.focus(); });
    }
    const stroke = bar.querySelector('.db-stroke');
    stroke.hidden = !STROKE_TOOLS.has(d.type);
    if (!stroke.hidden) {
      const { style, width } = strokeOf(d);
      stroke.querySelectorAll('[data-stroke]').forEach((b) => b.classList.toggle('on', b.dataset.stroke === style));
      const input = stroke.querySelector('input');
      if (document.activeElement !== input) input.value = width;
    }
    bar.querySelector('[data-db="alert"]').hidden = !(d.type === 'hline' || d.type === 'hray');
    bar.querySelector('.db-colors').hidden = ['fib', 'long', 'short', 'measure'].includes(d.type);
    const labels = bar.querySelector('[data-db="labels"]');
    labels.hidden = !['long', 'short', 'avwap'].includes(d.type); // a Fib's labels are in its settings
    const bands = bar.querySelector('[data-db="bands"]');
    if (bands) {
      bands.hidden = d.type !== 'avwap';
      bands.classList.toggle('on', d.type === 'avwap' && d.bands !== false);
    }
    bar.querySelector('[data-db="fib"]').hidden = d.type !== 'fib';
    const posBtn = bar.querySelector('[data-db="pos"]');
    const isPos = d.type === 'long' || d.type === 'short';
    posBtn.hidden = !isPos;
    if (isPos) {
      const posCfg = sanitizePositionSettings(d.pos, loadPositionDefaults());
      const stopPrice = d.p3 ? d.p3.price : d.p1.price - (d.p2.price - d.p1.price);
      const metrics = calcPositionMetrics({
        side: d.type,
        entry: d.p1.price,
        target: d.p2.price,
        stop: stopPrice,
        accountSize: posCfg.accountSize,
        riskPct: posCfg.riskPct,
      });
      const rPct = Number(posCfg.riskPct.toFixed(2));
      posBtn.textContent = metrics.valid ? `Qty ${formatQty(metrics.qty)} · ${rPct}%` : `Size · ${rPct}%`;
    }
    bar.querySelector('[data-db="edit"]').hidden = !editablePoints(d).length;
    const lock = bar.querySelector('[data-db="lock"]');
    lock.classList.toggle('on', !!d.locked);
    lock.innerHTML = d.locked ? ICON_LOCK : ICON_UNLOCK;
    lock.title = t(d.locked ? 'draw.unlock' : 'draw.lock');
    lock.setAttribute('aria-label', lock.title);
    lock.setAttribute('aria-pressed', String(!!d.locked));
    const shown = d.labels !== false;
    labels.classList.toggle('on', shown);
    labels.title = t(shown ? 'chart.labelsHide' : 'chart.labelsShow');
    labels.setAttribute('aria-pressed', String(shown));
  }

  // --- main series -------------------------------------------------------------
  mainPoint(i) {
    const b = this.bars[i];
    switch (this.state.chartType) {
      case 'line': case 'area': case 'linemarkers': case 'stepline': case 'baseline':
        return { time: b.time, value: b.close };
      case 'columns': {
        const prev = this.bars[i - 1];
        const up = prev ? b.close >= prev.close : b.close >= b.open;
        return { time: b.time, value: b.close, color: alpha(up ? CANDLES.up : CANDLES.down, 0.65) };
      }
      case 'heikin': return this.ha[i];
      default: return { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close };
    }
  }

  createMainSeries() {
    const common = { priceFormat: this.priceFormat(), autoscaleInfoProvider: this.autoscaleWithExt, priceLineVisible: true };
    const { up, down, wickUp, wickDown, line: lineColor } = CANDLES;
    const candle = { upColor: up, downColor: down, borderVisible: false, wickUpColor: wickUp, wickDownColor: wickDown };
    const line = { ...common, color: lineColor, lineWidth: 2 };
    const c = this.chart;
    switch (this.state.chartType) {
      case 'bars': this.main = c.addSeries(LWC.BarSeries, { ...common, upColor: up, downColor: down }, 0); break;
      case 'line': this.main = c.addSeries(LWC.LineSeries, line, 0); break;
      case 'linemarkers': this.main = c.addSeries(LWC.LineSeries, { ...line, pointMarkersVisible: true, pointMarkersRadius: 2.5 }, 0); break;
      case 'stepline': this.main = c.addSeries(LWC.LineSeries, { ...line, lineType: LWC.LineType.WithSteps }, 0); break;
      case 'area':
        this.main = c.addSeries(LWC.AreaSeries, {
          ...common, lineColor, lineWidth: 2, topColor: alpha(lineColor, 0.28), bottomColor: alpha(lineColor, 0.02),
        }, 0); break;
      case 'baseline':
        this.main = c.addSeries(LWC.BaselineSeries, {
          ...common, lineWidth: 2,
          baseValue: { type: 'price', price: this.baselinePrice() },
          topLineColor: up, topFillColor1: alpha(up, 0.28), topFillColor2: alpha(up, 0.04),
          bottomLineColor: down, bottomFillColor1: alpha(down, 0.04), bottomFillColor2: alpha(down, 0.28),
        }, 0); break;
      case 'columns': this.main = c.addSeries(LWC.HistogramSeries, { ...common, base: this.columnsBase() }, 0); break;
      case 'hollow':
        this.main = c.addSeries(LWC.CandlestickSeries, {
          ...common, ...candle, upColor: 'rgba(0,0,0,0)', borderVisible: true, borderUpColor: up, borderDownColor: down,
        }, 0); break;
      default: this.main = c.addSeries(LWC.CandlestickSeries, { ...common, ...candle }, 0);
    }
    this.main.attachPrimitive(this.sessionShading);
    this.main.attachPrimitive(this.drawings);
    this.main.attachPrimitive(this.countdown);
    this.main.attachPrimitive(this.eventMarkers);
    c.panes()[0]?.setPreserveEmptyPane(true);
    this.applyScaleMode();
    this._lastPriceLineVisible = null;
    this._lastPriceLineColor = null;
    this._lastValueHidden = null;
    this.applyAlertLines();
    this.applyExtLine();
    for (const x of this.paperLines.values()) x.line = null;
    this.applyPaperLines();
    this.paperMarkers = null;
    this.applyPaperMarkers();
  }

  baselinePrice() {
    const b = this.bars;
    return b.length ? b[Math.max(0, b.length - 150)].close : 0;
  }

  columnsBase() {
    let min = Infinity;
    for (let i = Math.max(0, this.bars.length - 500); i < this.bars.length; i++) min = Math.min(min, this.bars[i].low);
    return Number.isFinite(min) ? min * 0.98 : 0;
  }

  applyScaleMode() {
    const mode = this.compareEntries.size
      ? LWC.PriceScaleMode.Percentage
      : this.state.logScale ? LWC.PriceScaleMode.Logarithmic : LWC.PriceScaleMode.Normal;
    this.main?.priceScale().applyOptions({ mode });
  }

  applyTheme() {
    const t = THEMES[currentTheme];
    this.chart.applyOptions({ ...chartOptions(currentTheme), rightPriceScale: { borderColor: t.border }, timeScale: { borderColor: t.border } });
    this.drawings.setTheme({ bg: t.bg, text: t.strong });
  }

  /** New theme colors: chart chrome always; series only when candle/line colors changed. */
  restyle(seriesChanged) {
    this.priceAxisActions?.close();
    this.applyTheme();
    this.countdown.colors = { up: CANDLES.up, down: CANDLES.down };
    if (seriesChanged) this.rebuildSeries();
  }

  // --- indicators: shared series creation -------------------------------------------
  seriesPoint(entry, plot, i, time = this.bars[i]?.time) {
    const v = entry.out[plot.key]?.[i];
    if (!Number.isFinite(v)) return { time };
    const p = { time, value: v };
    if (plot.colorFn) p.color = plot.colorFn(i, entry.out, this.bars, plot.key);
    else if (plot.colorsArr?.[i]) p.color = plot.colorsArr[i];
    return p;
  }

  createEntrySeries(entry) {
    const { def, inst } = entry;
    const c = this.chart;
    const paneIndex = def.overlay ? 0 : c.panes().length;
    entry.series = [];
    for (const plot of def.plots) {
      const opts = {
        color: plotColor(inst, plot),
        priceLineVisible: false,
        lastValueVisible: !def.scale && !def.hideLastValue && plot.type !== 'dots',
        priceFormat: this.indicatorFormat(def),
      };
      if (def.scale) opts.priceScaleId = def.scale;
      let api;
      if (plot.type === 'histogram') {
        api = c.addSeries(LWC.HistogramSeries, opts, paneIndex);
      } else {
        const lineOpts = { ...opts, lineWidth: plot.width ?? 2, crosshairMarkerRadius: 3 };
        if (plot.type === 'dots') Object.assign(lineOpts, { lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 2, crosshairMarkerVisible: false });
        if (plot.type === 'step') lineOpts.lineType = LWC.LineType.WithSteps;
        api = c.addSeries(LWC.LineSeries, lineOpts, paneIndex);
      }
      entry.series.push({ plot, api });
    }
    if (def.vpvr) {
      const prim = new VolumeProfilePrimitive(() => ({
        bars: this.bars,
        rows: inst.params?.rows ?? 24,
        vaPct: inst.params?.vaPct ?? 70,
        widthPct: inst.params?.widthPct ?? 24,
      }));
      if (this.main) {
        this.main.attachPrimitive(prim);
        entry.fillPrims = [{ prim, target: this.main }];
        entry.vpvrPrim = prim;
      }
      if (isHidden(inst)) applyEntryVisibility(entry);
      return;
    }
    const first = entry.series[0]?.api;
    if (!first) return;
    if (def.scale === 'volume') c.priceScale('volume', 0).applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    entry.levelLines = (def.levels || []).map((level, k) => first.createPriceLine({
      price: level, color: def.levelColors?.[k] || THEMES[currentTheme].level,
      lineWidth: 1, lineStyle: LWC.LineStyle.Dashed, axisLabelVisible: false,
    }));
    if (!def.overlay) {
      first.getPane().setStretchFactor(0.3);
      try { c.priceScale('right', paneIndex).applyOptions({ scaleMargins: { top: 0.16, bottom: 0.16 } }); } catch {}
    }
    entry.fillPrims = (def.fills || []).map((f) => {
      const prim = new BandFill(() => this.fillArrays(entry, f), f);
      first.attachPrimitive(prim);
      return { prim, target: first };
    });
    if (!def.overlay) {
      const sessPrim = new SessionShading(this);
      first.attachPrimitive(sessPrim);
      entry.fillPrims.push({ prim: sessPrim, target: first });
    }
    if (isHidden(inst)) applyEntryVisibility(entry); // hidden with the eye button: stays hidden when rebuilt
  }

  fillArrays(entry, f) {
    if (!entry.out) return null;
    const n = entry.outLen ?? this.bars.length;
    const arr = (k) => entry.out[k] ?? (f.consts && k in f.consts ? this.constArray(f.consts[k], n) : null);
    const a = arr(f.from), b = arr(f.to);
    return a && b ? { a, b } : null;
  }

  removeEntrySeries(entry) {
    const was = this.rebuilding;
    this.rebuilding = true;
    try {
      for (const { prim, target } of entry.fillPrims || []) { try { target.detachPrimitive(prim); } catch { /* gone */ } }
      entry.fillPrims = [];
      entry.levelLines = [];
      try { entry.markersApi?.detach(); } catch { /* gone */ }
      entry.markersApi = null;
      try { entry.tradeMarkers?.detach(); } catch { /* gone */ }
      if (entry.tradeLines && entry.tradeTarget) { try { entry.tradeTarget.detachPrimitive(entry.tradeLines); } catch { /* gone */ } }
      entry.tradeMarkers = null;
      entry.tradeLines = null;
      entry.tradeTarget = null;
      for (const { api } of entry.series || []) { try { this.chart.removeSeries(api); } catch { /* gone */ } }
      entry.series = [];
    } finally {
      this.rebuilding = was;
    }
  }

  // --- built-in indicators ---------------------------------------------------------
  addBuiltinEntry(inst) {
    const def = INDICATORS[inst.type];
    inst.params = coerceParams(inst.params, def.params); // defaults for missing ones, each as its declared type
    const entry = { inst, def, series: [], out: null };
    this.createEntrySeries(entry);
    this.live.set(inst.id, entry);
    if (this.bars.length) this.computeAndSet(entry);
    return entry;
  }

  computeAndSet(entry) {
    if (entry.script) { entry.halted = false; this.runScript(entry, true); return; }
    if (entry.def?.vpvr) {
      entry.out = {};
      entry.outLen = this.bars.length;
      entry.vpvrPrim?.requestRedraw();
      return;
    }
    entry.out = entry.def.calc(this.bars, entry.inst.params, { tfSec: this.tf.sec });
    entry.outLen = this.bars.length;
    for (const { plot, api } of entry.series) {
      api.setData(this.bars.map((_, i) => this.seriesPoint(entry, plot, i)));
    }
  }

  // --- script indicators ---------------------------------------------------------------
  addScriptEntry(inst) {
    inst.params ||= {};
    const entry = { inst, script: true, def: null, series: [], out: null, sig: null, error: null, running: false, again: false, lastRun: 0, timer: null };
    this.live.set(inst.id, entry);
    this.runScript(entry, true);
    return entry;
  }

  hasScript(scriptId) {
    return [...this.live.values()].some((e) => e.script && e.inst.scriptId === scriptId);
  }

  addScript(scriptId) {
    const inst = { id: uid(), type: 'script', scriptId, params: {} };
    this.state.indicators.push(inst);
    this.addScriptEntry(inst).justAdded = true; // a strategy becomes the one on the chart (applyScriptResult)
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  /** Runs a script indicator in the worker; repeated calls while it runs are coalesced. */
  runScript(entry, now = false, liveTick = false) {
    if (!this.bars.length || this.destroyed) return;
    if (entry.halted && !now) return; // it timed out; wait for an edit instead of retrying on every tick
    if (entry.running) { entry.again = true; return; }
    const isInactive = VIEWS.size > 1 && !this.el.classList.contains('active');
    const minMs = liveTick
      ? (entry.def?.strategy ? (isInactive ? 4000 : STRATEGY_LIVE_MS) : (isInactive ? 2000 : SCRIPT_LIVE_MS))
      : SCRIPT_MIN_MS;
    const wait = now ? 0 : Math.max(0, minMs - (performance.now() - entry.lastRun));
    if (wait > 0) {
      if (!entry.timer) entry.timer = setTimeout(() => { entry.timer = null; this.runScript(entry, true); }, wait);
      return;
    }
    const script = scriptStore.get(entry.inst.scriptId);
    // A community script installed earlier on the static website must not run there: without the
    // app's server, its worker has no CSP to cut it off from the internet (see community.js).
    const blocked = script?.community && !canRunCommunity();
    if (!script || blocked) {
      entry.error = blocked ? t('chart.err.communityDesktopOnly') : t('chart.err.scriptDeleted');
      this.removeEntrySeries(entry);
      entry.sig = null;
      this.buildLegend();
      return;
    }
    entry.running = true;
    entry.lastRun = performance.now();
    const times = this.bars.map((b) => b.time);
    const dataGen = this.dataGen;
    const benchPromise = strategyNeedsBenchmark(script.code)
      ? this.loadBenchmarkBars(benchmarkSymbolFor(this.state.symbol))
      : Promise.resolve(null);
    const smPromise = strategyNeedsSmartMoney(script.code)
      ? this.loadSmartMoneySeries(this.state.symbol, this.bars, this.meta.tzOffset)
      : Promise.resolve(null);
    Promise.all([benchPromise, smPromise]).then(([benchmark, smartMoney]) => engine().run(
      script.code,
      this.bars,
      entry.inst.params,
      { tfSec: this.tf.sec, symbol: this.state.symbol, tzOffset: this.meta.tzOffset, strategy: entry.inst.strategy, benchmark, smartMoney },
      entry.inst.scriptId,
    ))
      .then((res) => {
        if (this.destroyed || this.live.get(entry.inst.id) !== entry) return;
        if (dataGen !== this.dataGen) { entry.again = true; return; } // computed on bars the chart no longer shows: run again
        const hadError = !!entry.error;
        entry.error = null;
        entry.name = script.name;
        this.applyScriptResult(entry, res, times, hadError);
      })
      .catch((err) => {
        if (this.destroyed || this.live.get(entry.inst.id) !== entry) return;
        if (err.restarted) { entry.again = true; return; } // another script hung; just try again
        entry.halted = !!err.halted; // timed out (scripts.js); the message is in the UI language
        entry.error = err.line ? t('chart.err.scriptLine', { line: err.line, message: err.message }) : err.message;
        this.buildLegend();
      })
      .finally(() => {
        entry.running = false;
        if (entry.again && !this.destroyed) { entry.again = false; this.runScript(entry); }
      });
  }

  applyScriptResult(entry, res, times, forceLegend) {
    const def = scriptDef(res);
    // Settings as the script now declares them: defaults for new inputs (so settings show them), and a
    // value saved for an input of another type (text last run, a number now…) is replaced, never reused.
    const params = coerceParams(entry.inst.params, def.params);
    const old = entry.inst.params || {};
    const changedParams = Object.keys(old).length !== def.params.length || def.params.some((p) => !Object.is(old[p.key], params[p.key]));
    entry.inst.params = params;
    const sig = JSON.stringify([def.overlay, def.plots.map((p) => [p.key, p.type, p.width]), def.levels, def.fills.map((f) => [f.from, f.to])]);
    const structural = sig !== entry.sig;
    if (structural) {
      this.removeEntrySeries(entry);
      entry.def = def;
      entry.sig = sig;
      this.createEntrySeries(entry);
    } else {
      entry.def = def;
      entry.series.forEach((s, k) => { s.plot = def.plots[k]; });
    }
    const prevOut = entry.out;
    const canDiff = !structural && prevOut && entry._prevTimesLen === times.length
      && times.length > 0 && entry._prevLastTime === times[times.length - 1]
      && entry._prevFirstTime === times[0];
    entry.out = Object.fromEntries(res.plots.map((p) => [p.key, p.values]));
    entry.outLen = times.length;
    entry._prevTimesLen = times.length;
    entry._prevFirstTime = times.length ? times[0] : null;
    entry._prevLastTime = times.length ? times[times.length - 1] : null;
    for (const { plot, api } of entry.series) {
      if (!structural && !entry.inst.colors?.[plot.key]) api.applyOptions({ color: plot.color });
      let incremental = false;
      if (canDiff) {
        const a = prevOut[plot.key], b = entry.out[plot.key];
        if (a && b && a.length === b.length && times.length >= 2) {
          incremental = true;
          const tail = times.length - 2;
          for (let i = 0; i < tail; i++) {
            if (!Object.is(a[i], b[i])) { incremental = false; break; }
          }
        }
      }
      if (incremental) {
        const start = Math.max(0, times.length - 2);
        for (let i = start; i < times.length; i++) {
          api.update(this.seriesPoint(entry, plot, i, times[i]), i < times.length - 1);
        }
      } else {
        api.setData(times.map((t, i) => this.seriesPoint(entry, plot, i, t)));
      }
    }
    // Markers go on the price series for overlays, else on the script's own first plot.
    const target = def.overlay ? this.main : entry.series[0]?.api;
    if (res.markers.length && target) {
      if (!entry.markersApi || entry.markersTarget !== target) {
        try { entry.markersApi?.detach(); } catch { /* gone */ }
        entry.markersApi = LWC.createSeriesMarkers(target, []);
        entry.markersTarget = target;
      }
      // In bar order (script-sanitize.js sorts them) and never past the bars this run had.
      entry.markerData = res.markers.filter((m) => times[m.i] != null)
        .map((m) => ({ time: times[m.i], position: m.position, shape: m.shape, color: m.color, text: m.text, size: m.size }));
    } else {
      entry.markerData = [];
    }
    syncMarkers(entry);
    let strategyChanged = false;
    if (res.strategy) {
      const s = res.strategy.summary || {};
      const lastTr = res.strategy.trades?.[res.strategy.trades.length - 1];
      const stratSig = `${res.strategy.trades?.length || 0}|${res.strategy.markers?.length || 0}|${s.trades}|${s.netProfit}|${s.netProfitPct}|${s.openProfit ?? ''}|${lastTr?.entryIndex ?? ''}|${lastTr?.exitIndex ?? ''}|${lastTr?.pnl ?? ''}|${!!entry.offChart}|${times.length}`;
      if (structural || entry.justAdded || forceLegend || stratSig !== entry._stratSig) {
        entry._stratSig = stratSig;
        strategyChanged = true;
        this.applyStrategy(entry, res.strategy, times);
      } else {
        entry.report = res.strategy;
        entry.times = times;
      }
    }
    // A strategy just added becomes the one on the chart (once its first run shows it's a strategy).
    if (entry.justAdded && res.strategy) this.state.activeStrategy = entry.inst.id;
    entry.justAdded = false;
    if (res.strategy && this.applyStrategyFocus()) { forceLegend = true; strategyChanged = true; }
    this._legendVer = (this._legendVer || 0) + 1;
    if (structural || forceLegend) this.buildLegend();
    else this.updateLegend(this.lastCrosshair, true);
    if (changedParams) this.hooks.onChange?.(this);
    if (res.strategy && strategyChanged) this.hooks.onStrategy?.(this, entry);
  }

  /** Trade markers and entry→exit lines on the price series for a backtest result. */
  applyStrategy(entry, report, times) {
    entry.report = report;
    entry.times = times;
    this.drawStrategy(entry);
  }

  /** The Strategy Tester's date-range test of this strategy while the tester shows it, if it's of this chart's symbol and timeframe. */
  rangeShown(entry) {
    const rg = entry.rangeShown;
    return rg && rg.viewKey === `${this.state.symbol}|${this.tf.id}` ? rg : null;
  }

  /**
   * Shows the Strategy Tester's date-range test of strategy `id` on the chart (its trades and numbers),
   * or, with null, the strategy's own result on the chart's bars again. The tester shows one or the
   * other; the chart shows the same.
   */
  showStrategyRange(id, result) {
    const entry = this.live.get(id);
    if (!entry || (entry.rangeShown || null) === (result || null)) return;
    entry.rangeShown = result || null;
    this.drawStrategy(entry);
    this.updateLegend(this.lastCrosshair);
  }

  /**
   * A strategy's trades on the chart: entry and exit markers, and lines from one to the other. From its
   * result on the chart's bars, or from the date-range test the tester shows: those trades on the bars
   * the chart has, by time (older ones appear as scrolling back loads their bars; this runs again after
   * every run of the strategy, so after every load too).
   */
  drawStrategy(entry) {
    if (!this.main || !entry.report) return;
    const rg = this.rangeShown(entry);
    const report = rg ? rg.report : entry.report;
    let timeAt = (i) => entry.times[i];
    let indexAt = (i) => (entry.times[i] != null ? i : null);
    if (rg) {
      const index = new Map(this.bars.map((b, k) => [b.time, k]));
      timeAt = (i) => (index.has(rg.times[i]) ? rg.times[i] : null);
      indexAt = (i) => index.get(rg.times[i]) ?? null;
    }
    if (!entry.tradeMarkers || entry.tradeTarget !== this.main) {
      try { entry.tradeMarkers?.detach(); } catch { /* gone */ }
      if (entry.tradeLines && entry.tradeTarget) { try { entry.tradeTarget.detachPrimitive(entry.tradeLines); } catch { /* gone */ } }
      entry.tradeMarkers = LWC.createSeriesMarkers(this.main, []);
      entry.tradeLines = new TradeLines(() => entry.tradeLineData);
      this.main.attachPrimitive(entry.tradeLines);
      entry.tradeTarget = this.main;
    }
    const SHORT = {
      'Take profit': 'TP', 'Stop loss': 'SL', Stop: t('chart.mk.stop'), 'Trailing stop': t('chart.mk.trail'),
      Reverse: t('chart.mk.reverse'), Close: t('chart.mk.close'),
    };
    const markers = report.markers.filter((m) => timeAt(m.i) != null).map((m) => {
      const long = m.side === 'long';
      if (m.kind === 'entry') {
        return { time: timeAt(m.i), position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : 'arrowDown', color: long ? '#4FA3F7' : '#EC5246', text: m.id };
      }
      return { time: timeAt(m.i), position: long ? 'aboveBar' : 'belowBar', shape: long ? 'arrowDown' : 'arrowUp', color: '#E040FB', text: (Object.hasOwn(SHORT, m.reason) && SHORT[m.reason]) || m.reason };
    });
    markers.sort((a, b) => a.time - b.time);
    entry.tradeMarkerData = markers;
    entry.tradeLines.setHidden(isHidden(entry.inst) || !!entry.offChart);
    syncMarkers(entry);
    const trades = [];
    for (const tr of report.trades) {
      const ei = indexAt(tr.entryIndex), xi = indexAt(tr.exitIndex);
      if (ei != null && xi != null) trades.push({ ei, ep: tr.entryPrice, xi, xp: tr.exitPrice, win: tr.pnl > 0 });
    }
    entry.tradeLineData = { trades };
  }

  /** Strategy entries on this chart (for the Strategy Tester). */
  strategies() { return [...this.live.values()].filter((e) => e.def?.strategy); }

  /**
   * The one strategy shown on the chart: the one picked in the Strategy Tester, or the last added. The
   * others stay (they run, and the tester lists them) but draw nothing and have no legend row.
   */
  activeStrategy() {
    const all = this.strategies();
    return all.find((e) => e.inst.id === this.state.activeStrategy) || all[all.length - 1] || null;
  }

  setActiveStrategy(id) {
    if (!this.live.get(id)?.def?.strategy || id === this.activeStrategy()?.inst.id) return;
    this.state.activeStrategy = id;
    this.applyStrategyFocus();
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  /** Shows the active strategy on the chart and hides the others. → whether any changed. */
  applyStrategyFocus() {
    const active = this.activeStrategy();
    let changed = false;
    for (const e of this.strategies()) {
      const off = e !== active;
      if (!!e.offChart === off) continue;
      e.offChart = off;
      changed = true;
      applyEntryVisibility(e);
    }
    // For the legend's count, which reads only this (it never touches the chart or its entries).
    this.offChartIds = new Set(this.strategies().filter((e) => e.offChart).map((e) => e.inst.id));
    return changed;
  }

  setStrategyProps(id, props) {
    const entry = this.live.get(id);
    if (!entry) return;
    entry.inst.strategy = props;
    entry.halted = false;
    this.runScript(entry, true);
    this.hooks.onChange?.(this);
  }

  setScriptParams(id, patch) {
    const entry = this.live.get(id);
    if (!entry || !patch || typeof patch !== 'object') return;
    entry.inst.params = { ...(entry.inst.params || {}), ...patch };
    entry.halted = false;
    this.runScript(entry, true);
    this.hooks.onChange?.(this);
  }

  /** Scrolls the chart to show bars a..b (e.g. one backtest trade). */
  focusBars(a, b) {
    const pad = Math.max(10, Math.round((b - a) * 0.6));
    this.chart.timeScale().setVisibleLogicalRange({ from: a - pad, to: b + pad });
  }

  /** focusBars by time (a trade of a date-range backtest). False when the chart hasn't loaded that far back. */
  focusTimes(t1, t2) {
    const a = this.indexAtOrBefore(t1);
    if (a < 0 || this.bars[a].time < t1 - this.tf.sec) return false;
    this.focusBars(a, Math.max(a, this.indexAtOrBefore(t2)));
    return true;
  }

  async loadBenchmarkBars(benchSymbol) {
    if (!benchSymbol || !this.tf) return null;
    if (benchSymbol.toUpperCase() === String(this.state.symbol || '').toUpperCase()) {
      return this.bars.map((b) => ({ time: b.time, close: b.close }));
    }
    this._benchCache ||= new Map();
    const key = `${benchSymbol}|${this.tf.id}`;
    const hit = this._benchCache.get(key);
    if (hit && Date.now() - hit.at < 120000) return hit.bars;
    try {
      const f = createFeed(benchSymbol, this.tf);
      const init = await f.loadInitial();
      f.close?.();
      const bars = (init?.bars || []).map((b) => ({ time: b.time, close: b.close }));
      this._benchCache.set(key, { at: Date.now(), bars });
      return bars;
    } catch {
      return null;
    }
  }

  async loadSmartMoneySeries(symbol, bars, tzOffset = 0) {
    if (!symbol || !Array.isArray(bars) || !bars.length) return null;
    this._smSeriesCache ||= new Map();
    const off = Number.isFinite(tzOffset) ? tzOffset : 0;
    const firstBar = bars[0];
    const lastBar = bars[bars.length - 1];
    const fromSec = Math.floor(Number.isFinite(firstBar?.utcTime) ? firstBar.utcTime : (firstBar.time - off));
    const toSec = Math.floor(Number.isFinite(lastBar?.utcTime) ? lastBar.utcTime : (lastBar.time - off));
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec <= 0) return null;
    const key = `${symbol}|${Math.floor(fromSec / 21600)}|${Math.floor(toSec / 3600)}`;
    const hit = this._smSeriesCache.get(key);
    if (hit && Date.now() - hit.at < 120000) return hit.data;
    try {
      const fetchOnce = async (force = false) => {
        const q = new URLSearchParams({ symbol, from: String(fromSec), to: String(toSec) });
        return fetch(apiUrl(`api/modules/smart-money/series?${q}`), {
          credentials: 'same-origin',
          headers: await authHeaders({}, { force }),
        });
      };
      let res = await fetchOnce(false);
      if (res.status === 401 || res.status === 403) res = await fetchOnce(true);
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        this._smSeriesCache.set(key, { at: Date.now(), data });
        return data;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Backtests one of this chart's strategies over other bars (a date range): its code, inputs and
   * properties as on the chart, in a worker of its own (the chart's keeps running), without plots.
   * → the engine's result (its `strategy` is the report).
   */
  async backtestBars(id, bars, { timeoutMs, meta = {} } = {}) {
    const entry = this.live.get(id);
    const script = entry && scriptStore.get(entry.inst.scriptId);
    if (!script) return Promise.reject(new Error(t('chart.err.scriptDeleted')));
    if (script.community && !canRunCommunity()) return Promise.reject(new Error(t('chart.err.communityDesktopOnly')));
    const [benchmark, smartMoney] = await Promise.all([
      strategyNeedsBenchmark(script.code)
        ? this.loadBenchmarkBars(benchmarkSymbolFor(this.state.symbol))
        : Promise.resolve(null),
      strategyNeedsSmartMoney(script.code)
        ? this.loadSmartMoneySeries(this.state.symbol, bars, meta.tzOffset)
        : Promise.resolve(null),
    ]);
    return engine().run(script.code, bars, entry.inst.params,
      { tfSec: this.tf.sec, symbol: this.state.symbol, tzOffset: meta.tzOffset, strategy: entry.inst.strategy, benchmark, smartMoney, noPlots: true },
      `range:${entry.inst.scriptId}`, { timeoutMs });
  }

  // --- rebuild everything ------------------------------------------------------------
  removeIndicatorSeries(entry) {
    this.live.delete(entry.inst.id);
    clearTimeout(entry.timer);
    this.removeEntrySeries(entry);
  }

  /** Recreate every series in z-order: volume behind price, other overlays on top. */
  rebuildSeries() {
    this.hoveredAlertId = null;
    this.priceAxisActions?.close();
    this.shiftMeasure?.cancel();
    this.rebuilding = true;
    try {
      for (const entry of [...this.live.values()]) this.removeIndicatorSeries(entry);
      if (this.main) {
        this.main.detachPrimitive(this.drawings);
        this.main.detachPrimitive(this.countdown);
        this.main.detachPrimitive(this.sessionShading);
        this.alertLines = []; this.extLine = null; this.rthCloseLine = null;
        try { this.chart.removeSeries(this.main); } catch { /* gone */ }
        this.main = null;
      }
      for (const inst of this.state.indicators) if (inst.type === 'volume') this.addBuiltinEntry(inst);
      this.createMainSeries();
      for (const inst of this.state.indicators) {
        if (inst.type === 'volume') continue;
        if (inst.type === 'script') this.addScriptEntry(inst); else this.addBuiltinEntry(inst);
      }
      if (this.bars.length) this.renderAll(false);
    } finally {
      this.rebuilding = false;
    }
    this.buildLegend();
  }

  // --- public actions (called by the app shell) ----------------------------------------
  setSymbol(full) {
    if (full === this.state.symbol) return;
    this.state.symbol = full;
    this.load();
    this.hooks.onSymbol?.(this, full);
  }

  /** Any timeframe: '45m', '4h', or typed forms such as '45', '240', 'D' (see timeframes.js). */
  setTimeframe(tf) {
    const id = tfIdOf(tf);
    if (!id || id === this.state.tf) return;
    this.state.tf = id;
    this.load();
    this.hooks.onTimeframe?.(this, id);
  }

  setChartType(type) {
    this.state.chartType = type;
    this.rebuildSeries();
    this.hooks.onChange?.(this);
  }

  setLogScale(on) {
    this.priceAxisActions?.close();
    this.state.logScale = on;
    this.applyScaleMode();
    this.hooks.onChange?.(this);
  }

  addIndicator(type) {
    const def = INDICATORS[type];
    const list = this.state.indicators;
    if (type === 'volume' && list.some((i) => i.type === 'volume')) return false;
    const inst = { id: uid(), type, params: defaultParams(type), colors: {} };
    for (const plot of def.plots) {
      if (plot.color !== 'auto') continue;
      const used = new Set(list.flatMap((i) => Object.values(i.colors || {})));
      inst.colors[plot.key] = PALETTE.find((c) => !used.has(c)) || PALETTE[list.length % PALETTE.length];
    }
    list.push(inst);
    if (type === 'volume') this.rebuildSeries();
    else { this.addBuiltinEntry(inst); this.buildLegend(); }
    this.hooks.onChange?.(this);
    return true;
  }

  /** The legend's eye button: hide or show an indicator on the chart without removing it. */
  setIndicatorHidden(id, hidden) {
    const entry = this.live.get(id);
    if (!entry) return;
    setHiddenFlag(entry.inst, hidden);
    applyEntryVisibility(entry);
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  /** Hides or shows every indicator and strategy at once (issue #19); each keeps its own eye. */
  setAllIndicatorsHidden(hidden) {
    for (const entry of this.live.values()) {
      setHiddenFlag(entry.inst, hidden);
      applyEntryVisibility(entry);
    }
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  /** Replaces every indicator and strategy at once (an indicator template, #43). */
  setIndicators(indicators, activeStrategy = null) {
    if (settings.view === this) closeSettings();
    const s = normalizeChartState({ indicators });
    this.state.indicators = s.indicators;
    this.state.activeStrategy = s.indicators.some((i) => i.id === activeStrategy) ? activeStrategy : null;
    this.rebuildSeries();
    this.applyStrategyFocus();
    this.hooks.onChange?.(this);
  }

  removeIndicator(id) {
    const entry = this.live.get(id);
    if (!entry) return;
    this.removeIndicatorSeries(entry);
    this.state.indicators = this.state.indicators.filter((i) => i.id !== id);
    if (this.state.activeStrategy === id) this.state.activeStrategy = null; // the last one left takes its place
    this.applyStrategyFocus();
    if (settings.view === this) closeSettings();
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  setTool(tool) { this.priceAxisActions?.close(); this.shiftMeasure.cancel(); this.drawings.setTool(tool); }
  cancelDrawing() { return this.drawings.cancel(); }
  deleteSelectedDrawing() { return this.drawings.deleteSelected(); }
  duplicateSelectedDrawing() { return this.drawings.duplicateSelected(); }
  undoDrawing() { return this.drawings.undo(); }
  redoDrawing() { return this.drawings.redo(); }
  clearDrawings() { this.drawings.clearAll(); }

  setActive(on) { if (!on) this.priceAxisActions?.close(); this.el.classList.toggle('active', on); }

  /** Shows a crosshair aligned to another chart's hovered bar (or UTC timestamp), or hides it. */
  showCrosshairAt(target) {
    if (target == null || !this.bars.length || !this.main) {
      this.chart.clearCrosshairPosition();
      this.updateLegend(null);
      return;
    }
    const i = findCrosshairIndex(this.bars, this.tf, this.meta.tzOffset || 0, target);
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const offScreen = range && (i < Math.floor(range.from) || i > Math.ceil(range.to));
    if (i < 0 || offScreen) { this.chart.clearCrosshairPosition(); this.updateLegend(null); return; }
    const p = this.mainPoint(i);
    this.chart.setCrosshairPosition(p.close ?? p.value, p.time, this.main);
    this.updateLegend({ time: p.time });
  }

  /** Price-alert lines for this chart's symbol. */
  setAlerts(list) {
    this.alertList = list;
    this.applyAlertLines();
    this.applyExtLine();
  }

  applyAlertLines() {
    if (!this.main) return;
    for (const l of this.alertLines) { try { this.main.removePriceLine(l); } catch { /* gone */ } }
    // Dense 1px dots merge visually at fractional DPI and under the hover guide.
    // Keep the saved "dotted" id, but render separated, two-pixel dots for clear price levels.
    const styles = { solid: LWC.LineStyle.Solid, dashed: LWC.LineStyle.Dashed, dotted: LWC.LineStyle.SparseDotted };
    this.alertLines = this.alertList
      .filter((a) => a.active && a.symbol === this.state.symbol)
      .map((a) => ({ alert: a, line: alertLineStyle(a.line) }))
      .filter(({ line }) => line.visible)
      .map(({ alert, line }) => this.main.createPriceLine({
        id: `${ALERT_LINE_ID_PREFIX}${alert.id}`, price: alert.price, color: line.color, lineWidth: line.style === 'dotted' ? 2 : 1,
        lineStyle: styles[line.style], axisLabelVisible: true, title: t('chart.alertLine'),
      }));
  }

  /** Latest pre-market / after-hours / overnight trade of a stock, or null during the regular session. */
  toggleExtendedHours() {
    extendedHours.on = !extendedHours.on;
    for (const v of VIEWS) {
      v.syncExtButton();
      if (!v.isCrypto) {
        v.load();
      }
    }
  }

  syncExtButton() {
    const btn = this.q('.ext-toggle');
    const on = extendedHours.on;
    if (btn) {
      btn.hidden = true;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? 'Extended Hours: ON (click for RTH only)' : 'Extended Hours: OFF (click for Pre/Post)';
      const rightW = this.chart?.priceScale?.('right')?.width?.() || 60;
      btn.style.right = `${rightW + 8}px`;
      const gbtn = this.q('.goto-btn');
      if (gbtn) gbtn.style.right = `${rightW + (this.isCrypto ? 8 : 52)}px`;
      const gpop = this.q('.goto-pop');
      if (gpop) gpop.style.right = `${rightW + 8}px`;
    }
    this.syncSessionBadge();
    this.sessionShading?.updateAllViews?.();
    for (const entry of this.live.values()) {
      for (const { prim } of entry.fillPrims || []) prim?.updateAllViews?.();
    }
  }

  syncSessionBadge() {
    const badge = this.q('.lg-sess');
    if (!badge) return;
    if (!isUsSessionSymbol(this.state.symbol)) {
      badge.hidden = true;
      return;
    }
    const sess = currentUsMarketSession();
    const meta = sessionBadgeMeta(sess);
    const on = extendedHours.on;
    const icon = meta.id === 'pre'
      ? '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
      : (meta.id === 'post' || meta.id === 'overnight')
        ? '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M11.6 10.6A5.2 5.2 0 0 1 5.4 4.4a5.2 5.2 0 0 1 .5-2.2 5.8 5.8 0 1 0 7.9 7.9 5.2 5.2 0 0 1-2.2.5z" fill="currentColor"/></svg>'
        : '<span class="lg-sess-dot" aria-hidden="true"></span>';
    badge.className = `lg-sess lg-sess-${meta.tone}${on ? ' on' : ''}`;
    badge.innerHTML = `${icon}<span>${on ? 'EXT' : 'RTH'}</span>`;
    badge.hidden = false;
    badge.setAttribute('aria-pressed', String(on));
    badge.title = `${meta.label} · Market Session Layer ${on ? 'ON' : 'OFF'} (click to toggle Extended Hours)`;
  }

  toggleGoToDate() {
    if (window.__openGoToDate) { window.__openGoToDate(); return; }
    const pop = this.q('.goto-pop');
    const input = this.q('.goto-input');
    if (!pop || !input) return;
    if (!pop.hidden) { pop.hidden = true; return; }
    if (this.bars.length) {
      const r = this.chart.timeScale().getVisibleLogicalRange();
      const mid = r ? Math.max(0, Math.min(this.bars.length - 1, Math.round((r.from + r.to) / 2))) : this.bars.length - 1;
      input.value = new Date(this.bars[mid].time * 1000).toISOString().slice(0, 16);
    }
    pop.hidden = false;
    input.focus();
  }

  async jumpToDate(value) {
    const pop = this.q('.goto-pop');
    if (pop) pop.hidden = true;
    const target = value ? Date.parse(`${value}:00Z`) / 1000 : NaN;
    if (!Number.isFinite(target) || !this.bars.length) return;
    const gen = this.loadGen;
    const from = target - 200 * this.tf.sec;
    for (let k = 0; k < 20 && this.feed?.canLoadMore && this.bars[0].time > target; k++) {
      const added = await this.loadOlder({ from });
      if (gen !== this.loadGen || this.destroyed || !added) break;
    }
    if (gen !== this.loadGen || this.destroyed || !this.bars.length) return;
    let i = this.indexAtOrBefore(target);
    if (i < 0) i = 0;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const width = range ? Math.max(30, range.to - range.from) : 150;
    this.chart.timeScale().setVisibleLogicalRange({ from: i - width * 0.5, to: i + width * 0.5 });
  }

  setExtended(x) {
    if (x && this.replay) return;
    if (x && isUsSessionSymbol(this.state.symbol) && isUsRthNow()) {
      if (!this.ext) return;
      x = null;
    }
    if (!x && !this.ext) return;
    const label = !x ? '' : x.session === 0 ? 'Pre' : x.session === 2 ? 'Post' : 'Overnight';
    if (x && this.ext?.price === x.price && this.ext.label === label) return;
    this.ext = x ? { ...x, label } : null;
    this.applyExtLine();
    this.updateLegend(this.lastCrosshair);
  }

  applyExtLine() {
    if (!this.main) return;
    const isUsEq = isUsSessionSymbol(this.state.symbol);
    const session = isUsEq ? currentUsMarketSession() : 'rth';
    const activeBar = (this.state.chartType === 'heikin' && this.ha?.length)
      ? this.ha[this.ha.length - 1]
      : this.lastBar;
    const barColor = (!activeBar || activeBar.close >= activeBar.open) ? CANDLES.up : CANDLES.down;
    const plan = resolvePriceLineState({
      isUsEquity: isUsEq,
      isCrypto: this.isCrypto,
      isReplay: !!this.replay,
      session,
      barColor,
      metaPrice: this.meta?.price,
      ext: this.ext,
    });
    if (plan.clearExt && this.ext) this.ext = null;
    const opts = plan.extLine && {
      price: plan.extLine.price,
      color: plan.extLine.color,
      lineWidth: 1,
      lineStyle: LWC.LineStyle.Dashed,
      axisLabelVisible: true,
      axisLabelColor: plan.extLine.axisLabelColor,
      axisLabelTextColor: plan.extLine.axisLabelTextColor,
      title: t(`chart.ext.${plan.extLine.key}Short`),
    };
    const extSig = opts ? `${opts.price}|${opts.color}|${opts.title}` : '';
    if (this.extLine && opts) {
      if (this._lastExtSig !== extSig) { this._lastExtSig = extSig; this.extLine.applyOptions(opts); }
    } else {
      this._lastExtSig = extSig;
      if (this.extLine) { try { this.main.removePriceLine(this.extLine); } catch { /* gone */ } this.extLine = null; }
      if (opts) this.extLine = this.main.createPriceLine(opts);
    }
    const closeOpts = plan.rthCloseLine && {
      price: plan.rthCloseLine.price,
      color: plan.rthCloseLine.color,
      lineWidth: 1,
      lineStyle: LWC.LineStyle.Dashed,
      axisLabelVisible: true,
      axisLabelColor: plan.rthCloseLine.axisLabelColor,
      axisLabelTextColor: plan.rthCloseLine.axisLabelTextColor,
      title: plan.rthCloseLine.title,
    };
    const rthSig = closeOpts ? `${closeOpts.price}|${closeOpts.color}|${closeOpts.title}` : '';
    if (this.rthCloseLine && closeOpts) {
      if (this._lastRthSig !== rthSig) { this._lastRthSig = rthSig; this.rthCloseLine.applyOptions(closeOpts); }
    } else {
      this._lastRthSig = rthSig;
      if (this.rthCloseLine) { try { this.main.removePriceLine(this.rthCloseLine); } catch { /* gone */ } this.rthCloseLine = null; }
      if (closeOpts) this.rthCloseLine = this.main.createPriceLine(closeOpts);
    }
    const seriesPatch = {};
    if (this._lastPriceLineVisible !== plan.priceLineVisible) {
      this._lastPriceLineVisible = plan.priceLineVisible;
      seriesPatch.priceLineVisible = plan.priceLineVisible;
    }
    if (this._lastPriceLineColor !== plan.priceLineColor) {
      this._lastPriceLineColor = plan.priceLineColor;
      seriesPatch.priceLineColor = plan.priceLineColor;
    }
    const hideLastValue = !plan.lastValueVisible;
    if (this._lastValueHidden !== hideLastValue) {
      this._lastValueHidden = hideLastValue;
      seriesPatch.lastValueVisible = plan.lastValueVisible;
    }
    if (Object.keys(seriesPatch).length) this.main.applyOptions(seriesPatch);
  }

  /** Autoscale that also fits the extended-hours price, so its line can't sit off-screen. */
  autoscaleWithExt = (original) => {
    const res = original();
    const p = this.ext?.price;
    if (!res?.priceRange || !Number.isFinite(p)) return res;
    // Only while the latest bar is on screen; scrolled into history it would squash the candles.
    const r = this.chart.timeScale().getVisibleLogicalRange();
    if (!r || r.to < this.bars.length - 1) return res;
    return {
      ...res,
      priceRange: { minValue: Math.min(res.priceRange.minValue, p), maxValue: Math.max(res.priceRange.maxValue, p) },
    };
  };

  screenshot() {
    const canvas = this.chart.takeScreenshot(true);
    const ctx = canvas.getContext('2d');
    const scale = canvas.width / this.chartEl.clientWidth;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.font = '600 14px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = THEMES[currentTheme].strong;
    ctx.fillText(`${this.ticker} · ${this.tf.label} · ${this.meta.exchange || ''}`, 12, 22);
    ctx.restore();
    canvas.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${this.ticker.replace(/[^\w.-]/g, '')}_${this.state.tf}_${new Date().toISOString().slice(0, 10)}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }

  destroy() {
    this.priceAxisActions?.destroy();
    this.shiftMeasure.destroy();
    this.destroyed = true;
    clearInterval(this.replay?.timer);
    VIEWS.delete(this);
    _syncSessionWatcher();
    this.loadGen++;
    this.feed?.close();
    this.feed = null;
    for (const e of this.compareEntries.values()) e.feed?.close();
    for (const e of this.live.values()) clearTimeout(e.timer);
    clearTimeout(this.flushTimer);
    if (this._legendRaf) { cancelAnimationFrame(this._legendRaf); this._legendRaf = 0; }
    if (this._paneLegendRaf) { cancelAnimationFrame(this._paneLegendRaf); this._paneLegendRaf = 0; }
    this.resizeObserver.disconnect();
    if (settings.view === this) closeSettings();
    if (drawTpl.view === this) { closeDrawTemplates(); drawTpl.view = null; }
    // A live chart usually has a redraw queued for the next frame, and disposing it under that
    // redraw throws "Object is disposed" (seen when going from 8 charts to 1). Detach it now and
    // dispose it two frames later, after any queued redraw has run.
    this.el.remove();
    const chart = this.chart;
    requestAnimationFrame(() => requestAnimationFrame(() => { try { chart.remove(); } catch { /* already gone */ } }));
  }

  // --- compare symbols -----------------------------------------------------------------
  addCompare(full) {
    if (full === this.state.symbol || this.state.compares.some((c) => c.symbol === full)) return false;
    const used = new Set(this.state.compares.map((c) => c.color));
    const c = { symbol: full, color: COMPARE_COLORS.find((x) => !used.has(x)) || COMPARE_COLORS[0] };
    this.state.compares.push(c);
    this.startCompare(c);
    this.applyScaleMode();
    this.buildLegend();
    this.hooks.onChange?.(this);
    return true;
  }

  removeCompare(full) {
    const e = this.compareEntries.get(full);
    if (e) this.stopCompare(e);
    this.state.compares = this.state.compares.filter((c) => c.symbol !== full);
    this.applyScaleMode();
    this.buildLegend();
    this.hooks.onChange?.(this);
  }

  startCompare(c) {
    const entry = { c, feed: null, bars: [], tz: 0, lastPrice: null, error: null };
    entry.series = this.chart.addSeries(LWC.LineSeries, {
      color: c.color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, crosshairMarkerRadius: 3,
    }, 0);
    this.compareEntries.set(c.symbol, entry);
    this.loadCompare(entry);
  }

  loadCompare(entry) {
    entry.feed?.close();
    const feed = createFeed(entry.c.symbol, this.tf);
    entry.feed = feed;
    entry.lastPrice = null;
    feed.loadInitial().then((res) => {
      if (entry.feed !== feed) return;
      entry.bars = res.bars;
      entry.tz = res.meta?.tzOffset || 0;
      entry.error = null;
      this.renderCompare(entry);
      feed.subscribe({
        bars: (b) => {
          for (const nb of b) {
            const last = entry.bars[entry.bars.length - 1];
            if (!last || nb.time > last.time) entry.bars.push(nb);
            else if (nb.time === last.time) entry.bars[entry.bars.length - 1] = nb;
          }
          if (!this.replay) this.markDirty(this.bars.length - 1);
        },
        tick: (t) => { entry.lastPrice = t.price; if (!this.replay) this.markDirty(this.bars.length - 1); },
        status: () => {},
      });
    }).catch((err) => {
      if (entry.feed !== feed) return;
      entry.error = err.message;
      this.buildLegend();
    });
  }

  stopCompare(entry) {
    entry.feed?.close();
    entry.feed = null;
    try { this.chart.removeSeries(entry.series); } catch { /* gone */ }
    this.compareEntries.delete(entry.c.symbol);
  }

  /** Aligns the compare symbol to this chart's bars (its last close at or before each bar). */
  renderCompare(entry) {
    const n = this.bars.length;
    if (!entry.bars.length || !n) { entry.series.setData([]); return; }
    const off = (this.meta.tzOffset || 0) - entry.tz;
    const cb = entry.bars;
    const data = new Array(n);
    let j = -1;
    for (let i = 0; i < n; i++) {
      const t = this.bars[i].time - off;
      while (j + 1 < cb.length && cb[j + 1].time <= t) j++;
      data[i] = j >= 0 ? { time: this.bars[i].time, value: cb[j].close } : { time: this.bars[i].time };
    }
    if (!this.replay && entry.lastPrice != null && j === cb.length - 1) data[n - 1] = { time: this.bars[n - 1].time, value: entry.lastPrice };
    entry.series.setData(data);
    entry.value = data[n - 1]?.value;
  }

  // --- loading -----------------------------------------------------------------
  setStatus(s) {
    if (s !== 'replay') this.feedStatus = s;
    this.status = this.replay ? 'replay' : s === 'replay' ? this.feedStatus || 'connecting' : s;
    this.hooks.onStatus?.(this);
  }

  async load() {
    this.hoveredAlertId = null;
    this.priceAxisActions?.close();
    this.shiftMeasure.cancel();
    const gen = ++this.loadGen;
    if (this.replay?.managed) this.hooks.onReplayAction?.(this, 'pause');
    else this.pauseReplay();
    this.feed?.close();
    this.feed = null;
    if (settings.view === this) closeSettings();
    this.q('.hist-ask').hidden = true;
    this.q('.hist-hint').hidden = true;
    this.historyEnd = null;
    this.histAsk = null;
    this.histDeclined = false;
    this.q('.overlay.loading').hidden = false;
    this.showError(null);
    this.setStatus('connecting');
    this.updateTitle();
    this.hooks.onChange?.(this);

    const tf = this.tf;
    const f = createFeed(this.state.symbol, tf);
    try {
      const res = await f.loadInitial();
      if (gen !== this.loadGen) { f.close(); return; }
      if (!res.bars?.length) throw new Error(t('chart.err.noData'));
      this.meta = { tzOffset: 0, ...res.meta };
      let bars = res.bars;
      let windowMore = null;
      if (this.replay && f.loadWindow && bars[0].time - (this.meta.tzOffset || 0) > this.replay.clock) {
        // Replaying far back (another timeframe): a window of downloaded history around that moment.
        const w = await f.loadWindow(this.replay.clock + (this.meta.tzOffset || 0) - 300 * tf.sec).catch(() => null);
        if (gen !== this.loadGen) { f.close(); return; }
        if (w?.bars.length) { bars = w.bars; windowMore = w.more; }
      }
      if (this.replay && windowMore == null) {
        // Replaying: fetch older candles until the replay's date is covered (a lower timeframe
        // starts with less history), then continue at that moment.
        const tz = this.meta.tzOffset || 0;
        for (let k = 0; k < 25 && f.canLoadMore && bars[0].time - tz + tf.sec > this.replay.clock; k++) {
          const older = await f.loadOlder(bars[0].time, { from: this.replay.clock + tz - 300 * tf.sec }).catch(() => []);
          if (gen !== this.loadGen) { f.close(); return; }
          if (!older.length) break;
          bars = older.concat(bars);
        }
      }
      this.bars = bars;
      this.lastUpdateAt = Date.now();
      this.feed = f;
      if (this.replay) {
        this.replay.more = !!windowMore;
        this.resumeReplayOn(bars);
      }
      this.main.applyOptions({ priceFormat: this.priceFormat() });
      for (const entry of this.live.values()) {
        if (!entry.def) continue;
        for (const { api } of entry.series) api.applyOptions({ priceFormat: this.indicatorFormat(entry.def) });
      }
      if (this.state.chartType === 'baseline') this.main.applyOptions({ baseValue: { type: 'price', price: this.baselinePrice() } });
      if (this.state.chartType === 'columns') this.main.applyOptions({ base: this.columnsBase() });
      this.drawings.setContext(this.state.symbol, tf.sec);
      this.renderAll(true);
      this.updateTitle();
      this.applyAlertLines();
      this.applyExternalMarkers();
      if (this.pendingReplayTime != null) {
        const queued = this.pendingReplayTime;
        this.pendingReplayTime = null;
        const rpRes = this.setReplayTimestamp(queued);
        this.hooks.onReplayTimestampApplied?.(this, rpRes);
      }
      this.el.dataset.symbol = this.state.symbol || '';
      this.el.dataset.tf = this.state.tf || '';
      this.setExtended(null); // a new symbol starts without an extended-hours price
      if (!this.replay && isUsSessionSymbol(this.state.symbol)) {
        const cleanSym = String(this.state.symbol || '').split(':').pop().replace(/^US\./i, '');
        if (cleanSym && !/[=^]|-USD$/i.test(cleanSym)) {
          fetch(`/api/yahoo/quotes?symbols=${encodeURIComponent(cleanSym)}`)
            .then((r) => (r.ok ? r.json() : []))
            .then((rows) => {
              const q = Array.isArray(rows) ? rows[0] : null;
              if (!q || this.feed !== f || this.replay) return;
              if (q.name && (!this.meta.name || this.meta.name.toUpperCase() === this.meta.symbol?.toUpperCase() || this.meta.name.toUpperCase() === cleanSym.toUpperCase())) {
                this.meta.name = q.name;
                this.updateTitle();
              }
              if (Number.isFinite(q.price)) {
                this.meta.price = q.price;
                this.applyExtLine();
              }
              if (Number.isFinite(q.extPrice) && !isUsRthNow()) {
                const sess = q.extSession || currentUsMarketSession();
                const session = sess === 'pre' ? 0 : sess === 'overnight' ? 3 : 2;
                this.setExtended({ price: q.extPrice, session, time: Math.floor(Date.now() / 1000) });
              }
            })
            .catch(() => {});
        }
      }
      for (const e of this.compareEntries.values()) this.loadCompare(e);
      this.hooks.onLoad?.(this);
      this.hooks.onChange?.(this);
      f.subscribe({
        bars: (b) => { if (this.feed === f) { this.lastUpdateAt = Date.now(); this.applyBars(b); } },
        tick: (t) => {
          if (this.feed !== f) return;
          this.lastUpdateAt = Date.now();
          this.applyTick(t);
        },
        status: (s) => { if (this.feed === f) this.setStatus(s); },
        extended: (x) => {
          if (this.feed !== f) return;
          if (!x && isUsSessionSymbol(this.state.symbol) && !isUsRthNow()) return; // ignore out-of-RTH REGULAR_SESSION heartbeat clears
          this.setExtended(x);
        },
      });
    } catch (e) {
      if (gen !== this.loadGen) return;
      f.close();
      if (this.replay && !this.replay.managed) this.endReplay();
      this.bars = [];
      this.main.setData([]);
      for (const entry of this.live.values()) for (const { api } of entry.series) api.setData([]);
      this.seriesLen = 0;
      this.drawings.setContext(this.state.symbol, tf.sec);
      this.drawings.setBars(this.bars);
      this.setStatus('error');
      this.showError(e.message || String(e), e.code);
      this.updateTitle();
      this.hooks.onChange?.(this);
    } finally {
      if (gen === this.loadGen) this.q('.overlay.loading').hidden = true;
    }
  }

  /**
   * Prepends older bars (from: a chart time to reach, for a replay). Downloaded history that would be a
   * big download comes back as the feed's pendingAsk: scrolling asks once (only when automatic downloads
   * are off; small ones just happen), a replay's date asks in replayToDate.
   */
  loadOlder(opts) {
    // One at a time: each starts from the oldest bar the one before it left (a load ahead of the
    // scroll and a replay's search for its date could otherwise fetch the same bars twice).
    const run = (this.olderQueue || Promise.resolve()).catch(() => 0).then(() => this.loadOlderNow(opts));
    this.olderQueue = run;
    return run;
  }

  async loadOlderNow({ from = null } = {}) {
    if (this.destroyed || !this.bars.length) return 0;
    this.loadingOlder = true;
    const f = this.feed, gen = this.loadGen;
    const note = setTimeout(() => { if (gen === this.loadGen) this.q('.hist-loading').hidden = false; }, 400);
    let added = 0;
    try {
      const first = this.bars[0].time;
      const older = (await f.loadOlder(first, { from })).filter((b) => b.time < first);
      if (gen === this.loadGen && from == null && f.pendingAsk && !this.histDeclined) this.askHistory(f.pendingAsk, { resume: () => this.loadOlder() });
      // The short history Yahoo keeps for a US stock ran out (the bar saying so waits for its oldest bar to be on screen).
      if (gen === this.loadGen && from == null && !older.length && f.alpacaHint) { this.historyEnd = 'alpaca'; this.syncAlpacaHint(); }
      if (gen !== this.loadGen || this.feed !== f || this.destroyed || !older.length || this.bars[0].time !== first) return 0;
      this.bars = older.concat(this.bars);
      if (this.replay) {
        this.replay.all = older.concat(this.replay.all);
        if (this.replay.idx >= 0) this.replay.idx += older.length; _emitReplayClock(this.replay);
      }
      this.renderAll(false); // the chart keeps its scroll position when data is prepended
      added = older.length;
      return added;
    } catch (e) {
      console.warn('Could not load older bars:', e);
      return 0;
    } finally {
      clearTimeout(note);
      this.q('.hist-loading').hidden = true;
      this.loadingOlder = false;
      // Scrolling: still near the oldest bar (a fast scroll, a wide zoom)? Load the next ones too.
      if (added && from == null && gen === this.loadGen) setTimeout(() => this.loadOlderAhead(), 0);
    }
  }

  /**
   * Scrolling back: older bars start loading while the oldest one is still three screens away (at least
   * 1,000 bars; a freshly opened chart so loads its next page in the background), so they're in before
   * the user gets to the edge, from whichever source. Stocks on the static website wait for the edge:
   * each of their pages costs Twelve Data credits.
   */
  loadOlderAhead(range = null) {
    if (this.destroyed || this.loadingOlder || !this.feed?.canLoadMore || !this.bars.length) return;
    const r = range || this.chart.timeScale().getVisibleLogicalRange();
    if (!r) return;
    const ahead = this.feed.server === false ? 40 : Math.max(150, Math.round(1.5 * (r.to - r.from)));
    if (r.from < ahead) this.loadOlder();
  }

  /**
   * The "a free Alpaca key gives years more" bar: once the short history Yahoo keeps for a US stock has
   * run out, while its oldest bar is on screen (not when the next bars are only being fetched ahead),
   * outside a replay, and unless it was closed for this chart. It goes away when scrolled clear of the start.
   */
  syncAlpacaHint(range = null) {
    if (this.destroyed) return;
    const box = this.q('.hist-hint');
    const r = range || (this.bars.length ? this.chart.timeScale().getVisibleLogicalRange() : null);
    const can = this.historyEnd === 'alpaca' && !this.replay && !!r && !alpacaHintClosed.has(`${this.state.symbol}|${this.tf.id}`);
    if (box.hidden && can && r.from <= 2) {
      box.querySelector('.ha-text').textContent = t('hist.alpacaHint', { symbol: this.ticker, tf: this.tf.id });
      box.hidden = false;
    } else if (!box.hidden && (!can || r.from > 40)) box.hidden = true;
  }

  /** The Alpaca key was added or removed: a stock chart whose history ran out may go further now. */
  alpacaKeyChanged() {
    this.historyEnd = null;
    this.q('.hist-hint').hidden = true;
    const f = this.feed;
    if (!f?.history || !('server' in f)) return; // stocks only (Yahoo's feed)
    f.canLoadMore = true;
    f.alpacaHint = false;
    this.loadOlderAhead();
  }

  /**
   * A download that would be big: asked on the chart, without blocking it. Yes: it runs in the
   * background (with the downloads indicator) and resume() follows when it's done, if the chart
   * still shows the same thing. No: noThanks(), and scrolling won't ask again for this chart.
   */
  askHistory(ask, { resume = null, noThanks = null } = {}) {
    const box = this.q('.hist-ask');
    box.querySelector('.ha-text').textContent = t('hist.ask', { size: formatBytes(ask.bytes, locale), symbol: this.ticker, tf: this.tf.id });
    box.hidden = false;
    this.histAsk = { ask, resume, noThanks, symbol: this.state.symbol, tf: this.tf.id };
  }

  async answerHistory(yes) {
    const a = this.histAsk;
    this.histAsk = null;
    this.q('.hist-ask').hidden = true;
    if (!a) return;
    if (!yes) { this.histDeclined = true; a.noThanks?.(); return; }
    try {
      const { id } = await startDownload(a.symbol, a.tf, a.ask.from, a.ask.to ?? null);
      const state = await whenDownloaded(id);
      if (state === 'done' && this.state.symbol === a.symbol && this.tf.id === a.tf) a.resume?.();
    } catch (e) {
      this.hooks.onReplay?.(this, 'notice', e.message);
    }
  }

  showError(msg, code) {
    const el = this.q('.overlay.error');
    el.hidden = !msg;
    if (!msg) return;
    const needsKey = code === 'NEEDS_KEY';
    const needsMoomoo = this.source === 'MOOMOO' && /oauth|connect|auth|token|401|403|unauthorized|not connected/i.test(String(msg || ''));
    const ticker = esc(this.ticker);
    el.innerHTML = `<div class="error-card"><b>${needsKey ? t('chart.err.needsKey', { ticker }) : needsMoomoo ? `Connect Moomoo to load ${ticker}` : t('chart.err.couldNotLoad', { ticker })}</b>
      <span>${esc(msg)}</span>
      <div class="error-actions">
        ${needsKey ? `<button class="btn-primary" data-err="key">${t('chart.err.connectKey')}</button>` : ''}
        ${needsMoomoo ? '<button class="btn-primary" data-err="key">Connect Moomoo</button>' : ''}
        <button class="${needsKey || needsMoomoo ? 'btn-ghost' : 'btn-primary'}" data-err="search">${needsKey ? t('chart.err.chartCrypto') : t('chart.err.searchAnother')}</button>
      </div></div>`;
    el.querySelector('[data-err="search"]').addEventListener('click', () => this.hooks.onSearch?.(this));
    el.querySelector('[data-err="key"]')?.addEventListener('click', () => this.hooks.onSettings?.(this));
  }

  // --- rendering & live updates ---------------------------------------------------
  /** newBars: the bars changed under the same view (a replay cutting or restoring the future): scripts run again, the view stays. */
  renderAll(resetView, newBars = false) {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.dirtyFrom = Infinity;
    if (this.state.chartType === 'heikin') this.ha = heikinAshi(this.bars);
    if (resetView || newBars) this.dataGen = (this.dataGen || 0) + 1; // other bars altogether (symbol, timeframe, a replay's window)
    this.main.setData(this.bars.map((_, i) => this.mainPoint(i)));
    for (const entry of this.live.values()) {
      // A script's lines hold the old bars until its worker answers. Cleared now, or their times stay on
      // the time scale next to the new ones, and the view jumps when they're replaced.
      if ((resetView || newBars) && entry.script) for (const { api } of entry.series) api.setData([]);
      this.computeAndSet(entry);
    }
    for (const e of this.compareEntries.values()) this.renderCompare(e);
    this.seriesLen = this.bars.length;
    this.drawings.setBars(this.bars);
    this.chart.applyOptions({ timeScale: { timeVisible: !this.tf.daily } });
    if (resetView && this.bars.length) this.resetView();
    this.updateLegend(this.lastCrosshair);
    this.applyPaperMarkers();
    this.updateQuickTrade();
    this.updateToLatest();
    this.syncExtButton();
    this.applyExtLine();
    this.refreshEventMarkers();
  }

  async refreshEventMarkers() {
    if (!showChartEvents || !this.bars.length) {
      this.chartEvents = [];
      this.eventMarkers?.requestRedraw();
      return;
    }
    const gen = this.dataGen;
    const cal = await fetchCalendarCached();
    if (this.destroyed || gen !== this.dataGen || !cal || !this.bars.length) return;
    const tz = this.meta.tzOffset || 0;
    const firstUtc = this.bars[0].time - tz - 86400;
    const lastUtc = this.bars[this.bars.length - 1].time - tz + 86400;
    const baseTicker = displayTicker(this.state.symbol).toUpperCase().replace(/[^A-Z0-9.-]/g, '');

    const byBar = new Map();
    const put = (key, ev) => {
      const existing = byBar.get(key);
      if (existing) existing.items.push(ev);
      else byBar.set(key, { ...ev, items: [ev] });
    };

    // Match Earnings for the active equity ticker
    if (!this.isCrypto && Array.isArray(cal.earnings)) {
      for (const e of cal.earnings) {
        if (!e || !Number.isFinite(e.t) || e.t < firstUtc || e.t > lastUtc) continue;
        const sym = String(e.s || '').toUpperCase().split('.')[0];
        if (sym !== baseTicker) continue;
        const idx = this.indexAtOrBefore(e.t + tz);
        if (idx < 0) continue;
        const tone = Number.isFinite(e.surprise) ? (e.surprise >= 0 ? 'up' : 'down') : 'neutral';
        const eps = [
          Number.isFinite(e.est) ? `Est ${e.est.toFixed(2)}` : null,
          Number.isFinite(e.act) ? `Act ${e.act.toFixed(2)}` : null,
          Number.isFinite(e.surprise) ? `${e.surprise >= 0 ? '+' : ''}${e.surprise.toFixed(1)}%` : null,
        ].filter(Boolean).join(' · ');
        put(`e:${idx}`, {
          barIndex: idx,
          kind: 'earnings',
          label: 'E',
          tone,
          time: e.t,
          title: `${baseTicker} Earnings${e.when ? ` (${e.when.toUpperCase()})` : ''}`,
          detail: eps || e.n || 'Earnings release',
        });
      }
    }

    // High-impact US Macro events (FOMC, CPI, NFP, GDP, etc.)
    const macroList = [
      ...(Array.isArray(cal.fomc) ? cal.fomc.map((f) => ({ t: f.t, name: f.name || 'FOMC Decision', tier: 3, c: 'US' })) : []),
      ...(Array.isArray(cal.econ) ? cal.econ.filter((x) => x && x.tier >= 3 && (!x.c || x.c === 'US')) : []),
    ];
    for (const m of macroList) {
      if (!Number.isFinite(m.t) || m.t < firstUtc || m.t > lastUtc) continue;
      const idx = this.indexAtOrBefore(m.t + tz);
      if (idx < 0) continue;
      const vals = [
        m.actual != null ? `Act ${m.actual}` : null,
        m.forecast != null ? `Est ${m.forecast}` : null,
        m.prior != null ? `Prev ${m.prior}` : null,
      ].filter(Boolean).join(' · ');
      put(`m:${idx}`, {
        barIndex: idx,
        kind: 'macro',
        label: 'M',
        tone: 'macro',
        time: m.t,
        title: m.name || 'Macro Release',
        detail: vals || 'High-impact US economic release',
      });
    }

    const out = [];
    for (const ev of byBar.values()) {
      if (ev.items.length > 1 && ev.kind === 'macro') {
        ev.label = `${ev.items.length}`;
      }
      out.push(ev);
    }
    out.sort((a, b) => a.barIndex - b.barIndex);
    this.chartEvents = out;
    this.eventMarkers?.requestRedraw();
  }

  showEventTip(hit) {
    const tip = this.q('.ev-tip');
    if (!tip || !hit?.event) return;
    const ev = hit.event;
    if (!this._evTipOpen || this._evTipEvent !== ev) {
      this._evTipEvent = ev;
      const rows = (ev.items || [ev]).map((item) => {
        const dt = Number.isFinite(item.time) ? new Date(item.time * 1000).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
        return `<div class="ev-tip-row">
          <div class="ev-tip-head"><b>${esc(item.title)}</b><span class="muted">${esc(dt)}</span></div>
          <div class="ev-tip-det">${esc(item.detail)}</div>
        </div>`;
      }).join('');
      tip.innerHTML = rows;
    }
    tip.hidden = false;
    this._evTipOpen = true;
    const maxW = this.chartEl.clientWidth || 400;
    const left = Math.max(8, Math.min(maxW - 248, Math.round(hit.x - 110)));
    const top = Math.max(8, Math.round(hit.y - 76));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  hideEventTip() {
    this._evTipOpen = false;
    this._evTipEvent = null;
    const tip = this.q('.ev-tip');
    if (tip && !tip.hidden) tip.hidden = true;
  }

  /**
   * Show the latest bars with every price scale back on auto. Called for each new symbol or
   * timeframe: dragging a price axis turns its auto-scaling off, and the next symbol (at a
   * different price) would otherwise open into empty space.
   */
  resetView() {
    const n = this.bars.length;
    const series = [this.main];
    for (const entry of this.live.values()) for (const { api } of entry.series) series.push(api);
    for (const e of this.compareEntries.values()) if (e.series) series.push(e.series);
    for (const s of series) {
      try { s.priceScale().applyOptions({ autoScale: true }); } catch { /* series without a scale */ }
    }
    this.chart.timeScale().setVisibleLogicalRange({ from: Math.max(-5, n - 150), to: n + 10 });
  }

  /** The "go to the latest candle" button: shown while the newest candle is off the right edge (issue #7). */
  updateToLatest(range = this.chart.timeScale().getVisibleLogicalRange()) {
    const btn = this.q('.to-latest');
    const off = !!range && this.bars.length > 0 && !this.replay && range.to < this.bars.length - 1.5;
    if (btn.hidden !== !off) btn.hidden = !off;
    if (!off) return;
    // Just inside the corner of the price pane: left of the price scale, above the time scale.
    btn.style.right = `${(this.chart.priceScale('right').width() || 60) + 10}px`;
    btn.style.bottom = `${(this.chart.timeScale().height() || 28) + 10}px`;
  }

  /** Start time of the bar that a tick at chart time t belongs to, given the last bar's start. */
  bucketFor(t, lastTime) {
    const tf = this.tf;
    // Crypto feeds know their bar grid (it restarts each day at 00:00 UTC, like the exchange's);
    // stock feeds start a new session's first bar at its open.
    const own = this.feed?.bucketOf?.(t, lastTime);
    if (own != null) return own;
    if (tf.id === '1D') return Math.floor(t / DAY) * DAY;
    if (tf.id === '1M') {
      const d = new Date(t * 1000), l = new Date(lastTime * 1000);
      if (d.getUTCFullYear() === l.getUTCFullYear() && d.getUTCMonth() === l.getUTCMonth()) return lastTime;
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
    }
    return lastTime + Math.floor((t - lastTime) / tf.sec) * tf.sec;
  }

  /** A single trade: moves the current bar (or starts the next one) right away. */
  applyTick({ time, utcTime, price, volume = 0 }) {
    if (this.replay) return;
    const n = this.bars.length;
    if (!n || !Number.isFinite(price)) return;
    const last = this.bars[n - 1];
    // Some markets date the current bar ahead of the clock: futures trading from 18:00 New York
    // time belong to the next day's daily bar. A trade less than one bar before the last bar's
    // start still belongs to it; anything older is stale.
    if (time < last.time && last.time - time >= this.tf.sec) return;
    const bucket = time < last.time ? last.time : this.bucketFor(time, last.time);
    if (bucket === last.time) {
      this.bars[n - 1] = {
        ...last, close: price, high: Math.max(last.high, price), low: Math.min(last.low, price), volume: last.volume + volume,
      };
      this.markDirty(n - 1);
    } else if (bucket > last.time) {
      const instant = Number.isFinite(utcTime) ? utcTime : time - (Number.isFinite(this.meta.tzOffset) ? this.meta.tzOffset : 0);
      this.bars.push({ time: bucket, utcTime: instant + bucket - time, open: price, high: price, low: price, close: price, volume });
      this.markDirty(n);
    }
    if (isUsSessionSymbol(this.state.symbol) && isUsRthNow()) {
      this.meta.price = price;
    }
    this.lastTickAt = Date.now();
  }

  /** Official bars (from a poll or the exchange's bar stream). Reconciles with tick-built bars. */
  applyBars(newBars) {
    if (this.replay || !this.bars.length || !newBars?.length) return;
    const first = newBars[0].time;
    // New bars that start long after the history ends mean the history was an old copy (issue #7):
    // gluing them on would hide the missing weeks. Load the history again instead (once per
    // symbol and timeframe every 10 minutes, in case the source keeps sending the old copy).
    const gap = first - this.bars[this.bars.length - 1].time;
    if (gap > Math.max(10 * 86400, 50 * this.tf.sec)) {
      const key = `${this.state.symbol}|${this.tf.id}`;
      if (this.gapReload?.key !== key || Date.now() - this.gapReload.t > 600000) {
        this.gapReload = { key, t: Date.now() };
        this.load();
        return;
      }
    }
    const lastNew = newBars[newBars.length - 1].time;
    const times = new Set(newBars.map((b) => b.time));

    for (let i = this.bars.length - 1; i >= 0 && this.bars[i].time >= first; i--) {
      const t = this.bars[i].time;
      if (t <= lastNew && !times.has(t)) {
        // Bars built from ticks don't line up with the official ones: take the official tail.
        const ahead = this.bars.filter((b) => b.time > lastNew);
        this.bars = this.bars.filter((b) => b.time < first).concat(newBars.map((b) => ({ ...b })), ahead);
        this.renderAll(false);
        return;
      }
    }

    const fresh = Date.now() - this.lastTickAt < 15000;
    for (const nb of newBars) {
      const n = this.bars.length;
      const last = this.bars[n - 1];
      if (nb.time > last.time) { this.bars.push({ ...nb }); this.markDirty(n); continue; }
      const i = nb.time === last.time ? n - 1 : this.indexOfTime(nb.time);
      if (i < 0) continue;
      let b = nb;
      if (i === n - 1 && fresh) {
        const cur = this.bars[i]; // the streamed price is newer than a polled bar
        b = { ...nb, close: cur.close, high: Math.max(nb.high, cur.high), low: Math.min(nb.low, cur.low), volume: Math.max(nb.volume, cur.volume) };
      }
      if (!sameBar(this.bars[i], b) || (Number.isFinite(b.utcTime) && b.utcTime !== this.bars[i].utcTime)) { this.bars[i] = { ...b }; this.markDirty(i); }
    }
  }

  markDirty(i) {
    if (i < 0) return;
    this.dirtyFrom = Math.min(this.dirtyFrom, i);
    if (this.flushTimer) return;
    if (document.hidden) return;
    const isInactive = VIEWS.size > 1 && !this.el.classList.contains('active');
    const flushMs = isInactive ? 600 : (VIEWS.size > 2 ? 250 : FLUSH_MS);
    const wait = Math.max(0, flushMs - (performance.now() - this.lastFlush));
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, wait);
  }

  flush() {
    if (this.destroyed || this.dirtyFrom === Infinity || !this.main || !this.bars.length) return;
    const from = Math.min(this.dirtyFrom, this.bars.length - 1);
    this.dirtyFrom = Infinity;
    this.lastFlush = performance.now();
    const prevLen = this.seriesLen;
    const n = this.bars.length;
    try {
      if (this.state.chartType === 'heikin') for (let i = from; i < n; i++) this.ha[i] = heikinAshiAt(this.bars, this.ha, i);
      for (let i = from; i < n; i++) this.main.update(this.mainPoint(i), i < prevLen - 1);
      const nowMs = performance.now();
      const barAdded = n !== prevLen;
      const isInactivePane = VIEWS.size > 1 && !this.el.classList.contains('active');
      const indEvery = isInactivePane ? 2000 : (VIEWS.size > 2 ? 1000 : 500);
      const runInds = barAdded || (nowMs - (this._lastIndCalc || 0) >= indEvery);
      if (runInds) {
        this._lastIndCalc = nowMs;
        for (const entry of this.live.values()) {
          if (entry.script) { this.runScript(entry, barAdded, !barAdded); continue; }
          entry.out = entry.def.calc(this.bars, entry.inst.params, { tfSec: this.tf.sec });
          entry.outLen = n;
          for (const { plot, api } of entry.series) {
            for (let i = from; i < n; i++) api.update(this.seriesPoint(entry, plot, i), i < prevLen - 1);
          }
        }
      }
      for (const e of this.compareEntries.values()) this.renderCompare(e);
      this.seriesLen = n;
    } catch (e) {
      console.warn('Live update fell back to a full redraw:', e);
      this.renderAll(false);
    }
    if (this.drawings.items?.length && (barAdded || this.drawings.items.some((d) => d.type === 'avwap'))) {
      this.drawings.setBars(this.bars);
    }
    this._legendVer = (this._legendVer || 0) + 1;
    if (!document.hidden) this.updateLegend(this.lastCrosshair, true);
    this.updateQuickTrade();
    this.applyExtLine();
    if (this.externalMarkersBySource?.size) this.applyExternalMarkers();
    this.hooks.onUpdate?.(this);
  }

  // --- bar replay ---------------------------------------------------------------
  /** UTC time at which the replay's current candle closes (the replay's "now"). */
  replayClock() {
    if (!this.bars.length) return this.replay?.clock || 0;
    return barEndUtc(this.bars, this.bars.length - 1, this.tf, this.meta.tzOffset || 0);
  }

  /** Enters start-candle pick mode as part of a synchronized multi-chart replay. */
  enterMultiReplayPick(showBanner = true) {
    this.priceAxisActions?.close();
    this.shiftMeasure.cancel();
    if (!this.bars.length && !this.replay?.all?.length) return false;
    if (this.replay?.all?.length) {
      this.bars = this.replay.all.slice();
      this.renderAll(false, true);
    }
    this.replayPick = true;
    this.q('.rp-banner').hidden = !showBanner;
    this.q('.rp-pick').hidden = false;
    this.q('.replay-bar').hidden = true;
    if (this.bars.length) {
      this.q('.rp-date').value = new Date(this.bars[Math.max(0, this.bars.length - 100)].time * 1000).toISOString().slice(0, 16);
    }
    this.movePick(null);
    return true;
  }

  /** Leaves pick mode overlays on this chart (multi-chart controller restores/starts bars). */
  leaveMultiReplayPick() {
    this.replayPick = false;
    this.q('.rp-banner').hidden = true;
    this.q('.rp-pick').hidden = true;
  }

  /** Mirrors the pick-mode future curtain aligned to another pane's hovered bar. */
  movePickAtTarget(target) {
    if (!this.replayPick || !this.bars.length) return;
    if (target == null) { this.movePick(null); return; }
    const i = findCrosshairIndex(this.bars, this.tf, this.meta.tzOffset || 0, target);
    const el = this.q('.rp-pick');
    if (i < 0) { el.style.setProperty('--x', '0px'); return; }
    const x = this.chart.timeScale().logicalToCoordinate(i);
    el.style.setProperty('--x', x == null ? '-10px' : `${x}px`);
  }

  /** Seeds managed replay state on a loading pane so ChartView.load() resumes at `clock`. */
  seedMultiReplay(clock, speed = 1) {
    clearInterval(this.replay?.timer);
    this.setExtended(null);
    this.replay = { all: [], idx: -1, playing: false, speed, timer: null, clock, managed: true, forming: false }; _emitReplayClock(this.replay);
    this.setStatus('replay');
  }

  /** Attaches this pane to a synchronized multi-chart replay at UTC `clock`. */
  attachMultiReplay(clock, speed = 1, customAll = null, more = null) {
    clearInterval(this.replay?.timer);
    const all = customAll || (this.replay?.all?.length ? this.replay.all : this.bars.slice());
    const prevMore = more != null ? more : !!this.replay?.more;
    this.replayPick = false;
    this.q('.rp-banner').hidden = true;
    this.q('.rp-pick').hidden = true;
    this.setExtended(null);
    this.replay = { all, idx: -1, playing: false, speed, timer: null, clock, managed: true, more: prevMore, forming: false }; _emitReplayClock(this.replay);
    this.setStatus('replay');
  }

  /** Loads older or windowed history on a follower pane when its bars start after `clock`. */
  async ensureReplayHistoryForClock(clock) {
    const r = this.replay;
    const f = this.feed;
    if (!r?.managed || !f || !r.all.length) return false;
    const gen = this.loadGen;
    const tz = this.meta.tzOffset || 0;
    const firstStart = barStartUtc(r.all[0], this.tf, tz);
    if (firstStart <= clock) return false;

    if (f.loadWindow) {
      const w = await f.loadWindow(clock + tz - 300 * this.tf.sec).catch(() => null);
      if (gen !== this.loadGen || this.replay !== r || this.feed !== f) return false;
      if (w?.bars?.length) {
        r.all = w.bars;
        r.more = !!w.more;
        return true;
      }
    }

    let bars = r.all;
    let changed = false;
    for (let k = 0; k < 25 && f.canLoadMore && barStartUtc(bars[0], this.tf, tz) > clock; k++) {
      const older = await f.loadOlder(bars[0].time, { from: clock + tz - 300 * this.tf.sec }).catch(() => []);
      if (gen !== this.loadGen || this.replay !== r || this.feed !== f) return false;
      const fresh = (older || []).filter((b) => b.time < bars[0].time);
      if (!fresh.length) break;
      bars = fresh.concat(bars);
      changed = true;
    }
    if (changed) r.all = bars;
    return changed;
  }

  /**
   * Slices this pane's replay bars to UTC `clock`, optionally appending a zero-lookahead forming
   * candle built from lower-timeframe `donorSources` of the same symbol.
   */
  applyReplayClock(clock, donorSources = [], recenter = false) {
    const r = this.replay;
    if (!r || !r.all?.length) return { newClosedBars: [], lastBar: null, forming: false };
    const prevClosedIdx = r.idx;
    const prevBars = this.bars;
    const prevLen = prevBars.length;
    const tz = this.meta.tzOffset || 0;

    const { closedIdx, bars: nextBars, forming } = sliceForClock(r.all, this.tf, tz, clock, donorSources);
    if (r.more && r.all.length - Math.max(0, closedIdx) < 500) this.topUpReplay();

    r.idx = closedIdx;
    r.clock = clock;
    r.forming = forming;
    _emitReplayClock({ clock });

    const newClosedBars = closedIdx > prevClosedIdx && closedIdx >= 0
      ? r.all.slice(Math.max(0, prevClosedIdx + 1), closedIdx + 1)
      : [];

    const nextLen = nextBars.length;
    let firstDiff = nextLen;
    const minLen = Math.min(prevLen, nextLen);
    for (let i = 0; i < minLen; i++) {
      if (prevBars[i].time !== nextBars[i].time || !sameBar(prevBars[i], nextBars[i])) { firstDiff = i; break; }
    }
    if (firstDiff === nextLen && nextLen !== prevLen) firstDiff = minLen;

    const prevRange = this.chart.timeScale().getVisibleLogicalRange();
    const timeChanged = firstDiff < prevLen && firstDiff < nextLen && prevBars[firstDiff].time !== nextBars[firstDiff].time;
    const needsFull = recenter || nextLen < prevLen || prevLen === 0 || timeChanged || (firstDiff < prevLen - 1);
    if (needsFull) {
      const width = prevRange ? Math.max(30, prevRange.to - prevRange.from) : 150;
      this.bars = nextBars;
      this.renderAll(false, true);
      if (recenter && nextLen > 0) {
        const anchor = nextLen - 1;
        this.chart.timeScale().setVisibleLogicalRange({ from: anchor - width * 0.8, to: anchor + width * 0.2 });
      }
    } else if (firstDiff < nextLen) {
      this.bars = nextBars;
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.dirtyFrom = Math.min(this.dirtyFrom, firstDiff);
      this.flush();
    }
    // Keep newly revealed/forming candles visible if the user was watching the right edge.
    if (!recenter && prevRange && prevLen > 0 && nextLen > prevLen) {
      const wasAtEdge = prevLen - 1 >= prevRange.from && prevLen - 1 <= prevRange.to + 2;
      if (wasAtEdge && nextLen - 1 > prevRange.to - 2) {
        const delta = nextLen - prevLen;
        this.chart.timeScale().setVisibleLogicalRange({ from: prevRange.from + delta, to: prevRange.to + delta });
      }
    }

    this.setStatus('replay');
    return { newClosedBars, lastBar: this.lastBar || null, forming };
  }

  /** Ends a managed multi-chart replay on this pane. */
  endMultiReplay(reloadLive = true) {
    this.leaveMultiReplayPick();
    clearInterval(this.replay?.timer);
    const hadReplay = !!this.replay;
    this.replay = null; _emitReplayClock(null);
    this.q('.replay-bar').hidden = true;
    this.setStatus(this.feedStatus || 'connecting');
    if (reloadLive && hadReplay) this.load();
  }

  /** Shows every loaded candle and lets the user click where the replay should start. */
  startReplayPick() {
    this.priceAxisActions?.close();
    this.shiftMeasure.cancel();
    if (!this.bars.length || !this.feed) return false;
    this.pauseReplay();
    if (this.replay) { this.bars = this.replay.all.slice(); this.renderAll(false, true); }
    this.replayPick = true;
    this.q('.rp-banner').hidden = false;
    this.q('.rp-pick').hidden = false;
    this.q('.replay-bar').hidden = true;
    this.q('.rp-date').value = new Date(this.bars[Math.max(0, this.bars.length - 100)].time * 1000).toISOString().slice(0, 16);
    this.movePick(null);
    this.hooks.onReplay?.(this, 'pick');
    return true;
  }

  cancelReplayPick() {
    if (!this.replayPick) return false;
    this.replayPick = false;
    this.q('.rp-banner').hidden = true;
    this.q('.rp-pick').hidden = true;
    if (this.replay) {
      this.bars = this.replay.all.slice(0, this.replay.idx + 1);
      this.renderAll(false, true);
      this.q('.replay-bar').hidden = false;
    }
    this.hooks.onReplay?.(this, 'cancel');
    return true;
  }

  /** The dimmed "future" to the right of the candle under the mouse. */
  movePick(param) {
    const el = this.q('.rp-pick');
    const x = param?.logical != null ? this.chart.timeScale().logicalToCoordinate(Math.round(param.logical)) : null;
    el.style.setProperty('--x', x == null ? '-10px' : `${x}px`);
  }

  pickReplayAt(p) {
    if (!p || !this.bars.length) return;
    const l = this.chart.timeScale().coordinateToLogical(p.x);
    if (l == null) return;
    const idx = Math.max(0, Math.min(this.bars.length - 1, Math.round(l)));
    if (this.hooks.onReplayAction) {
      this.hooks.onReplayAction(this, 'pickBar', { index: idx });
      return;
    }
    this.startReplay(idx);
  }

  /** A random start, leaving some history before it and some candles to play after it. */
  replayRandom() {
    const n = this.bars.length;
    if (n < 3) { this.hooks.onReplay?.(this, 'notice', t('chart.replay.notEnough')); return; }
    const lo = Math.max(1, Math.min(100, Math.floor(n * 0.2)));
    const hi = Math.max(lo + 1, n - Math.min(20, Math.floor(n * 0.2)) - 1);
    this.startReplay(Math.min(n - 2, lo + Math.floor(Math.random() * (hi - lo))));
  }

  /** Starts at a date (loading older history when it's further back than the chart has). */
  async replayToDate(value) {
    // The box shows chart time (exchange time for stocks), the same as the time axis.
    const target = value ? Date.parse(`${value}:00Z`) / 1000 : NaN;
    if (!Number.isFinite(target) || !this.bars.length) return;
    const gen = this.loadGen;
    const from = target - 300 * this.tf.sec; // some history before the replay's start
    // Further back than the chart: with downloaded history, play from a window around the date (only
    // the months there download), filled in as the replay goes on.
    if (this.bars[0].time > target && this.feed?.loadWindow) {
      const w = await this.feed.loadWindow(from).catch(() => null);
      if (gen !== this.loadGen || !this.replayPick) return;
      if (w?.bars.length) { this.startWindowReplay(w, target); return; }
      if (this.feed.pendingAsk) {
        this.askHistory(this.feed.pendingAsk, {
          resume: () => { if (this.replayPick) this.replayToDate(value); },
          noThanks: () => { if (this.replayPick) this.replayAtOrOldest(target); },
        });
        return;
      }
    }
    for (let k = 0; k < 15 && this.feed?.canLoadMore && this.bars[0].time > target; k++) {
      if (!(await this.loadOlder({ from }))) break;
      if (gen !== this.loadGen || !this.replayPick) return; // cancelled meanwhile
    }
    if (gen !== this.loadGen || !this.replayPick) return;
    if (this.bars[0].time > target && this.feed?.pendingAsk) {
      // That far back is a big download: ask. Yes: start there once it's in; no: from the oldest bar loaded.
      this.askHistory(this.feed.pendingAsk, {
        resume: () => { if (this.replayPick) this.replayToDate(value); },
        noThanks: () => { if (this.replayPick) this.replayAtOrOldest(target); },
      });
      return;
    }
    this.replayAtOrOldest(target);
  }

  /** A replay from a window of history (w: { bars, more } from feed.loadWindow) at target, or its first bar. */
  startWindowReplay(w, target) {
    clearInterval(this.replay?.timer);
    if (!this.replay?.managed) this.replay = null; _emitReplayClock(null);
    this.bars = w.bars;
    this.renderAll(true);
    let i = this.indexAtOrBefore(target);
    if (i < 0) { this.hooks.onReplay?.(this, 'notice', t('chart.replay.tooFarBack')); i = 0; }
    if (this.hooks.onReplayAction) {
      this.hooks.onReplayAction(this, 'pickBar', { index: i, bars: w.bars, more: w.more });
      return;
    }
    this.startReplay(i, w.bars);
    this.replay.more = w.more;
  }

  /** A window replay running low: fetch the next window (in the background) and add it. */
  topUpReplay() {
    const r = this.replay;
    if (!r?.more || r.fetching || !this.feed?.loadWindow || !r.all.length) return;
    r.fetching = true;
    const f = this.feed;
    const last = r.all[r.all.length - 1].time;
    f.loadWindow(last + this.tf.sec)
      .then((w) => {
        if (this.replay !== r || this.feed !== f || !w) return;
        r.all = r.all.concat(w.bars.filter((b) => b.time > last));
        r.more = w.more && w.bars.length > 0;
        if (r.managed) this.hooks.onReplay?.(this, 'topup');
        else this.syncReplayBar();
      })
      .catch(() => { r.more = false; })
      .finally(() => { r.fetching = false; });
  }

  /** Starts a replay at the bar at or before target, or at the oldest one (saying so) when it's further back. */
  replayAtOrOldest(target) {
    let i = this.indexAtOrBefore(target);
    if (i < 0) {
      this.hooks.onReplay?.(this, 'notice', t('chart.replay.tooFarBack'));
      i = 0;
    }
    if (this.hooks.onReplayAction) {
      this.hooks.onReplayAction(this, 'pickBar', { index: i });
      return;
    }
    this.startReplay(i);
  }

  /** Replays from candle i: candles after it are hidden until played. */
  startReplay(i, all = this.replay?.all || this.bars) {
    if (!all.length) return;
    clearInterval(this.replay?.timer);
    const speed = this.replay?.speed || 1;
    this.replayPick = false;
    this.q('.rp-banner').hidden = true;
    this.q('.rp-pick').hidden = true;
    this.setExtended(null);
    this.replay = { all, idx: i, playing: false, speed, timer: null, clock: 0 }; _emitReplayClock(this.replay);
    this.bars = all.slice(0, i + 1);
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const width = range ? Math.max(30, range.to - range.from) : 150;
    this.renderAll(false, true);
    this.chart.timeScale().setVisibleLogicalRange({ from: i - width * 0.8, to: i + width * 0.2 });
    this.replay.clock = this.replayClock(); _emitReplayClock(this.replay);
    this.q('.replay-bar').hidden = false;
    this.q('[data-rp="speed"]').value = String(speed);
    this.syncReplayBar();
    this.setStatus('replay');
    this.hooks.onReplay?.(this, 'start');
  }

  /** Shows the next candle. Returns false at the end of the data. */
  replayStep() {
    const r = this.replay;
    if (!r || this.replayPick || !this.feed) return false;
    if (r.more && r.all.length - r.idx < 500) this.topUpReplay();
    if (r.idx >= r.all.length - 1) {
      if (r.more) return true; // the next window is on its way: wait for it
      this.pauseReplay();
      this.hooks.onReplay?.(this, 'end');
      return false;
    }
    r.idx++;
    const bar = r.all[r.idx];
    this.bars.push(bar);
    this.markDirty(this.bars.length - 1);
    r.clock = this.replayClock();
    _emitReplayClock({ ...r, _lastBarTime: bar?.t ?? bar?.time });
    this.syncReplayBar();
    this.hooks.onReplay?.(this, 'bar', bar);
    return true;
  }

  toggleReplayPlay() { if (this.replay?.playing) this.pauseReplay(); else this.playReplay(); }

  playReplay() {
    const r = this.replay;
    if (!r || r.playing || this.replayPick || !this.feed) return;
    if (r.idx >= r.all.length - 1 && !r.more) { this.hooks.onReplay?.(this, 'end'); return; }
    r.playing = true;
    r.timer = setInterval(() => { if (!this.replayStep()) this.pauseReplay(); }, 1000 / r.speed);
    this.syncReplayBar();
  }

  pauseReplay() {
    const r = this.replay;
    if (!r?.playing) return;
    r.playing = false;
    clearInterval(r.timer);
    r.timer = null;
    this.syncReplayBar();
  }

  setReplaySpeed(speed) {
    const r = this.replay;
    if (!r || !(speed > 0)) return;
    r.speed = speed;
    this.q('[data-rp="speed"]').value = String(speed);
    if (r.playing) { this.pauseReplay(); this.playReplay(); }
  }

  syncReplayBar(opts = null) {
    const r = this.replay;
    const bar = this.q('.replay-bar');
    if (opts) {
      bar.hidden = !opts.visible;
      if (!opts.visible) return;
      const play = bar.querySelector('[data-rp="play"]');
      play.innerHTML = opts.playing ? ICON_PAUSE : ICON_PLAY;
      play.classList.toggle('on', !!opts.playing);
      bar.querySelector('[data-rp="speed"]').value = String(opts.speed);
      if (opts.timeSec != null) _emitReplayClock({ clock: opts.timeSec });
      const d = opts.timeSec != null ? new Date(opts.timeSec * 1000) : null;
      const pad = (x) => String(x).padStart(2, '0');
      const stamp = d
        ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}${opts.daily ? '' : ` ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`}`
        : '';
      bar.querySelector('.rp-time').textContent = opts.driverLabel ? `${stamp}${stamp ? ' · ' : ''}${opts.driverLabel}` : stamp;
      bar.querySelector('[data-rp="step"]').disabled = !opts.canStep;
      return;
    }
    if (!r) return;
    const play = bar.querySelector('[data-rp="play"]');
    play.innerHTML = r.playing ? ICON_PAUSE : ICON_PLAY;
    play.classList.toggle('on', r.playing);
    const t = this.lastBar?.time;
    const d = t != null ? new Date(t * 1000) : null;
    const pad = (x) => String(x).padStart(2, '0');
    bar.querySelector('.rp-time').textContent = d
      ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}${this.tf.daily ? '' : ` ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`}`
      : '';
    bar.querySelector('[data-rp="step"]').disabled = r.idx >= r.all.length - 1 && !r.more;
  }

  /** Leaves the replay and reloads the live chart. */
  stopReplay() {
    if (this.replayPick) { this.replayPick = false; this.q('.rp-banner').hidden = true; this.q('.rp-pick').hidden = true; }
    if (!this.replay) { this.hooks.onReplay?.(this, 'cancel'); return; }
    this.endReplay();
    this.load();
  }

  endReplay(notice) {
    clearInterval(this.replay?.timer);
    this.replay = null; _emitReplayClock(null);
    this.q('.replay-bar').hidden = true;
    this.setStatus(this.feedStatus || 'connecting');
    this.hooks.onReplay?.(this, 'stop', notice);
  }

  /** New data while replaying (another symbol or timeframe): continue at the same moment. */
  resumeReplayOn(bars) {
    const clock = this.replay.clock;
    const tz = this.meta.tzOffset || 0;
    if (this.replay.managed) {
      this.replay.all = bars;
      const { closedIdx, bars: sliced } = sliceForClock(bars, this.tf, tz, clock);
      this.replay.idx = closedIdx; _emitReplayClock(this.replay);
      this.bars = sliced;
      queueMicrotask(() => {
        if (this.replay) {
          this.setStatus('replay');
          this.hooks.onReplay?.(this, 'resume');
        }
      });
      return;
    }
    let i = bars.length - 1;
    while (i >= 0 && bars[i].time - tz + this.tf.sec > clock + 1) i--;
    if (i < 0) {
      this.endReplay(t('chart.replay.noCandles', { tf: this.tf.label }));
      return;
    }
    this.pauseReplay();
    this.replay.all = bars;
    this.replay.idx = i; _emitReplayClock(this.replay);
    this.bars = bars.slice(0, i + 1);
    this.q('.replay-bar').hidden = false;
    queueMicrotask(() => { if (this.replay) { this.replay.clock = this.replayClock(); _emitReplayClock(this.replay); this.syncReplayBar(); this.setStatus('replay'); this.hooks.onReplay?.(this, 'resume'); } });
  }

  // --- paper trading: lines, markers and the quick-trade buttons -------------------
  /**
   * lines: [{ id, price, color, title, style: 'solid'|'dashed', drag }] — the position, its stop loss
   * and take profit, and working orders. Draggable lines report the new price via onPaperDrag.
   */
  setPaperLines(lines) {
    const next = new Map(lines.map((l) => [l.id, l]));
    for (const [id, x] of this.paperLines) {
      if (next.has(id)) continue;
      if (x.line && this.main) { try { this.main.removePriceLine(x.line); } catch { /* gone */ } }
      this.paperLines.delete(id);
    }
    for (const spec of lines) {
      const x = this.paperLines.get(spec.id);
      if (x) x.spec = spec; else this.paperLines.set(spec.id, { spec, line: null });
    }
    this.applyPaperLines();
  }

  applyPaperLines() {
    if (!this.main) return;
    for (const [id, x] of this.paperLines) {
      if (this.drag?.id === id) continue; // being dragged
      const { price, color, title, style } = x.spec;
      const opts = {
        price, color, title, lineWidth: style === 'solid' ? 2 : 1, axisLabelVisible: true,
        lineStyle: style === 'solid' ? LWC.LineStyle.Solid : LWC.LineStyle.Dashed,
      };
      if (x.line) x.line.applyOptions(opts);
      else x.line = this.main.createPriceLine(opts);
    }
  }

  /** The draggable paper line within a few pixels of y, if any. */
  paperHit(y) {
    if (!this.main || !this.paperLines.size) return null;
    let best = null;
    for (const [id, x] of this.paperLines) {
      if (!x.spec.drag || !x.line) continue;
      const c = this.main.priceToCoordinate(x.spec.price);
      if (c == null) continue;
      const d = Math.abs(c - y);
      if (d <= 5 && (!best || d < best.d)) best = { id, d };
    }
    return best?.id || null;
  }

  beginPaperDrag(p) {
    const id = this.paperHit(p.y);
    if (!id) return false;
    const x = this.paperLines.get(id);
    this.drag = { id, price: x.spec.price };
    this.chart.applyOptions({ handleScroll: false, handleScale: false });
    const prec = this.meta.precision ?? 2;
    const move = (ev) => {
      const q = this.paneCoords(ev, true);
      if (!q) return;
      const price = this.main.coordinateToPrice(q.y);
      if (!Number.isFinite(price) || price <= 0) return;
      this.drag.price = Number(price.toFixed(prec));
      x.line?.applyOptions({ price: this.drag.price });
      this.dragged = true;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      this.chart.applyOptions({ handleScroll: true, handleScale: true });
      const { price } = this.drag;
      this.drag = null;
      this.chartEl.style.cursor = '';
      if (price !== x.spec.price) this.hooks.onPaperDrag?.(this, id, price);
      this.applyPaperLines(); // snap back unless the app moved it
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return true;
  }

  /** fills: [{ side, price, time (UTC seconds), reason }] for this chart's symbol: arrows on the candles. */
  setPaperFills(fills) {
    this.paperFills = fills;
    this.applyPaperMarkers();
  }

  applyPaperMarkers() {
    if (!this.main) return;
    if (!this.paperFills.length && !this.paperMarkers) return;
    if (!this.paperMarkers) this.paperMarkers = LWC.createSeriesMarkers(this.main, []);
    const tz = this.meta.tzOffset || 0;
    const markers = [];
    for (const f of this.paperFills) {
      if (f.time == null) continue;
      const i = this.indexAtOrBefore(f.time + tz);
      if (i < 0) continue;
      const buy = f.side === 'buy';
      markers.push({
        time: this.bars[i].time, position: buy ? 'belowBar' : 'aboveBar', shape: buy ? 'arrowUp' : 'arrowDown',
        color: buy ? '#4FA3F7' : '#EC5246', text: t(buy ? 'chart.fillBuy' : 'chart.fillSell', { qty: +f.qty.toPrecision(6) }),
      });
    }
    markers.sort((a, b) => a.time - b.time);
    this.paperMarkers.setMarkers(markers);
  }

  /** External markers pushed by an embedding host (e.g. Smart Money fills/signals) via postMessage. */
  setExternalMarkers(source, list) {
    if (!this.externalMarkersBySource) this.externalMarkersBySource = new Map();
    const key = String(source || 'embed');
    this.externalMarkersBySource.set(key, Array.isArray(list) ? list : []);
    this.applyExternalMarkers();
  }

  clearExternalMarkers(source = null) {
    if (!this.externalMarkersBySource) return;
    if (source) this.externalMarkersBySource.delete(String(source));
    else this.externalMarkersBySource.clear();
    this.applyExternalMarkers();
  }

  getExternalMarkers() {
    return (this.resolvedExternalMarkers || []).map((entry) => ({ ...entry.marker, barTime: entry.barTime }));
  }

  selectExternalMarker(markerId) {
    if (!this.resolvedExternalMarkers?.length) return null;
    const hit = markerId
      ? this.resolvedExternalMarkers.find((entry) => entry.marker.id === markerId)
      : this.resolvedExternalMarkers[0];
    if (!hit) return null;
    this.hooks.onMarkerClick?.(hit.marker, this);
    return hit.marker;
  }

  applyExternalMarkers() {
    if (!this.main || !this.externalMarkersBySource) return;
    const all = [];
    for (const [src, items] of this.externalMarkersBySource.entries()) {
      for (const m of items) all.push({ ...m, source: m.source || src });
    }
    if (!all.length) {
      this.resolvedExternalMarkers = [];
      this.el.dataset.extMarkers = '0';
      if (this.externalMarkersApi) this.externalMarkersApi.setMarkers([]);
      return;
    }
    if (!this.externalMarkersApi) this.externalMarkersApi = LWC.createSeriesMarkers(this.main, []);
    const tz = this.meta?.tzOffset || 0;
    const replayCutoff = this.replay ? this.replayClock() : 0;
    const resolved = [];
    const resolvedMeta = [];
    for (const m of all) {
      if (m.time == null) continue;
      if (replayCutoff > 0) {
        const availMs = typeof m.availableAt === 'string' ? Date.parse(m.availableAt) : NaN;
        const effectiveSec = Number.isFinite(availMs) ? Math.floor(availMs / 1000) : Number(m.time);
        if (Number.isFinite(effectiveSec) && effectiveSec > replayCutoff) continue;
      }
      let time = m.time;
      if (this.bars?.length) {
        const idx = this.indexAtOrBefore(m.time + tz);
        if (idx >= 0) time = this.bars[idx].time;
        else time = this.bars[0].time;
      }
      resolved.push({
        time,
        position: m.position || 'aboveBar',
        shape: m.shape || 'circle',
        color: m.color || '#2962ff',
        ...(m.text ? { text: m.text } : {}),
        ...(m.size != null ? { size: m.size } : {}),
      });
      resolvedMeta.push({ barTime: time, marker: m });
    }
    resolved.sort((a, b) => a.time - b.time);
    this.resolvedExternalMarkers = resolvedMeta;
    this.el.dataset.extMarkers = String(resolved.length);
    this.externalMarkersApi.setMarkers(resolved);
  }

  /** Jumps replay to a Unix timestamp (seconds), or exits replay when time is null. */
  setReplayTimestamp(unixSec) {
    if (unixSec == null) {
      this.pendingReplayTime = null;
      if (this.replay) this.stopReplay?.();
      this.el.dataset.replayActive = '0';
      this.el.dataset.replayTime = '';
      return { active: false, time: null };
    }
    if (!this.bars?.length) {
      this.pendingReplayTime = unixSec;
      return { active: false, time: unixSec, pending: true };
    }
    const tz = this.meta?.tzOffset || 0;
    let idx = this.indexAtOrBefore(unixSec + tz);
    if (idx < 0 && this.bars.length > 0) idx = 0;
    if (idx >= 0 && typeof this.startReplay === 'function') {
      this.startReplay(idx);
      this.el.dataset.replayActive = '1';
      this.el.dataset.replayTime = String(unixSec);
      return { active: true, time: unixSec };
    }
    return { active: false, time: null };
  }

  /** Buy / sell buttons on the chart (shown while trading or replaying). */
  setQuickTrade(on, qty) {
    const el = this.q('.qt');
    el.hidden = !on || this.replayPick;
    this.el.classList.toggle('qt-on', !el.hidden);
    const input = this.q('.qt-qty');
    if (qty != null && document.activeElement !== input) input.value = qty;
    if (on) this.updateQuickTrade();
  }

  updateQuickTrade() {
    const el = this.q('.qt');
    if (el.hidden) return;
    const px = this.lastBar ? this.formatPrice(this.lastBar.close) : '—';
    el.querySelectorAll('.qt-px').forEach((b) => { b.textContent = px; });
  }

  // --- legend ------------------------------------------------------------------
  toggleIndicatorLegend() {
    if (!this.state.indicators.length) return;
    this.state.indicatorLegendCollapsed = !this.state.indicatorLegendCollapsed;
    this.updateIndicatorLegend();
    this.hooks.onChange?.(this);
  }

  /** Only the labels collapse: series, indicator visibility and calculations stay untouched. */
  updateIndicatorLegend() {
    const collapsed = this.state.indicatorLegendCollapsed;
    const button = this.q('.lg-toggle');
    const count = this.state.indicators.filter((i) => !this.offChartIds?.has(i.id)).length; // strategies not on the chart don't count
    this.el.classList.toggle('indicators-collapsed', collapsed);
    button.hidden = count === 0;
    button.setAttribute('aria-expanded', String(!collapsed));
    button.title = t(collapsed ? 'chart.legendExpand' : 'chart.legendCollapse', { n: count });
    button.setAttribute('aria-label', button.title);
    button.querySelector('span').hidden = !collapsed;
    button.querySelector('span').textContent = String(count);
  }

  updateTitle() {
    const m = this.meta;
    const ticker = this.ticker;
    const resolvedName = fallbackNameFor(this.state.symbol, m.name || '', '');
    const named = resolvedName && resolvedName.toUpperCase() !== ticker.toUpperCase();
    this.q('.lg-name').textContent = named ? `${ticker} · ${resolvedName}` : ticker;
    const exch = this.source === 'MOOMOO'
      ? (m.exchange && m.exchange !== 'US' ? m.exchange : 'Moomoo')
      : ((this.feed && m.exchange) || sourceName(this.state.symbol));
    this.q('.lg-meta').textContent = `${this.tf.label} · ${exch}`;
    const logoEl = this.q('.lg-logo');
    if (logoEl && logoEl.dataset.sym !== this.state.symbol) {
      logoEl.dataset.sym = this.state.symbol;
      const badge = fallbackBadgeFor(this.state.symbol);
      const logoSym = logoSymbolFor(this.state.symbol);
      const logoUrl = logoSym ? apiUrl(`api/logo/${encodeURIComponent(logoSym)}`) : '';
      logoEl.dataset.kind = badge.kind;
      logoEl.style.setProperty('--wl-badge-bg', badge.bg);
      logoEl.style.setProperty('--wl-badge-fg', badge.fg);
      logoEl.innerHTML = `<span class="lg-logo-txt">${esc(badge.label)}</span>${logoUrl ? `<img class="lg-logo-img" src="${esc(logoUrl)}" alt="" decoding="async" referrerpolicy="no-referrer" draggable="false">` : ''}`;
      const img = logoEl.querySelector('.lg-logo-img');
      if (img) {
        const reveal = () => { img.dataset.loaded = '1'; };
        if (img.complete) {
          if (img.naturalWidth > 0) reveal();
          else img.remove();
        } else {
          img.addEventListener('load', reveal, { once: true });
          img.addEventListener('error', () => img.remove(), { once: true });
        }
      }
    }
    this.syncSessionBadge();
  }

  entryLabel(entry) {
    if (entry.def) return indicatorLabel(entry.def, entry.inst);
    return entry.name || scriptStore.get(entry.inst.scriptId)?.name || t('chart.script');
  }

  buildLegend() {
    const overlayBox = this.q('.lg-ind');
    const paneBox = this.q('.pane-legends');
    overlayBox.innerHTML = '';
    paneBox.innerHTML = '';
    for (const e of this.compareEntries.values()) {
      const row = document.createElement('div');
      row.className = 'lg-row';
      row.dataset.cmp = e.c.symbol;
      const cmpLabel = displayTicker(e.c.symbol);
      row.innerHTML = `<i class="lg-dot" style="background:${e.c.color}"></i><span class="lg-name" title="${esc(cmpLabel)}">${esc(cmpLabel)}</span>
        <span class="lg-vals">${e.error ? `<span class="lg-err">${esc(e.error)}</span>` : ''}</span>
        <span class="lg-actions"><button data-act="rm-cmp" title="${t('common.remove')}" aria-label="${t('common.remove')}">${ICON_X}</button></span>`;
      overlayBox.append(row);
      e.row = row;
      e.valsEl = row.querySelector('.lg-vals');
    }
    let hasPaneLegends = false;
    for (const entry of this.live.values()) {
      if (entry.offChart) { entry.row = null; entry.valsEl = null; entry.paneLegend = null; continue; } // a strategy not on the chart (activeStrategy)
      const row = document.createElement('div');
      const hidden = isHidden(entry.inst);
      const label = this.entryLabel(entry);
      row.className = hidden ? 'lg-row off' : 'lg-row';
      row.dataset.id = entry.inst.id;
      row.innerHTML = `<span class="lg-name" title="${esc(label)}">${esc(label)}</span>
        <span class="lg-vals">${entry.error ? `<span class="lg-err">⚠ ${esc(entry.error)}</span>` : ''}</span>
        <span class="lg-actions">
          <button data-act="eye" title="${t(hidden ? 'chart.indShow' : 'chart.indHide')}" aria-label="${t(hidden ? 'chart.indShow' : 'chart.indHide')}" aria-pressed="${!hidden}">${hidden ? ICON_EYE_OFF : ICON_EYE}</button>
          ${entry.script ? `<button data-act="code" title="${t('chart.editScript')}" aria-label="${t('chart.editScript')}">${ICON_CODE}</button>` : ''}
          <button data-act="settings" title="${t('common.settings')}" aria-label="${t('common.settings')}">${ICON_GEAR}</button>
          <button data-act="remove" title="${t('common.remove')}" aria-label="${t('common.remove')}">${ICON_X}</button>
        </span>`;
      entry.row = row;
      entry.valsEl = row.querySelector('.lg-vals');
      entry.paneLegend = null;
      if (!entry.def || entry.def.overlay || !entry.series.length) {
        overlayBox.append(row);
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'pane-legend';
        wrap.append(row);
        paneBox.append(wrap);
        entry.paneLegend = wrap;
        entry._lastPaneTop = null;
        hasPaneLegends = true;
      }
    }
    this._hasPaneLegends = hasPaneLegends;
    this.updateIndicatorLegend();
    // One eye for all of them (issue #19), once there are two or more: hides all while any is shown.
    const all = this.q('.lg-all');
    const entries = [...this.live.values()].filter((e) => !e.offChart);
    const anyShown = entries.some((e) => !isHidden(e.inst));
    all.hidden = entries.length < 2;
    all.innerHTML = anyShown ? ICON_EYE : ICON_EYE_OFF;
    all.title = t(anyShown ? 'chart.indHideAll' : 'chart.indShowAll');
    all.setAttribute('aria-label', all.title);
    all.setAttribute('aria-pressed', String(anyShown));
    this._legendVer = (this._legendVer || 0) + 1;
    this.updateLegend(this.lastCrosshair, true);
    if (hasPaneLegends) requestAnimationFrame(() => this.positionPaneLegends());
  }

  positionPaneLegends() {
    if (this.destroyed || !this._hasPaneLegends) return;
    const top0 = this.chartEl.getBoundingClientRect().top;
    for (const entry of this.live.values()) {
      if (!entry.paneLegend) continue;
      let paneEl = null;
      try { paneEl = entry.series[0].api.getPane().getHTMLElement(); } catch { /* being removed */ }
      if (paneEl) {
        const top = Math.round(paneEl.getBoundingClientRect().top - top0 + 4);
        if (entry._lastPaneTop !== top) {
          entry._lastPaneTop = top;
          entry.paneLegend.style.top = `${top}px`;
        }
      }
    }
  }

  scheduleLegendUpdate(param) {
    this.lastCrosshair = param;
    this._pendingLegendParam = param;
    if (this._legendRaf) return;
    this._legendRaf = requestAnimationFrame(() => {
      this._legendRaf = 0;
      if (this.destroyed) return;
      this.updateLegend(this._pendingLegendParam, false);
    });
  }

  updateLegend(param, force = true) {
    this.lastCrosshair = param;
    const ohlc = this._ohlcEl || (this._ohlcEl = this.q('.lg-ohlc'));
    const bars = this.bars;
    if (!bars.length) {
      if (this._lastLegendKey !== '') { this._lastLegendKey = ''; ohlc.innerHTML = ''; }
      return;
    }
    let i = bars.length - 1;
    if (param?.time != null) {
      const k = this.indexOfTime(param.time);
      if (k >= 0) i = k;
    }
    const b = bars[i];
    const key = `${i}|${bars.length}|${b.open}|${b.high}|${b.low}|${b.close}|${this.ext?.price ?? ''}|${this.ext?.label ?? ''}|${this._legendVer || 0}`;
    if (!force && key === this._lastLegendKey && this._lastLegendBars === bars) return;
    this._lastLegendKey = key;
    this._lastLegendBars = bars;

    const prev = bars[i - 1];
    const cls = b.close >= b.open ? 'up' : 'down';
    const chg = prev ? b.close - prev.close : 0;
    const pct = prev ? (chg / prev.close) * 100 : 0;
    const sign = chg >= 0 ? '+' : '';
    const f = (v) => this.formatPrice(v);
    let ohlcHtml = `<span>O<b class="${cls}">${f(b.open)}</b></span>
      <span>H<b class="${cls}">${f(b.high)}</b></span>
      <span>L<b class="${cls}">${f(b.low)}</b></span>
      <span>C<b class="${cls}">${f(b.close)}</b></span>
      <b class="${chg >= 0 ? 'up' : 'down'}">${sign}${f(chg)} (${sign}${fixed(pct, 2)}%)</b>`;
    if (this.ext) {
      const ref = bars[bars.length - 1].close; // last regular-session close
      const d = ((this.ext.price - ref) / ref) * 100;
      const name = t(`chart.ext.${this.ext.label.toLowerCase()}`); // Pre-market, After hours, Overnight
      ohlcHtml += `<span class="lg-ext">${name}<b>${f(this.ext.price)}</b>
        <b class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : ''}${fixed(d, 2)}%</b></span>`;
    }
    ohlc.innerHTML = ohlcHtml;

    for (const entry of this.live.values()) {
      if (!entry.row || !entry.out || entry.error) continue;
      const valsEl = entry.valsEl || entry.row.querySelector('.lg-vals');
      if (isHidden(entry.inst)) { if (valsEl.innerHTML) valsEl.innerHTML = ''; continue; }
      const k = Math.min(i, (entry.outLen ?? bars.length) - 1);
      let html = entry.series.map(({ plot }) => {
        const v = entry.out[plot.key]?.[k];
        if (plot.optional && !Number.isFinite(v)) return '';
        let color = plot.colorFn && Number.isFinite(v) ? plot.colorFn(k, entry.out, bars, plot.key)
          : plot.colorsArr?.[k] || plotColor(entry.inst, plot);
        color = color.replace(/,\s*[\d.]+\)$/, ', 1)'); // legend text is always opaque
        return `<b style="color:${color}">${this.formatIndicator(entry.def, v)}</b>`;
      }).join('');
      // A strategy's numbers: on the chart's bars, or of the date-range test the tester shows (with its dates).
      const rg = entry.report ? this.rangeShown(entry) : null;
      const s = (rg ? rg.report : entry.report)?.summary;
      if (s) {
        const pct = s.netProfitPct;
        const day = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
        const span = rg ? ` · ${esc(t('st.range.span', { from: day(rg.start), to: day(rg.end) }))}` : '';
        html += `<span class="lg-strat">${t('chart.stratTrades', { n: s.trades })} · <b class="${pct >= 0 ? 'up' : 'down'}">${pct >= 0 ? '+' : ''}${fixed(pct, 2)}%</b>${span}</span>`;
      }
      valsEl.innerHTML = html;
    }
    for (const e of this.compareEntries.values()) {
      if (!e.row || e.error) continue;
      const valsEl = e.valsEl || e.row.querySelector('.lg-vals');
      const v = e.series.data?.()[i]?.value;
      valsEl.innerHTML = Number.isFinite(v) ? `<b style="color:${e.c.color}">${formatNumber(v, v < 10 ? 4 : 2)}</b>` : '';
    }
  }

  // --- indicator settings ----------------------------------------------------------
  openSettings(id, anchor) {
    const entry = this.live.get(id);
    if (!entry?.def) return;
    const { inst, def } = entry;
    const el = settings.el;
    const colorPlots = def.plots.filter((p) => !p.colorFn && !p.colorsArr);
    // Every value is escaped: settings come from saved state and from scripts (see coerceParams).
    const field = (p) => {
      const v = inst.params[p.key] ?? p.def;
      const key = esc(p.key);
      if (p.type === 'select') {
        return `<select data-param="${key}">${(p.options || []).map((o) => `<option value="${esc(o)}"${o === v ? ' selected' : ''}>${esc(optionLabel(p, o))}</option>`).join('')}</select>`;
      }
      if (p.type === 'bool') return `<input type="checkbox" data-param="${key}"${v ? ' checked' : ''}>`;
      if (p.type === 'color') return `<input type="color" data-param="${key}" value="${esc(coerceParam(v, p))}">`;
      if (p.type === 'text') return `<input type="text" data-param="${key}" value="${esc(v)}">`;
      return `<input type="number" data-param="${key}" value="${esc(v)}" min="${esc(p.min)}" max="${esc(p.max)}" step="${esc(p.step)}">`;
    };
    el.innerHTML = `
      <div class="pop-title">${esc(def.name)}</div>
      ${def.params.map((p) => `<label class="pop-field"><span>${esc(p.label)}</span>${field(p)}</label>`).join('')}
      ${colorPlots.map((p) => `
        <label class="pop-field"><span>${t('chart.plotColor', { title: esc(p.title) })}</span>
          <input type="color" data-color="${esc(p.key)}" value="${/^#[0-9a-f]{6}$/i.test(plotColor(inst, p)) ? plotColor(inst, p) : '#4FA3F7'}">
        </label>`).join('')}
      ${!def.params.length && !colorPlots.length ? `<p class="pop-note">${t('chart.noSettings')}</p>` : ''}
      <div class="pop-actions">
        <button class="btn-ghost" data-act="defaults">${t('chart.defaults')}</button>
        <button class="btn-primary" data-act="close">${t('common.done')}</button>
      </div>`;
    el.hidden = false;
    settings.view = this;
    settings.id = id;
    const r = anchor.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 12))}px`;
    el.style.top = `${Math.max(8, Math.min(r.bottom + 6, window.innerHeight - el.offsetHeight - 12))}px`;
  }

  onSettingsInput(id, t) {
    const entry = this.live.get(id);
    if (!entry?.def) return;
    if (t.dataset.param) {
      const spec = entry.def.params.find((p) => p.key === t.dataset.param);
      if (!spec) return;
      let v;
      if (spec.type === 'bool') v = t.checked;
      else if (spec.type === 'color') v = coerceParam(t.value, spec);
      else if (spec.type === 'select' || spec.type === 'text') v = t.value.slice(0, LIMITS.text);
      else {
        v = Number(t.value);
        if (t.value === '' || !Number.isFinite(v) || v < spec.min || v > spec.max) return;
        if (spec.step >= 1) v = Math.round(v);
      }
      entry.inst.params[spec.key] = v;
      if (this.bars.length) this.computeAndSet(entry);
      const name = entry.row?.querySelector('.lg-name');
      if (name) {
        const label = this.entryLabel(entry);
        name.textContent = label;
        name.title = label;
      }
    } else if (t.dataset.color) {
      entry.inst.colors = { ...entry.inst.colors, [t.dataset.color]: t.value };
      entry.series.find((x) => x.plot.key === t.dataset.color)?.api.applyOptions({ color: t.value });
    }
    this.updateLegend(this.lastCrosshair);
    this.hooks.onChange?.(this);
  }

  resetIndicator(id) {
    const entry = this.live.get(id);
    if (!entry) return;
    entry.inst.params = entry.script ? {} : defaultParams(entry.inst.type);
    entry.inst.colors = {};
    closeSettings();
    this.rebuildSeries();
    this.hooks.onChange?.(this);
  }

  _bindChartContextMenu() {
    const host = this.q('.chart-canvas') || this.q('.chart-body') || this.el;
    if (!host) return;
    host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = host.getBoundingClientRect();
      const y = e.clientY - rect.top;
      let price = null;
      try {
        const p = this.main?.coordinateToPrice?.(y);
        if (Number.isFinite(p)) price = p;
      } catch {}
      this._openChartContextMenu(e.clientX, e.clientY, price);
    });
  }

  _openChartContextMenu(x, y, price) {
    document.querySelectorAll('.wl-chart-ctx').forEach((n) => n.remove());
    const menu = document.createElement('div');
    menu.className = 'wl-chart-ctx';
    menu.style.cssText = 'position:fixed;z-index:99999;min-width:210px;background:#161b22;color:#e6edf3;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:4px 0;box-shadow:0 12px 32px rgba(0,0,0,0.55);font-size:12.5px;user-select:none;';

    const pStr = price != null ? (this.formatPrice ? this.formatPrice(price) : price.toFixed(2)) : null;
    const inReplay = !!this.replay;

    const items = [
      { label: 'Go to Date...', action: () => { this.toggleGoToDate(); } },
      { label: 'Reset Chart View', action: () => {
        try {
          this.chart?.timeScale?.().fitContent();
          this.chart?.priceScale?.('right')?.applyOptions?.({ autoScale: true });
        } catch {}
      }},
      ...(pStr ? [{ label: `Copy Price (${pStr})`, action: () => {
        navigator.clipboard?.writeText?.(String(pStr)).catch(() => {});
      }}] : []),
      { sep: true },
      { label: pStr ? `Add Alert at ${pStr}` : 'Add Alert...', action: () => {
        if (this.hooks?.onAlertAt && price != null) this.hooks.onAlertAt(this, price);
        else document.querySelector('[data-panel="alerts"], #btn-alerts, [title*="Alert" i]')?.click();
      }},
      { label: 'Paper Trade...', action: () => {
        document.querySelector('[data-dock="paper"], #btn-paper, [title*="Paper" i]')?.click();
      }},
      { label: inReplay ? 'Exit Bar Replay' : 'Bar Replay (Pick Candle)', action: () => {
        if (inReplay) {
          if (this.hooks?.onReplayAction) this.hooks.onReplayAction(this, 'exit');
          else this.endReplay?.();
        } else {
          if (this.hooks?.onReplayAction) this.hooks.onReplayAction(this, 'pick');
          else this.startReplayPick?.();
        }
      }},
      { sep: true },
      { label: extendedHours.on ? '✓ Extended Hours (EXT)' : 'Extended Hours (EXT)', action: () => {
        this.toggleExtendedHours();
      }},
      { label: 'Remove All Drawings', danger: true, action: () => {
        try {
          this.clearDrawings();
        } catch {}
      }},
      { sep: true },
      { label: 'Chart Settings...', action: () => {
        document.querySelector('#btn-settings, [data-action="settings"], [title*="Setting" i]')?.click();
      }},
    ];

    for (const it of items) {
      if (it.sep) {
        const hr = document.createElement('div');
        hr.style.cssText = 'height:1px;background:rgba(255,255,255,0.09);margin:4px 0;';
        menu.appendChild(hr);
        continue;
      }
      const btn = document.createElement('div');
      btn.textContent = it.label;
      btn.style.cssText = `padding:7px 14px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;color:${it.danger ? '#f87171' : '#e6edf3'};`;
      btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(255,255,255,0.08)'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        close();
        it.action();
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 260;
    const left = Math.min(x, window.innerWidth - mw - 8);
    const top = Math.min(y, window.innerHeight - mh - 8);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';

    const close = () => {
      menu.remove();
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', close, true);
    };
    const onDown = (ev) => { if (!menu.contains(ev.target)) close(); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    setTimeout(() => {
      window.addEventListener('mousedown', onDown, true);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('wheel', close, true);
    }, 0);
  }

}
