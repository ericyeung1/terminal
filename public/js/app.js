// App shell: layouts of several charts, the active chart, header/toolbar, side panel
// (watchlist, markets, alerts), search, indicators dialog, script editor, pop-out windows
// and keyboard shortcuts. Each chart is a ChartView.

import { parseSymbol, displayTicker, SOURCES, loadUniverse, extendedHours } from './datafeed.js';
import { tfById, tfIdOf } from './timeframes.js';
import { TimeframeBar, IntervalBox } from './timeframe-ui.js';
import { INDICATORS, CATEGORIES, categoryLabel } from './indicators.js';
import {
  ChartView, normalizeChartState, cloneChartState, closeSettings, settingsOpen, CHART_TYPES, templates,
  eventMarkersEnabled, setEventMarkersEnabled,
} from './chart-view.js';
import { indicatorTemplateOf, indicatorsFromTemplate, layoutSnapshot } from './templates.js';
import { savedListHtml, bindSavedList } from './saved-list.js';
import { askConfirm } from './confirm-dialog.js';
import {
  PRESETS, FIELDS, palette, presetId, isCustomized, currentMode, uiStyle, applyAppearance, onAppearanceChange,
  setPreset, setUiStyle, setColor, resetColors,
} from './theme.js';
import { cleanSidebarCollapsed, SIDEBAR_COLLAPSED_KEY } from './ui-style.js';
import { installEmbedBridge } from './embed-bridge.js';
import {
  parseWorkspaceLink,
  buildWorkspacePath,
  buildStratLabUrl,
  chartSymbolToCanonicalInstrumentId,
  resolveCanonicalInstrumentId,
} from './research-links.js';
import { epochSecondsToRfc3339 } from './time-adapter.js';
import { ResearchWorkspace } from './research-view.js';
import { TOOLS, MAGNET_MODES } from './drawings.js';
import { FavoriteToolsState, FavoriteToolsBar } from './favorite-tools.js';
import { FavoriteActionsState, TOOLS_MENU_ACTION_SET, orderOverflowIds } from './favorite-actions.js';
import { MiddleMouseEraser } from './middle-mouse-eraser.js';
import { SymbolSearch } from './search.js';
import { QuoteList, openWlColPicker } from './quote-list.js';
import { cleanList, isSection, sectionName, symbolsOf, addSection, renameSection, removeSection, moveEntry } from './watchlist.js';
import { insertIntoSection } from './watchlist-layout.js';
import { MarketBrowser } from './market-browser.js';
import { MARKET_GROUPS } from './markets.js';
import { AlertManager, CONDITIONS, alertText, chime, isPriceCondition, needsThreshold, sendAlertWebhook } from './alerts.js';
import { TradeJournal } from './trade-journal.js';
import { downloadWorkspaceBackup, parseWorkspaceBackup, applyWorkspaceBackup } from './workspace-backup.js';
import { alertLineStyle } from './alert-line-style.js';
import { ScriptEditor } from './script-editor.js';
import { StrategyTester } from './strategy-tester.js';
import { scriptStore, TEMPLATES } from './scripts.js';
import {
  loadCommunity, communityHtml, communityCount, communityEntry, installedCopy, installCommunity, fetchCommunityCode,
  setCommunityView, likeUrl, isOfficial, authorLabel,
} from './community.js';
import { settings, apiUrl, dataMode, onDataModeChange } from './env.js';
import { tdCheckKey } from './twelvedata.js';
import { checkForUpdate } from './update.js';
import { initHistoryUI, openHistorySettings } from './history-ui.js';
import { Screener } from './screener.js';
import { SmartMoneyPanel } from './smart-money.js';
import { NewsPanel } from './news.js';
import { TradingPanel } from './trading.js';
import { MultiReplayController, barUtcBounds } from './multi-replay.js';
import { FearGreedIndicator } from './fear-greed.js';
import { createAiChat } from './ai-chat.js';
import { computeChartFacts, summarizeStrategy } from './ai-context.js';
import { mountDatePicker } from './date-picker.js';
import { HeatmapPanel, groupName as sectorName } from './heatmap.js';
import { OptionsPanel } from './options.js';
import { WorkspaceDock } from './workspace-dock.js';
import { $, esc, store, formatNumber, smartDecimals, fixed } from './util.js';
import { drawingKeyAction } from './key-actions.js';
import { t, lang, locale, applyI18n, LANGUAGES, savedLang, setLang } from './i18n.js';
import {
  LAYOUTS, layoutOf, equalSizes, validSizes, sizesEntry, paneRects, dividers, moveDivider, resetSplit,
} from './layouts.js';

// index.html's text in the UI language, before any code below reads or rewrites it.
applyI18n();

const EMBED_CFG = parseWorkspaceLink(location.pathname, location.search);
const EMBED = EMBED_CFG.embed;
const POPOUT = new URLSearchParams(location.search).get('popout') === '1' || EMBED;
if (POPOUT) document.body.classList.add('popout', 'wl-closed');
if (EMBED) document.body.classList.add('embed');
if (EMBED_CFG.mode) document.documentElement.dataset.theme = EMBED_CFG.mode;
if (EMBED_CFG.style) setUiStyle(EMBED_CFG.style, { syncPreset: true, persist: false });
let embedBridge = null;
let stratLabBaseUrl = '';
let activeSignalMarker = null;

// A layout's panes drawn in a 20 × 14 box, 1 apart.
const layoutIcon = (id) => {
  const l = layoutOf(id);
  const cell = (r) => {
    const x = r.x * 20 + (r.x > 0 ? 0.5 : 0), y = r.y * 14 + (r.y > 0 ? 0.5 : 0);
    const w = (r.x + r.w) * 20 - (r.x + r.w < 0.999 ? 0.5 : 0) - x, h = (r.y + r.h) * 14 - (r.y + r.h < 0.999 ? 0.5 : 0) - y;
    return `<rect x="${+x.toFixed(2)}" y="${+y.toFixed(2)}" width="${+w.toFixed(2)}" height="${+h.toFixed(2)}" rx="1.2" fill="none" stroke="currentColor" stroke-width="${l.n > 4 ? 1.2 : 1.4}"/>`;
  };
  return `<svg viewBox="-1 -1 22 16" width="22" height="16" aria-hidden="true">${paneRects(l, equalSizes(l)).map(cell).join('')}</svg>`;
};

const svg = (body) => `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">${body}</svg>`;
const S = 'stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"';
const dot = (x, y) => `<circle cx="${x}" cy="${y}" r="2" fill="var(--bg)" ${S}/>`;
const TOOL_ICONS = {
  cursor: svg(`<path d="M12 4v16M4 12h16" ${S}/>`),
  trend: svg(`<path d="M5 19L19 5" ${S}/>${dot(5, 19)}${dot(19, 5)}`),
  ray: svg(`<path d="M5 19L21 3" ${S}/>${dot(5, 19)}${dot(12, 12)}`),
  extended: svg(`<path d="M2 22L22 2" ${S}/>${dot(8, 16)}${dot(16, 8)}`),
  arrow: svg(`<path d="M5 19L18 6M11 6h7v7" ${S}/>`),
  channel: svg(`<path d="M3 15L15 3M9 21L21 9" ${S}/>`),
  hline: svg(`<path d="M3 12h18" ${S}/>${dot(12, 12)}`),
  hray: svg(`<path d="M7 12h14" ${S}/>${dot(7, 12)}`),
  vline: svg(`<path d="M12 3v18" ${S}/>${dot(12, 12)}`),
  rect: svg(`<rect x="4.5" y="6.5" width="15" height="11" ${S}/>`),
  text: svg(`<path d="M6 6h12M12 6v13" ${S}/>`),
  fib: svg(`<path d="M3 5h18M3 9.5h18M3 13h18M3 19h18" ${S}/>`),
  measure: svg(`<path d="M4 20L20 4M4 14v6h6M20 10V4h-6" ${S}/>`),
  long: svg(`<rect x="4" y="4" width="16" height="8" ${S}/><rect x="4" y="12" width="16" height="6" ${S} stroke-dasharray="2 2"/><path d="M12 9V6" ${S}/>`),
  // Anchored VWAP: a pin at the anchor and the average curving away from it.
  avwap: svg(`<path d="M5 17c4 0 5-7 9-7s3 3 6 3" ${S}/>${dot(5, 17)}<path d="M5 21v-4" ${S}/>`),
  short: svg(`<rect x="4" y="6" width="16" height="6" ${S} stroke-dasharray="2 2"/><rect x="4" y="12" width="16" height="8" ${S}/><path d="M12 15v3" ${S}/>`),
  arrowUp: svg(`<path d="M12 3.5l7 8h-4.2v9h-5.6v-9H5z" fill="currentColor"/>`),
  arrowDown: svg(`<path d="M12 20.5l7-8h-4.2v-9H9.2v9H5z" fill="currentColor"/>`),
};
// Magnet button: a horseshoe magnet, with none, one or two dots under it for off / weak / strong.
const magnetIcon = (mode) => svg(`<path d="M7 9v2a5 5 0 0 0 10 0V9" stroke="currentColor" stroke-width="3.4" fill="none"/>`
  + '<path d="M7 3.5v5M17 3.5v5" stroke="currentColor" stroke-width="3.4" fill="none" opacity=".5"/>'
  + (mode === 'off' ? '' : `<circle cx="${mode === 'weak' ? 12 : 9.5}" cy="20.5" r="1.4" fill="currentColor"/>`
    + (mode === 'strong' ? '<circle cx="14.5" cy="20.5" r="1.4" fill="currentColor"/>' : '')));
const MAGNET_LABEL = { off: t('app.tool.magnetOff'), weak: t('app.tool.magnetWeak'), strong: t('app.tool.magnetStrong') };
let magnetMode = MAGNET_MODES.includes(store.get('magnet', 'off')) ? store.get('magnet', 'off') : 'off';
const TOOL_KEYS = { trend: 'Alt+T', hline: 'Alt+H', vline: 'Alt+V', rect: 'Alt+R', fib: 'Alt+F', channel: 'Alt+C', measure: 'Alt+M', text: 'Alt+X', avwap: 'Alt+W', arrowUp: 'Alt+↑', arrowDown: 'Alt+↓' };
const TOOL_GROUPS = [
  { id: 'cursor', tools: ['cursor'] },
  { id: 'lines', tools: ['trend', 'ray', 'extended', 'arrow', 'channel'] },
  { id: 'levels', tools: ['hline', 'hray', 'vline', 'avwap'] },
  { id: 'shapes', tools: ['rect', 'text'] },
  { id: 'symbols', tools: ['arrowUp', 'arrowDown'] },
  { id: 'fib', tools: ['fib', 'measure'] },
  { id: 'positions', tools: ['long', 'short'] },
];

const DEFAULT_WATCHLIST = [
  '§Crypto', 'BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', 'BINANCE:SOLUSDT', 'OKXF:BTC-USDT',
  '§US Equities', 'YAHOO:AAPL', 'YAHOO:NVDA', 'YAHOO:TSLA', 'YAHOO:MSFT',
  '§Indices & Macro', 'YAHOO:SPY', 'YAHOO:^GSPC', 'YAHOO:EURUSD=X', 'YAHOO:GC=F',
];

const STATUS_TEXT = {
  live: t('common.live'),
  polling: t('app.status.polling'),
  connecting: t('app.status.connecting'),
  reconnecting: t('app.status.reconnecting'),
  error: t('app.status.error'),
  replay: t('app.status.replay'),
};

const b64encode = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const b64decode = (b) => new TextDecoder().decode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));

// ---------------------------------------------------------------------------
// Workspace (layout + every chart's settings)
// ---------------------------------------------------------------------------

function applyHash(state, hash) {
  if (hash.get('s')) state.symbol = hash.get('s');
  if (tfIdOf(hash.get('tf'))) state.tf = tfIdOf(hash.get('tf')); // any timeframe: 45m, 4h, 1D…
}

// What the charts in a layout share: symbol and timeframe off by default,
// the crosshair on.
const DEFAULT_SYNC = { symbol: false, interval: false, crosshair: true, indicators: false };
let _lastIndSyncSig = '';

function loadWorkspace() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (POPOUT) {
    let st = null;
    try { st = hash.get('c') ? JSON.parse(b64decode(hash.get('c'))) : null; } catch { /* ignore */ }
    const s = normalizeChartState(st || {});
    applyHash(s, hash);
    return { layout: '1', active: 0, charts: [s] };
  }
  let w = store.get('workspace', null);
  if (!w || !Array.isArray(w.charts) || !w.charts.length) {
    w = { layout: '1', active: 0, charts: [store.get('state', {})] };
  }
  w.charts = w.charts.map(normalizeChartState);
  w.layout = layoutOf(w.layout).id;
  w.active = Math.max(0, Math.min(w.active || 0, layoutOf(w.layout).n - 1));
  w.sync = { ...DEFAULT_SYNC, ...w.sync };
  applyHash(w.charts[w.active], hash);
  return w;
}

let saveTimer = null;
function saveWorkspace() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    ws.charts = ws.charts.map((s, i) => views[i]?.state || s);
    if (!POPOUT) store.set('workspace', ws);
    const a = activeView?.state;
    if (!a) return;
    const hash = POPOUT
      ? `c=${encodeURIComponent(b64encode(JSON.stringify(a)))}`
      : new URLSearchParams({ s: a.symbol, tf: a.tf }).toString();
    history.replaceState(null, '', `${location.pathname}${location.search}#${hash}`);
  }, 150);
}

// ---------------------------------------------------------------------------
// Charts & layout
// ---------------------------------------------------------------------------

const chartsEl = $('#charts');
const views = [];
let activeView = null;
let aiChat = null;
let maximized = null;
let crosshairOwner = null;

// Resolve the real element under the pointer, even while the workspace owns pointer capture.
new MiddleMouseEraser(chartsEl, (event) => {
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  const view = views.find((v) => !v.destroyed && v.el.contains(hit));
  if (!view) return null;
  const target = view.middleEraseTarget(event, hit);
  return target && { ...target, activate: () => setActive(view) };
});

function createView(state) {
  const v = new ChartView(chartsEl, state, {
    onActivate: (x) => setActive(x),
    onChange: (x) => {
      saveWorkspace();
      if (x === activeView) {
        syncHeader(); syncTitle(); watchlistList.setActive(x.state.symbol); tester.render(); newsPanel.syncSymbol(); optionsPanel.syncSymbol();
        if (!following && syncSettings().indicators) {
          const tpl = indicatorTemplateOf(x.state);
          const sig = JSON.stringify(tpl);
          if (sig !== _lastIndSyncSig) {
            _lastIndSyncSig = sig;
            chartChanged('indicators', x, tpl);
          }
        }
      }
      trading.onViewChange(x);
    },
    onStrategy: (x, entry) => {
      tester.onResult(x, entry);
      if (!x.replay) alerts.checkStrategySignal(x.state.symbol, entry, x.bars);
    },
    onAlpacaKey: () => openAlpacaKey(),
    onStatus: (x) => { if (x === activeView) syncStatus(); },
    onUpdate: (x) => {
      if (x === activeView) syncTitle();
      trading.onChartUpdate(x);
      if (!x.replay) alerts.checkBars(x.state.symbol, x.bars);
    },
    onLoad: (x) => multiReplay?.onViewLoaded(x),
    onReplayAction: (x, action, payload) => multiReplay?.handleAction(x, action, payload),
    onReplay: (x, event, payload) => {
      if (event === 'topup') { multiReplay?.syncReplayBars(); return; }
      trading.onReplay(x, event, payload);
      if (x === activeView) { syncHeader(); syncStatus(); syncTitle(); }
    },
    onReplayTimestampApplied: (x, res) => {
      if (x === activeView && res) {
        embedBridge?.notifyReplayChanged(Boolean(res.active), res.time ?? null, x.full || x.state?.symbol || '');
      }
    },
    onMarkerClick: (marker, x) => {
      activeSignalMarker = marker;
      embedBridge?.notifyMarkerClicked(marker, x.full || x.state?.symbol || '', x.state?.tf || '');
      renderResearchContextBar();
    },
    onPaperDrag: (x, id, price) => trading.onDrag(x, id, price),
    onQuickTrade: (x, side, qty) => { setActive(x); trading.quickTrade(x, side, qty); },
    onQuickQty: (x, qty) => trading.setQty(qty, x.state.symbol),
    onCrosshair: syncCrosshair,
    onSymbol: (x, full) => chartChanged('symbol', x, full),
    onTimeframe: (x, tf) => chartChanged('interval', x, tf),
    onToolChange: (x, tool) => { if (x === activeView) setToolUI(tool); },
    onDrawingHistory: (x) => { if (x === activeView) syncDrawingHistory(); },
    onMaximize: (x) => setMaximized(maximized === x ? null : x),
    onPopout: popout,
    onSearch: (x) => { setActive(x); search.open('open'); },
    onEditScript: (x, id) => { if (id) editor.edit(id); },
    onSettings: () => openSettings(),
    onCreateAlert: (x, price) => openAlertDialog(x.state.symbol, price, x.meta.precision),
    onEditAlertLine: (x, id) => { setActive(x); openAlertLineDialog(id); },
  });
  v.setAlerts(alerts.items);
  return v;
}

function newChartState() {
  const base = activeView?.state || ws.charts[0] || normalizeChartState();
  const used = new Set(ws.charts.map((s) => s.symbol));
  const symbol = symbolsOf(watchSymbols).find((s) => !used.has(s)) || base.symbol;
  return cloneChartState(base, { symbol, compares: [] });
}

function applyLayout(id) {
  const layout = layoutOf(id);
  ws.layout = layout.id;
  while (ws.charts.length < layout.n) ws.charts.push(newChartState());
  while (views.length > layout.n) {
    const v = views.pop();
    if (v === activeView) activeView = null;
    v.destroy();
  }
  let loadIdx = 0;
  for (let i = views.length; i < layout.n; i++) {
    const v = createView(ws.charts[i]);
    ws.charts[i] = v.state;
    views.push(v);
    const delay = loadIdx++ * 120;
    if (delay === 0) v.load();
    else setTimeout(() => { if (!v.destroyed) v.load(); }, delay);
  }
  chartsEl.dataset.layout = layout.id;
  paneSizes = validSizes(layout, savedSizes[layout.id]);
  renderPanes();
  setMaximized(null);
  setActive(views[Math.min(ws.active, layout.n - 1)], true);
  multiReplay?.onLayoutChanged();
  renderLayoutMenu();
  saveWorkspace();
}

// --- Pane sizes ------------------------------------------------------------------------
// Panes are placed from layouts.js as fractions of the chart area (CSS turns them into
// positions), with a divider on every edge between panes. Dragging one resizes the panes on
// either side; double-clicking it makes that split equal again. Sizes are saved per layout.
const storedSizes = store.get('layoutSizes', null);
const savedSizes = storedSizes && typeof storedSizes === 'object' && !Array.isArray(storedSizes) ? storedSizes : {};
let paneSizes = [];
let splitEls = [];

function placeBox(el, r) {
  for (const k of ['x', 'y', 'w', 'h']) el.style.setProperty(`--${k}`, +r[k].toFixed(6));
}

function renderPanes() {
  const layout = layoutOf(ws.layout);
  paneRects(layout, paneSizes).forEach((r, i) => {
    const el = views[i]?.el;
    if (!el) return;
    placeBox(el, r);
    // The 1px line between panes is the gap on their right and bottom edges.
    el.style.setProperty('--gx', r.x + r.w < 0.9999 ? '1px' : '0px');
    el.style.setProperty('--gy', r.y + r.h < 0.9999 ? '1px' : '0px');
  });
  const list = dividers(layout, paneSizes);
  if (list.length !== splitEls.length || list.some((d, i) => splitEls[i].dataset.split !== d.id || splitEls[i].dataset.axis !== d.axis)) {
    for (const el of splitEls) el.remove();
    splitEls = list.map((d) => {
      const el = document.createElement('div');
      el.className = 'split';
      el.dataset.split = d.id;
      el.dataset.axis = d.axis;
      el.title = t('app.split');
      chartsEl.append(el);
      return el;
    });
  }
  list.forEach((d, i) => placeBox(splitEls[i], d));
}

function saveSizes() {
  if (POPOUT) return;
  savedSizes[ws.layout] = sizesEntry(layoutOf(ws.layout), paneSizes);
  store.set('layoutSizes', savedSizes);
}

chartsEl.addEventListener('pointerdown', (e) => {
  const el = e.target.closest?.('.split');
  if (!el || e.button !== 0) return;
  const layout = layoutOf(ws.layout);
  const d = dividers(layout, paneSizes).find((x) => x.id === el.dataset.split);
  if (!d) return;
  e.preventDefault();
  const along = d.axis === 'x' ? 'clientX' : 'clientY';
  const r = chartsEl.getBoundingClientRect();
  const box = { w: r.width, h: r.height };
  const from = e[along], start = d.axis === 'x' ? d.x * box.w : d.y * box.h;
  let at = from, frame = 0;
  // One update per frame: the charts resize (and redraw) as the panes change size.
  const apply = () => {
    frame = 0;
    paneSizes = moveDivider(layout, paneSizes, d.id, start + at - from, box);
    renderPanes();
  };
  const move = (ev) => { at = ev[along]; if (!frame) frame = requestAnimationFrame(apply); };
  const up = (ev) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    if (ev.type === 'pointerup') at = ev[along];
    cancelAnimationFrame(frame);
    apply();
    el.classList.remove('on');
    delete document.body.dataset.resizing;
    saveSizes();
  };
  try { el.setPointerCapture(e.pointerId); } catch { /* not a live pointer (synthetic events) */ }
  el.classList.add('on');
  document.body.dataset.resizing = d.axis;
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
});

chartsEl.addEventListener('dblclick', (e) => {
  const el = e.target.closest?.('.split');
  if (!el) return;
  paneSizes = resetSplit(layoutOf(ws.layout), paneSizes, el.dataset.split);
  renderPanes();
  saveSizes();
});

function setActive(v, force = false) {
  if (!v || (v === activeView && !force)) return;
  if (activeView && activeView !== v) {
    activeView.cancelDrawing();
    activeView.setTool('cursor');
  }
  activeView = v;
  _lastIndSyncSig = JSON.stringify(indicatorTemplateOf(v.state));
  ws.active = views.indexOf(v);
  for (const x of views) x.setActive(x === v && views.length > 1);
  syncHeader();
  syncStatus();
  syncTitle();
  watchlistList.setActive(v.state.symbol);
  marketsList.setActive(v.state.symbol);
  setToolUI(v.drawings.tool);
  tester.setView(v);
  newsPanel.syncSymbol();
  optionsPanel.syncSymbol();
  trading.onViewChange(v);
  multiReplay?.onActiveViewChanged(v);
  saveWorkspace();
}

function setMaximized(v) {
  maximized = v;
  chartsEl.classList.toggle('has-max', !!v);
  for (const x of views) x.el.classList.toggle('max', x === v);
}

/** Mirror the crosshair across charts (aligned to each timeframe's full bar interval). */
let _xhRaf = 0, _xhPending = null;
function syncCrosshair(src, param) {
  if (views.length < 2 || !syncSettings().crosshair) return;
  _xhPending = { src, param };
  if (_xhRaf) return;
  _xhRaf = requestAnimationFrame(() => {
    _xhRaf = 0;
    const job = _xhPending;
    _xhPending = null;
    if (!job || views.length < 2 || !syncSettings().crosshair) return;
    _applySyncCrosshair(job.src, job.param);
  });
}
function _applySyncCrosshair(src, param) {
  if (param.point && param.time != null) {
    crosshairOwner = src;
    const idx = src.indexOfTime(param.time);
    const tz = src.meta?.tzOffset || 0;
    const bounds = idx >= 0 ? barUtcBounds(src.bars, idx, src.tf, tz) : null;
    const target = bounds
      ? { ...bounds, utc: bounds.startUtc, srcTfSec: src.tf.sec, srcTzOffset: tz }
      : { utc: src.utcAt(param.time), startUtc: src.utcAt(param.time), startChart: param.time, srcTfSec: src.tf.sec, srcTzOffset: tz };
    for (const v of views) if (v !== src) v.showCrosshairAt(target);
  } else if (crosshairOwner === src) {
    crosshairOwner = null;
    for (const v of views) if (v !== src) v.showCrosshairAt(null);
  }
}

function popout(v) {
  const url = `${location.pathname}?popout=1#c=${encodeURIComponent(b64encode(JSON.stringify(v.state)))}`;
  const w = window.open(url, '_blank', 'popup=yes,width=1100,height=720');
  if (!w) toast(t('app.popupBlocked'));
}

// --- Sync across charts (Layout menu) ------------------------------------------------
// When the active chart's symbol or timeframe changes and that kind of sync is on, every
// other chart follows, including pop-out windows (through a BroadcastChannel). Pop-outs use
// the main window's settings.
const syncSettings = () => (POPOUT ? { ...DEFAULT_SYNC, ...store.get('workspace', null)?.sync } : ws.sync);
const syncChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wickline-sync') : null;
let following = false;

function followAll(kind, value, src) {
  following = true; // the charts that follow must not broadcast in turn
  try {
    for (const v of views) {
      if (v === src) continue;
      if (kind === 'symbol') v.setSymbol(value);
      else if (kind === 'interval') v.setTimeframe(value);
      else if (kind === 'indicators') {
        const { indicators, activeStrategy } = indicatorsFromTemplate(value);
        v.setIndicators(indicators, activeStrategy);
      }
    }
  } finally {
    following = false;
  }
}

function chartChanged(kind, v, value) {
  if (following || v !== activeView || !syncSettings()[kind]) return;
  followAll(kind, value, v);
  syncChannel?.postMessage({ kind, value });
}

if (syncChannel) {
  syncChannel.onmessage = (e) => {
    const { kind, value } = e.data || {};
    if ((kind === 'symbol' || kind === 'interval' || kind === 'indicators') && syncSettings()[kind]) followAll(kind, value, null);
  };
}

function setSync(kind, on) {
  ws.sync = { ...ws.sync, [kind]: on };
  saveWorkspace();
  renderLayoutMenu();
  if (!on || !activeView) {
    if (kind === 'crosshair' && !on) for (const v of views) v.showCrosshairAt(null);
    return;
  }
  // Turning it on brings every chart in line with the active one right away.
  if (kind === 'symbol') chartChanged('symbol', activeView, activeView.state.symbol);
  if (kind === 'interval') chartChanged('interval', activeView, activeView.state.tf);
  if (kind === 'indicators') {
    const tpl = indicatorTemplateOf(activeView.state);
    _lastIndSyncSig = JSON.stringify(tpl);
    chartChanged('indicators', activeView, tpl);
  }
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

// Timeframes (js/timeframe-ui.js): favourite buttons + ▾ menu, and the "Change interval" box
// that typing a number opens.
const tfBar = new TimeframeBar($('#tf-group'), {
  getTf: () => activeView?.state.tf,
  setTf: (id) => activeView?.setTimeframe(id),
  onResize: () => fitHeader(),
});
const intervalBox = new IntervalBox({
  apply: (id) => activeView?.setTimeframe(id),
  search: (text) => search.open('open', text),
});

$('#chart-type').innerHTML = CHART_TYPES.map(([k, label]) => `<option value="${k}">${label}</option>`).join('');

$('#ext-btn').addEventListener('click', () => {
  extendedHours.on = !extendedHours.on;
  for (const v of views) {
    v.syncExtButton();
    if (!v.isCrypto) v.load();
  }
  multiReplay?.onExtendedHoursChanged();
  syncHeader();
  toast(extendedHours.on ? t('app.ext.on') : t('app.ext.off'));
});

const gotoBtn = $('#goto-btn');
const gotoPop = $('#goto-pop');
const datePicker = gotoPop ? mountDatePicker(gotoPop, {
  onGo: (val) => { gotoPop.hidden = true; activeView?.jumpToDate?.(val); },
  onClose: () => { gotoPop.hidden = true; },
}) : null;
function openTopGoTo() {
  if (!gotoPop || !datePicker || !activeView) return;
  if (!gotoPop.hidden) { gotoPop.hidden = true; return; }
  if (activeView.bars?.length) {
    const r = activeView.chart?.timeScale?.().getVisibleLogicalRange?.();
    const mid = r ? Math.max(0, Math.min(activeView.bars.length - 1, Math.round((r.from + r.to) / 2))) : activeView.bars.length - 1;
    datePicker.setDate(new Date(activeView.bars[mid].time * 1000));
  }
  openMenu(gotoPop, gotoBtn.classList.contains('ovf') ? moreBtn : gotoBtn);
}
window.__openGoToDate = openTopGoTo;
gotoBtn?.addEventListener('click', openTopGoTo);

/**
 * Hides header button labels, a group at a time, until every button fits (rather than fixed
 * breakpoints, which break whenever a button is added or fonts differ).
 */
const topbar = $('.topbar');
const HEADER_STEPS = ['hdr-1', 'hdr-2', 'hdr-3', 'hdr-4', 'hdr-5', 'hdr-6'];
// If icons alone still don't fit, these move into the "⋯" menu, right-most first. The symbol,
// timeframes and chart type always stay on the bar.
const OVERFLOW = ['fg-btn', 'wl-btn', 'shot-btn', 'pop-btn', 'settings-btn', 'log-btn', 'ext-btn', 'goto-btn',
  'redo-btn', 'undo-btn',
  'layout-btn', 'alert-btn', 'tr-btn', 'rp-btn', 'tools-btn', 'ed-btn', 'ind-btn', 'compare-btn'];
const toolsBtn = $('#tools-btn');
const toolsMenu = $('#tools-menu');
const favActionsBar = $('#fav-actions-bar');
const moreBtn = $('#more-btn');
const moreMenu = $('#more-menu');
const favoriteActions = new FavoriteActionsState();
window.__wicklineFavActions = favoriteActions;

const ACTION_STAR_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg>';
const moreLabel = (b) => b.querySelector('span:not(.more-icon)')?.textContent.trim()
  || b.title.split(/[:(：（]/)[0].trim()
  || b.getAttribute('aria-label')
  || b.textContent.trim();

function makeActionStar(id, label) {
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'action-favorite';
  star.dataset.favAction = id;
  star.dataset.favLabel = label;
  star.innerHTML = ACTION_STAR_SVG;
  syncOneActionStar(star);
  return star;
}

function syncOneActionStar(star) {
  const id = star.dataset.favAction;
  const label = star.dataset.favLabel || id;
  const on = favoriteActions.has(id);
  const title = on ? `Remove ${label} from bar` : `Pin ${label} to bar`;
  star.classList.toggle('on', on);
  star.setAttribute('aria-pressed', String(on));
  star.setAttribute('aria-label', title);
  star.title = title;
}

function syncActionFavoriteStars() {
  for (const star of document.querySelectorAll('[data-fav-action]')) syncOneActionStar(star);
}

function syncFavActionsActive() {
  if (!favActionsBar) return;
  for (const btn of favActionsBar.querySelectorAll('[data-fav-proxy]')) {
    const src = document.getElementById(btn.dataset.favProxy);
    if (src) btn.classList.toggle('on', src.classList.contains('on'));
  }
}

function renderFavActionsBar() {
  if (!favActionsBar) return;
  const pinned = favoriteActions.list().filter((id) => TOOLS_MENU_ACTION_SET.has(id));
  const buttons = [];
  for (const id of pinned) {
    const src = document.getElementById(id);
    if (!src || (POPOUT && src.classList.contains('hide-popout'))) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tb-btn icon fav-act-btn${src.classList.contains('on') ? ' on' : ''}`;
    btn.dataset.favProxy = id;
    const label = moreLabel(src);
    btn.title = src.title || label;
    btn.setAttribute('aria-label', label);
    const svgEl = src.querySelector('svg');
    if (svgEl) btn.appendChild(svgEl.cloneNode(true));
    else btn.textContent = label.slice(0, 2);
    buttons.push(btn);
  }
  favActionsBar.replaceChildren(...buttons);
  favActionsBar.hidden = !buttons.length;
}

favActionsBar?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-fav-proxy]');
  if (!btn) return;
  document.getElementById(btn.dataset.favProxy)?.click();
});

const overflows = () => topbar.scrollWidth > topbar.clientWidth;
const shown = (el) => el.offsetParent !== null;
function fitHeader() {
  topbar.classList.remove(...HEADER_STEPS, 'hdr-7');
  for (const el of topbar.querySelectorAll('.ovf')) el.classList.remove('ovf');
  moreBtn.hidden = true;
  for (const c of HEADER_STEPS) {
    if (!overflows()) break;
    topbar.classList.add(c);
  }
  if (overflows()) {
    moreBtn.hidden = false;
    for (const id of orderOverflowIds(OVERFLOW, favoriteActions.actions)) {
      if (!overflows()) break;
      const b = document.getElementById(id);
      if (b && shown(b)) b.classList.add('ovf'); // ones already hidden (Ext off, pop-out window...) stay out of the menu
    }
    if (overflows()) topbar.classList.add('hdr-7'); // phones: only the active timeframe (the ▾ lists them all)
    // No divider left dangling before the spacer or another divider.
    for (const d of topbar.querySelectorAll('.divider')) {
      let n = d.nextElementSibling;
      while (n && !shown(n)) n = n.nextElementSibling;
      if (!n || n.matches('.divider, .spacer')) d.classList.add('ovf');
    }
  }
  if (moreBtn.hidden) moreMenu.hidden = true;
  else if (!moreMenu.hidden) renderMoreMenu();
}

function buildMoreRow(b) {
  const row = document.createElement('div');
  row.className = 'more-row';
  const item = document.createElement('button');
  item.type = 'button';
  item.className = `more-item${b.classList.contains('on') ? ' on' : ''}`;
  item.dataset.for = b.id;
  item.disabled = b.disabled;
  item.title = b.title;
  item.setAttribute('role', 'menuitem');
  const icon = document.createElement('span');
  icon.className = 'more-icon';
  icon.append(...[...b.querySelectorAll('svg')].map((s) => s.cloneNode(true)));
  const label = document.createElement('span');
  const lblText = moreLabel(b);
  label.textContent = lblText;
  item.append(icon, label);
  row.append(item, makeActionStar(b.id, lblText));
  return row;
}

function renderMoreMenu() {
  const overflowRows = OVERFLOW.toReversed()
    .map((id) => document.getElementById(id))
    .filter((b) => b && b.classList.contains('ovf'))
    .map(buildMoreRow);
  const pinnedOnBar = favoriteActions.list()
    .filter((id) => OVERFLOW.includes(id))
    .map((id) => document.getElementById(id))
    .filter((b) => b && !b.classList.contains('ovf') && !b.hidden);
  if (pinnedOnBar.length) {
    const hdr = document.createElement('div');
    hdr.className = 'more-section';
    hdr.textContent = 'Pinned on bar';
    overflowRows.push(hdr, ...pinnedOnBar.map(buildMoreRow));
  }
  moreMenu.replaceChildren(...overflowRows);
}
moreBtn.addEventListener('click', () => {
  if (!moreMenu.hidden) { moreMenu.hidden = true; return; }
  renderMoreMenu();
  openMenu(moreMenu, moreBtn);
});
moreMenu.addEventListener('click', (e) => {
  const star = e.target.closest('[data-fav-action]');
  if (star) { e.stopPropagation(); favoriteActions.toggle(star.dataset.favAction); return; }
  const item = e.target.closest('[data-for]');
  if (!item) return;
  moreMenu.hidden = true;
  document.getElementById(item.dataset.for).click();
});
favoriteActions.onChange(() => {
  syncActionFavoriteStars();
  renderFavActionsBar();
  fitHeader();
});
renderFavActionsBar();
new ResizeObserver(fitHeader).observe(topbar);
document.fonts?.ready.then(fitHeader);

function syncDrawingHistory() {
  for (const [id, enabled] of [['undo-btn', activeView?.drawings.canUndo], ['redo-btn', activeView?.drawings.canRedo]]) {
    document.getElementById(id).disabled = !enabled;
    const item = moreMenu.querySelector(`[data-for="${id}"]`);
    if (item) item.disabled = !enabled;
  }
}

function syncHeader() {
  syncDrawingHistory();
  const v = activeView;
  if (!v) return;
  fearGreed?.sync(multiReplay?.active ? multiReplay.clock : null);
  $('#symbol-ticker').textContent = v.ticker;
  tfBar.sync(v.state.tf); // highlights it, adding a button if it isn't a favourite
  aiChat?.syncContext();
  embedBridge?.notifySymbol(v.full, v.state.tf);
  // Extended hours only matter for stocks on intraday timeframes.
  $('#ext-btn').hidden = v.isCrypto;
  $('#ext-btn').classList.toggle('on', extendedHours.on);
  $('#chart-type').value = v.state.chartType;
  queueMicrotask(fitHeader);
  $('#log-btn').classList.toggle('on', v.state.logScale);
  const rpOn = !!(multiReplay?.isActive || v.replay || v.replayPick);
  $('#rp-btn').classList.toggle('on', rpOn);
  $('#rp-btn').title = rpOn ? t('app.hdr.rpExit') : t('app.hdr.rpTip');
  const src = SOURCES[v.source];
  $('#source').textContent = src?.crypto
    ? t('app.src.crypto', { name: src.name })
    : v.source === 'MOOMOO'
      ? 'Moomoo'
      : modeNow === 'static'
        ? t('app.src.static')
        : t('app.src.yahoo');
}

// ---------------------------------------------------------------------------
// Data sources (static site vs optional server) and settings
// ---------------------------------------------------------------------------

let modeNow = null;
const IS_DESKTOP = navigator.userAgent.includes('Electron');
const settingsModal = $('#settings-modal');

function syncDataMode() {
  const btn = $('#data-mode');
  btn.hidden = !modeNow;
  if (modeNow === 'server') btn.textContent = IS_DESKTOP ? t('app.mode.desktop') : t('app.mode.server');
  else btn.textContent = settings.tdKey ? t('app.mode.tdKey') : t('app.mode.cryptoOnly');
  btn.classList.toggle('warn', modeNow === 'static' && !settings.tdKey);
}

// Language: "System default", then each language under its own name (so anyone can find theirs).
$('#set-lang').innerHTML = `<option value="">${esc(t('app.set.langSystem'))}</option>`
  + LANGUAGES.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('');

/** Settings, at the Alpaca key (the history section appears once the app's server has answered). */
async function openAlpacaKey() {
  openSettings();
  for (let k = 0; k < 30 && $('#set-history').hidden; k++) await new Promise((r) => setTimeout(r, 100));
  const input = $('#set-alpaca-id');
  if ($('#set-history').hidden || !input) return;
  input.scrollIntoView({ block: 'center' });
  input.focus();
}

// A key added or removed (history-ui.js): stock charts whose history ran out try again, and the
// Strategy Tester's date ranges are tested again with it.
window.addEventListener('wickline:alpaca', () => {
  for (const v of views) v.alpacaKeyChanged();
  tester.resetRanges();
});

function openSettings() {
  openHistorySettings(); // downloaded history: only with the app's own server
  $('#set-lang').value = savedLang() ?? '';
  $('#set-td-key').value = settings.tdKey;
  $('#set-td-rate').value = settings.tdRate;
  $('#set-api').value = settings.apiBase;
  $('#set-status').textContent = '';
  $('#set-updates-row').hidden = !IS_DESKTOP;
  $('#set-updates').checked = store.get('updateCheck', true) !== false;
  $('#set-fg').checked = fearGreed.visible;
  const evBox = $('#set-events');
  if (evBox) evBox.checked = eventMarkersEnabled();
  const bkStat = $('#set-backup-status');
  if (bkStat) { bkStat.hidden = true; bkStat.textContent = ''; }
  // The running version, for bug reports (the desktop app and `npm start`; a static site has no server to ask).
  const ver = $('#set-version');
  ver.hidden = true;
  if (modeNow === 'server') {
    fetch(apiUrl('api/health')).then((r) => r.json()).then((j) => {
      if (j?.version) { ver.textContent = t('app.set.version', { version: j.version }); ver.hidden = false; }
    }).catch(() => {});
  }
  $('#set-status').className = 'form-note set-status';
  // The Twelve Data key is only for the static website; with a server (the desktop app, `npm start`) nothing needs a key.
  const isStatic = modeNow !== 'server';
  $('#set-static').hidden = !isStatic;
  $('#set-adv').hidden = !isStatic;
  $('#set-test').hidden = !isStatic;
  $('#set-mode').innerHTML = !isStatic
    ? (IS_DESKTOP ? t('app.set.modeDesktop') : t('app.set.modeServer'))
    : t('app.set.modeStatic');
  openProxySettings(isStatic);
  renderAppearance();
  settingsModal.hidden = false;
  (isStatic ? $('#set-td-key') : $('#set-lang')).focus();
}

// Network proxy: a setting of the desktop app itself (desktop/preload.cjs). A website goes through
// whatever proxy the browser uses, and `npm start` through the one in its WICKLINE_PROXY variable.
const desktopApi = window.wicklineDesktop || null;
let proxyLoaded = null;

async function openProxySettings(isStatic) {
  $('#set-proxy').hidden = !desktopApi;
  $('#set-proxy-web').hidden = !!desktopApi;
  $('#set-proxy-web').textContent = isStatic ? t('app.proxy.webStatic') : t('app.proxy.webServer');
  proxyLoaded = null;
  if (!desktopApi) return;
  const p = await desktopApi.getProxy().catch(() => null);
  if (!p) { $('#set-proxy').hidden = true; return; }
  proxyLoaded = p;
  $('#set-proxy-mode').value = p.mode;
  $('#set-proxy-server').value = p.server;
  syncProxyRow();
  showProxyNow(p);
}

function showProxyNow(p) {
  $('#set-proxy-now').textContent = p.active && p.active !== 'direct'
    ? t('app.proxy.now', { proxy: p.active }) : p.mode === 'off' ? '' : t('app.proxy.direct');
}

function syncProxyRow() {
  $('#set-proxy-row').hidden = $('#set-proxy-mode').value !== 'manual';
}

$('#set-proxy-mode').addEventListener('change', () => {
  syncProxyRow();
  if ($('#set-proxy-mode').value === 'manual') $('#set-proxy-server').focus();
});

// Why the desktop app can't use a proxy comes in English (lib/proxy.mjs): shown in the UI language.
const PROXY_ERRORS = {
  'Enter the proxy as host:port, e.g. 127.0.0.1:7890.': 'app.proxy.err.empty',
  'That isn\'t a proxy address. Use host:port, e.g. 127.0.0.1:7890.': 'app.proxy.err.invalid',
  'The proxy address needs a host.': 'app.proxy.err.host',
  'Enter only the proxy\'s host and port, no path.': 'app.proxy.err.path',
  'Add the proxy\'s port, e.g. 127.0.0.1:7890.': 'app.proxy.err.port',
  'Proxies that need a password aren\'t supported. Use a local proxy app, or "Use system proxy".': 'app.proxy.err.auth',
};
function proxyError(msg) {
  if (!msg) return t('app.proxy.failed');
  if (PROXY_ERRORS[msg]) return t(PROXY_ERRORS[msg]);
  const type = /^Unsupported proxy type "(.*)"\. Use http:\/\/, https:\/\/ or socks5:\/\/\.$/.exec(msg);
  return type ? t('app.proxy.err.scheme', { type: type[1] }) : msg;
}

/** Saves a changed proxy setting; false (with the reason shown) if it can't be used. */
async function saveProxySettings() {
  if (!desktopApi || !proxyLoaded) return true;
  const next = { mode: $('#set-proxy-mode').value, server: $('#set-proxy-server').value.trim() };
  if (next.mode === proxyLoaded.mode && next.server === proxyLoaded.server) return true;
  const r = await desktopApi.setProxy(next).catch((e) => ({ ok: false, error: e.message }));
  if (r?.ok) return true;
  const status = $('#set-status');
  status.textContent = proxyError(r?.error);
  status.className = 'form-note set-status bad';
  if (next.mode === 'manual') $('#set-proxy-server').focus();
  return false;
}

$('#settings-btn').addEventListener('click', openSettings);
$('#data-mode').addEventListener('click', openSettings);
settingsModal.addEventListener('mousedown', (e) => { if (e.target === settingsModal) settingsModal.hidden = true; });
settingsModal.querySelector('.close').addEventListener('click', () => { settingsModal.hidden = true; });
settingsModal.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); }); // Escape reaches the key handler, which closes it
$('#set-test-conn')?.addEventListener('click', async () => {
  const btn = $('#set-test-conn');
  const result = $('#set-conn-result');
  if (!result) return;
  btn.disabled = true;
  result.style.color = 'var(--muted)';
  result.textContent = 'Testing connection to Moomoo WebSocket gateway…';

  try {
    const res = await fetch(apiUrl('api/test/connection'));
    const data = await res.json();

    if (!data.ok) throw new Error(data.error || 'Connection failed');

    const moomoo = data.moomoo;
    if (moomoo.authenticated) {
      result.style.color = 'var(--up, #2ebd85)';
      result.innerHTML = `✓ <b>Moomoo WS Active:</b> Connected & authenticated (v${data.version}). Real-time US stock quotes are streaming from Moomoo.`;
    } else if (moomoo.configured) {
      result.style.color = 'var(--down, #f6465d)';
      result.innerHTML = `⚠ <b>Moomoo WS Error / Connecting:</b> ${esc(moomoo.message)}. Falling back to Yahoo stream.`;
    } else {
      result.style.color = 'var(--muted)';
      result.innerHTML = `ℹ <b>Moomoo WS Not Configured:</b> Using default Yahoo data stream.`;
    }
  } catch (err) {
    result.style.color = 'var(--down, #f6465d)';
    result.textContent = `✕ Connection test failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$('#set-test').addEventListener('click', async () => {
  const status = $('#set-status');
  const key = $('#set-td-key').value.trim();
  if (!key) { status.textContent = t('app.set.pasteKey'); status.className = 'form-note set-status bad'; return; }
  status.textContent = t('app.set.checking');
  status.className = 'form-note set-status';
  try {
    const u = await tdCheckKey(key);
    status.textContent = t('app.set.keyWorks', { plan: u.plan_category || t('app.set.plan'), used: u.current_usage ?? 0, limit: u.plan_limit ?? '?' });
    status.className = 'form-note set-status ok';
  } catch (e) {
    status.textContent = t('app.set.keyFailed', { error: e.message });
    status.className = 'form-note set-status bad';
  }
});
$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const proxyChanged = !!(desktopApi && proxyLoaded && (
    $('#set-proxy-mode').value !== proxyLoaded.mode
    || $('#set-proxy-server').value.trim() !== proxyLoaded.server
  ));
  if (!(await saveProxySettings())) return;
  const nextTdKey = $('#set-td-key').value.trim();
  const nextTdRate = Math.max(1, Math.round(Number($('#set-td-rate').value) || 8));
  const nextApiBase = $('#set-api').value.trim();
  const nextLang = $('#set-lang').value || null; // '' = follow the system
  const needsReload = proxyChanged
    || nextTdKey !== settings.tdKey
    || nextTdRate !== settings.tdRate
    || nextApiBase !== settings.apiBase
    || nextLang !== (savedLang() ?? null);
  settings.set('tdKey', nextTdKey);
  settings.set('tdRate', nextTdRate);
  settings.set('apiBase', nextApiBase);
  setLang(nextLang);
  fearGreed.setVisible($('#set-fg').checked);
  const evBox = $('#set-events');
  if (evBox) setEventMarkersEnabled(evBox.checked);
  settingsModal.hidden = true;
  if (needsReload) location.reload(); // only reload when data sources, proxy, or language changed
});

$('#set-backup-export')?.addEventListener('click', () => {
  const { summary } = downloadWorkspaceBackup();
  const st = $('#set-backup-status');
  if (st) {
    st.textContent = `Exported ${summary.totalKeys} workspace entries (${summary.drawings} charts with drawings, ${summary.scripts} scripts, ${summary.alerts} alerts, ${summary.journal} journal trades).`;
    st.className = 'form-note set-status ok';
    st.hidden = false;
  }
});

$('#set-backup-import')?.addEventListener('click', () => {
  const input = $('#set-backup-file');
  if (input) { input.value = ''; input.click(); }
});

$('#set-backup-file')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const st = $('#set-backup-status');
  try {
    const text = await file.text();
    const res = parseWorkspaceBackup(text);
    if (!res.ok) {
      if (st) { st.textContent = res.error; st.className = 'form-note set-status bad'; st.hidden = false; }
      return;
    }
    const mode = $('#set-backup-mode')?.value === 'replace' ? 'replace' : 'merge';
    const sum = res.summary;
    const msg = `${mode === 'replace' ? 'Replace your entire workspace' : 'Merge into your current workspace'} with ${sum.totalKeys} entries (${sum.drawings} drawing sets, ${sum.scripts} scripts, ${sum.alerts} alerts, ${sum.journal} journal trades)? The page will reload to apply.`;
    if (!await askConfirm(msg, { ok: mode === 'replace' ? 'Replace & reload' : 'Merge & reload', danger: mode === 'replace' })) return;
    const applied = applyWorkspaceBackup(res.backup, { mode });
    if (!applied.ok) {
      if (st) { st.textContent = applied.error; st.className = 'form-note set-status bad'; st.hidden = false; }
      return;
    }
    location.reload();
  } catch (err) {
    if (st) { st.textContent = err?.message || 'Could not read backup file.'; st.className = 'form-note set-status bad'; st.hidden = false; }
  }
});

function syncStatus() {
  const view = activeView;
  const s = view?.status || 'connecting';
  let text = STATUS_TEXT[s] || s;
  const updated = view?.lastUpdateAt;
  if (view && !view.replay && updated && (s === 'live' || s === 'polling')) {
    const age = Math.max(0, Math.round((Date.now() - updated) / 1000));
    text += age < 60 ? ` · ${age}s ago` : ` · ${Math.floor(age / 60)}m ago`;
  }
  $('#status').className = `status ${s}`;
  $('#status-text').textContent = text;
}

setInterval(() => {
  const s = activeView?.status;
  if (!document.hidden && (s === 'live' || s === 'polling')) syncStatus();
}, 1000);

function syncTitle() {
  const v = activeView;
  if (!v) return;
  const last = v.lastBar;
  const prev = v.bars[v.bars.length - 2];
  if (!last || !v.feed) { document.title = `${v.ticker} · Wickline`; return; } // loading or failed
  if (v.replay) { document.title = t('app.titleReplay', { ticker: v.ticker, price: v.formatPrice(last.close) }); return; }
  const pct = prev ? ((last.close - prev.close) / prev.close) * 100 : 0;
  document.title = `${v.ticker} ${v.formatPrice(last.close)} ${pct >= 0 ? '▲' : '▼'}${fixed(Math.abs(pct), 2)}% · Wickline`;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}

$('#chart-type').addEventListener('change', (e) => activeView?.setChartType(e.target.value));
$('#log-btn').addEventListener('click', () => activeView?.setLogScale(!activeView.state.logScale));
$('#undo-btn').addEventListener('click', () => activeView?.undoDrawing());
$('#redo-btn').addEventListener('click', () => activeView?.redoDrawing());
$('#shot-btn').addEventListener('click', () => activeView?.screenshot());
$('#pop-btn').addEventListener('click', () => activeView && popout(activeView));
$('#compare-btn').addEventListener('click', () => search.open('compare'));
$('#ai-btn')?.addEventListener('click', () => {
  const isAiActive = document.body.classList.contains('ai-tab-open');
  if (window.innerWidth > 900) {
    const isClosed = document.body.classList.contains('wl-closed');
    if (!isClosed && isAiActive) {
      document.body.classList.add('wl-closed');
      $('#wl-btn')?.classList.remove('on');
      $('#ai-btn')?.classList.remove('on');
      window.dispatchEvent(new Event('resize'));
      return;
    }
    document.body.classList.remove('wl-closed');
    $('#wl-btn')?.classList.add('on');
    showTab('ai');
  } else {
    const isOpen = document.body.classList.contains('wl-open');
    if (isOpen && isAiActive) {
      document.body.classList.remove('wl-open');
      $('#wl-btn')?.classList.remove('on');
      $('#ai-btn')?.classList.remove('on');
      window.__wlMobNavSync?.();
      window.dispatchEvent(new Event('resize'));
      return;
    }
    document.body.classList.add('wl-open');
    $('#wl-btn')?.classList.add('on');
    showTab('ai');
    window.__wlMobNavSync?.();
  }
});
$('#wl-btn').addEventListener('click', () => {
  if (window.innerWidth > 900) {
    const closed = document.body.classList.toggle('wl-closed');
    $('#wl-btn').classList.toggle('on', !closed);
    $('#ai-btn')?.classList.toggle('on', !closed && document.body.classList.contains('ai-tab-open'));
  } else {
    const open = document.body.classList.toggle('wl-open');
    $('#wl-btn').classList.toggle('on', open);
    $('#ai-btn')?.classList.toggle('on', open && document.body.classList.contains('ai-tab-open'));
    window.__wlMobNavSync?.();
  }
  window.dispatchEvent(new Event('resize'));
});
$('#wl-reopen-tab')?.addEventListener('click', () => {
  document.body.classList.remove('wl-closed');
  $('#wl-btn')?.classList.add('on');
  $('#ai-btn')?.classList.toggle('on', document.body.classList.contains('ai-tab-open'));
  window.dispatchEvent(new Event('resize'));
});

// Theme: light/dark, presets and the user's own colors (js/theme.js)
function applyTheme(name) {
  document.documentElement.dataset.theme = name;
  store.set('theme', name);
  applyAppearance();
  if (!settingsModal.hidden) renderAppearance();
}

const setAppearanceEl = $('#set-appearance');
function syncStyleSwitchUI() {
  const cur = uiStyle();
  for (const b of document.querySelectorAll('[data-ui-style-pick]')) {
    const on = b.dataset.uiStylePick === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
function syncThemeSwitchUI() {
  const cur = currentMode();
  for (const b of document.querySelectorAll('[data-theme-pick]')) {
    const on = b.dataset.themePick === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
function renderAppearance() {
  syncStyleSwitchUI();
  syncThemeSwitchUI();
  const mode = currentMode();
  $('#appear-presets').innerHTML = Object.entries(PRESETS).map(([id, p]) => {
    const c = p[mode];
    return `<button type="button" class="appear-preset${id === presetId() ? ' on' : ''}" data-preset="${id}">
      <span class="appear-swatch" style="background:${c.chartBg}">
        <i style="background:${c.up}"></i><i style="background:${c.down}"></i><i style="background:${c.accent}"></i>
      </span>${esc(p.name)}</button>`;
  }).join('');
  const custom = isCustomized(mode);
  const editing = { mode: mode === 'dark' ? t('theme.mode.dark') : t('theme.mode.light'), preset: PRESETS[presetId()].name };
  $('#appear-mode-label').textContent = custom ? t('theme.editingCustom', editing) : t('theme.editing', editing);
  $('#appear-reset').hidden = !custom;
  const p = palette(mode);
  let group = '';
  $('#appear-fields').innerHTML = FIELDS.map((f) => {
    const head = f.group !== group ? `<div class="appear-group">${esc((group = f.group))}</div>` : '';
    return `${head}<label class="appear-field"><input type="color" data-key="${f.key}" value="${p[f.key]}"><span>${esc(f.label)}</span>
      <code>${p[f.key]}</code></label>`;
  }).join('');
}
setAppearanceEl?.addEventListener('click', (e) => {
  const themeBtn = e.target.closest('[data-theme-pick]');
  if (themeBtn) {
    applyTheme(themeBtn.dataset.themePick);
    return;
  }
  const styleBtn = e.target.closest('[data-ui-style-pick]');
  if (styleBtn) {
    setUiStyle(styleBtn.dataset.uiStylePick);
    if (styleBtn.dataset.uiStylePick === 'classic') setWorkspaceView('chart');
    renderAppearance();
    queueMicrotask(() => { fitHeader(); window.dispatchEvent(new Event('resize')); });
    return;
  }
  const preset = e.target.closest('[data-preset]');
  if (preset) { setPreset(preset.dataset.preset); renderAppearance(); }
});
$('#appear-fields')?.addEventListener('input', (e) => {
  const key = e.target.dataset?.key;
  if (!key) return;
  setColor(key, e.target.value, { live: true }); // charts follow a moment after the picker stops moving
  e.target.parentElement.querySelector('code').textContent = e.target.value.toUpperCase();
});
$('#appear-fields')?.addEventListener('change', () => renderAppearance());
$('#appear-reset')?.addEventListener('click', () => { resetColors(); renderAppearance(); });
applyAppearance();

// Layout picker
const layoutMenu = $('#layout-menu');
function renderLayoutMenu() {
  const sync = ws.sync || DEFAULT_SYNC;
  const linked = sync.symbol || sync.interval || sync.indicators;
  $('#layout-btn').innerHTML = `${layoutIcon(ws.layout)}<span>${esc(t('app.hdr.layout'))}</span>${linked ? `<i class="sync-dot" title="${esc(t('app.layout.synced'))}"></i>` : ''}`;
  $('#layout-btn').title = linked ? t('app.hdr.layoutTipSynced') : t('app.hdr.layoutTip');
  const check = (kind, label, hint) => `<label class="menu-check" title="${esc(hint)}">
      <input type="checkbox" data-sync="${kind}"${sync[kind] ? ' checked' : ''}><span>${esc(label)}</span></label>`;
  // One row per chart count, a button for each shape.
  const counts = [...new Set(LAYOUTS.map((l) => l.n))];
  layoutMenu.innerHTML = `<div class="menu-title">${esc(t('app.charts'))}</div>`
    + counts.map((n) => `<div class="layout-row"><span class="layout-n">${n}</span>${LAYOUTS.filter((l) => l.n === n).map((l) => `
      <button class="layout-pick${l.id === ws.layout ? ' on' : ''}" data-layout="${l.id}" title="${esc(l.title)}" aria-label="${esc(l.title)}">${layoutIcon(l.id)}</button>`).join('')}
    </div>`).join('')
    + `<div class="menu-sep"></div><div class="menu-title">${esc(t('app.layout.sync'))}</div>
    ${check('symbol', t('common.symbol'), t('app.layout.syncSymbolTip'))}
    ${check('interval', t('app.hdr.timeframe'), t('app.layout.syncIntervalTip'))}
    ${check('crosshair', t('app.layout.crosshair'), t('app.layout.syncCrosshairTip'))}
      ${check('indicators', t('app.hdr.ind'), 'Sync all indicators and settings across charts')}`
    + (POPOUT ? '' : `<div class="menu-sep"></div><div class="menu-title">${esc(t('tpl.layouts'))}</div>
    <div class="tpl-box">${savedListHtml({
      items: templates.list('layout').map((e) => ({ id: e.id, name: e.name, note: layoutOf(e.data.layout).title })),
      placeholder: t('tpl.layoutName'),
      empty: t('tpl.layoutsEmpty'),
    })}</div>`);
}

// --- Saved layouts (#43): the whole chart area under a name ------------------------------
/** Replaces every chart with the saved ones: grid, symbols, timeframes, indicators, sync and pane sizes. */
function loadSavedLayout(entry) {
  const d = entry.data;
  const layout = layoutOf(d.layout);
  const charts = (Array.isArray(d.charts) ? d.charts : []).slice(0, 8)
    .filter((s) => s && typeof s === 'object').map((s) => cloneChartState(normalizeChartState(s)));
  if (!charts.length) return;
  if (multiReplay?.isActive) multiReplay.stop(false);
  setMaximized(null);
  for (const v of views.splice(0)) v.destroy();
  activeView = null;
  crosshairOwner = null;
  ws.charts = charts;
  ws.active = Math.max(0, Math.min(Number.isInteger(d.active) ? d.active : 0, layout.n - 1));
  ws.sync = { ...DEFAULT_SYNC, ...(d.sync && typeof d.sync === 'object' ? d.sync : {}) };
  if (d.sizes && typeof d.sizes === 'object') { savedSizes[layout.id] = d.sizes; store.set('layoutSizes', savedSizes); }
  applyLayout(layout.id);
  toast(t('tpl.layoutLoaded', { name: entry.name }));
}

bindSavedList(layoutMenu, {
  onApply: (id) => {
    const e = templates.get('layout', id);
    layoutMenu.hidden = true;
    if (e) loadSavedLayout(e);
  },
  onDelete: async (id) => {
    const e = templates.get('layout', id);
    if (e && await askConfirm(t('tpl.confirmDelete', { name: e.name }))) { templates.remove('layout', id); renderLayoutMenu(); }
  },
  onSave: async (name) => {
    const old = templates.find('layout', name);
    if (old && !await askConfirm(t('tpl.confirmReplace', { name: old.name }), { ok: t('tpl.replace'), danger: false })) return;
    const snap = layoutSnapshot({ ...ws, charts: views.map((v) => v.state) }, sizesEntry(layoutOf(ws.layout), paneSizes));
    const saved = templates.save('layout', name, snap);
    renderLayoutMenu();
    if (saved) toast(t('tpl.layoutSaved', { name: saved.name }));
  },
});

function openMenu(menu, anchor, { above = false, side = false } = {}) {
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  if (side) {
    menu.style.left = `${r.right + 4}px`;
    menu.style.top = `${Math.min(r.top, window.innerHeight - menu.offsetHeight - 8)}px`;
  } else {
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = above ? `${r.top - menu.offsetHeight - 4}px` : `${r.bottom + 4}px`;
  }
}

$('#layout-btn').addEventListener('click', () => {
  if (!layoutMenu.hidden) { layoutMenu.hidden = true; return; }
  const b = $('#layout-btn');
  openMenu(layoutMenu, b.classList.contains('ovf') ? moreBtn : b); // picked from the "⋯" menu
});
layoutMenu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-layout]');
  if (!b) return;
  layoutMenu.hidden = true;
  applyLayout(b.dataset.layout);
});
layoutMenu.addEventListener('change', (e) => {
  const kind = e.target.dataset?.sync;
  if (kind) setSync(kind, e.target.checked);
});

document.addEventListener('mousedown', (e) => {
  for (const [menu, owner] of [[layoutMenu, '#layout-btn'], [toolsMenu, '#tools-btn'], [toolMenu, '[data-more]'], [moreMenu, '#more-btn'], [gotoPop, '#goto-btn']]) {
    if (!menu.hidden && !menu.contains(e.target) && !e.target.closest(owner)) {
      menu.hidden = true;
      if (menu === toolsMenu && toolsBtn) toolsBtn.setAttribute('aria-expanded', 'false');
    }
  }
});

if (toolsBtn && toolsMenu) {
  const toolItems = [...toolsMenu.querySelectorAll('button.more-item')];
  for (const b of toolItems) {
    const row = document.createElement('div');
    row.className = `more-row${b.classList.contains('hide-popout') ? ' hide-popout' : ''}`;
    b.replaceWith(row);
    row.append(b, makeActionStar(b.id, moreLabel(b)));
  }
  const syncToolsActive = () => {
    toolsBtn.classList.toggle('on', toolItems.some((b) => b.classList.contains('on')));
    syncFavActionsActive();
  };
  const toolsObs = new MutationObserver(syncToolsActive);
  for (const b of toolItems) toolsObs.observe(b, { attributes: true, attributeFilter: ['class'] });
  toolsBtn.addEventListener('click', () => {
    const open = toolsMenu.hidden;
    if (!open) { toolsMenu.hidden = true; toolsBtn.setAttribute('aria-expanded', 'false'); return; }
    syncActionFavoriteStars();
    openMenu(toolsMenu, toolsBtn.classList.contains('ovf') ? moreBtn : toolsBtn);
    toolsBtn.setAttribute('aria-expanded', 'true');
  });
  toolsMenu.addEventListener('click', (e) => {
    const star = e.target.closest('[data-fav-action]');
    if (star) { e.stopPropagation(); favoriteActions.toggle(star.dataset.favAction); return; }
    if (!e.target.closest('button.more-item')) return;
    toolsMenu.hidden = true;
    toolsBtn.setAttribute('aria-expanded', 'false');
  });
}

// ---------------------------------------------------------------------------
// Drawing toolbar (grouped, with flyouts)
// ---------------------------------------------------------------------------

const toolMenu = $('#tool-menu');
const groupTool = store.get('toolGroups', {});
const currentOf = (g) => (g.tools.includes(groupTool[g.id]) ? groupTool[g.id] : g.tools[0]);
const toolTitle = (id) => `${TOOLS[id].label}${TOOL_KEYS[id] ? ` (${TOOL_KEYS[id]})` : ''}`;
const favoriteTools = new FavoriteToolsState();
const favoriteBar = new FavoriteToolsBar(chartsEl, { state: favoriteTools, icons: TOOL_ICONS, titleOf: toolTitle, onSelect: selectTool });
favoriteTools.onChange((kind) => { if (kind === 'tools') syncFavoriteButtons(); });

function syncFavoriteButtons() {
  for (const button of toolMenu.querySelectorAll('[data-favorite]')) {
    const id = button.dataset.favorite;
    const on = favoriteTools.has(id);
    const title = t(on ? 'draw.favorites.remove' : 'draw.favorites.add', { tool: TOOLS[id].label });
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    button.setAttribute('aria-label', title);
    button.title = title;
  }
}

function renderToolbar() {
  $('#toolbar').innerHTML = TOOL_GROUPS.map((g) => {
    const tool = currentOf(g);
    return `<div class="tool-group" data-group="${g.id}">
      <button data-tool="${tool}" title="${toolTitle(tool)}" aria-label="${TOOLS[tool].label}">${TOOL_ICONS[tool]}</button>
      ${g.tools.length > 1 ? `<button class="tool-more" data-more="${g.id}" title="${esc(t('app.tool.more'))}" aria-label="${esc(t(`app.tool.moreGroup.${g.id}`))}"></button>` : ''}
    </div>`;
  }).join('') + `<div class="tool-sep"></div>
    <button id="magnet-btn" class="${magnetMode === 'off' ? '' : 'on'}" title="${esc(MAGNET_LABEL[magnetMode])}" aria-label="${esc(MAGNET_LABEL[magnetMode])}">${magnetIcon(magnetMode)}</button>
    <button id="clear-drawings" title="${esc(t('app.tool.clearAll'))}" aria-label="${esc(t('app.tool.clearAll'))}">${svg(`<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" ${S}/>`)}</button>`;
  setToolUI(activeView?.drawings.tool || 'cursor');
}

function setToolUI(tool) {
  document.querySelectorAll('#toolbar [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  favoriteBar.setActive(tool);
  for (const v of views) v.chartEl.classList.toggle('drawing', v === activeView && tool !== 'cursor');
  window.dispatchEvent(new CustomEvent('wickline:tool', {
    detail: {
      tool,
      label: TOOLS[tool]?.label || '',
      points: TOOLS[tool]?.points || 0,
      pending: !!activeView?.drawings?.pending,
      step: activeView?.drawings?.pending?.step || 0,
    },
  }));
}

function selectTool(tool) {
  const g = TOOL_GROUPS.find((x) => x.tools.includes(tool));
  if (g && currentOf(g) !== tool) {
    groupTool[g.id] = tool;
    store.set('toolGroups', groupTool);
    renderToolbar();
  }
  activeView?.setTool(tool);
  setToolUI(tool);
}

window.__wicklineDrawApi = {
  groups: () => TOOL_GROUPS.map((g) => ({
    id: g.id,
    tools: g.tools.map((id) => ({ id, label: TOOLS[id].label, points: TOOLS[id].points, icon: TOOL_ICONS[id] })),
  })),
  toolMeta: (id) => (TOOLS[id] ? { id, label: TOOLS[id].label, points: TOOLS[id].points, icon: TOOL_ICONS[id] } : null),
  current: () => ({
    tool: activeView?.drawings?.tool || 'cursor',
    label: TOOLS[activeView?.drawings?.tool || 'cursor']?.label || '',
    points: TOOLS[activeView?.drawings?.tool || 'cursor']?.points || 0,
    pending: !!activeView?.drawings?.pending,
    step: activeView?.drawings?.pending?.step || 0,
    magnet: magnetMode,
  }),
  select: (tool) => selectTool(tool),
  cancel: () => {
    if (activeView?.drawings?.pending) activeView.drawings.cancel();
    selectTool('cursor');
  },
  favorites: () => [...favoriteTools.tools],
  hasFavorite: (id) => favoriteTools.has(id),
  toggleFavorite: (id) => favoriteTools.toggle(id),
  onFavoritesChange: (fn) => favoriteTools.onChange((kind) => { if (kind === 'tools') fn([...favoriteTools.tools]); }),
};

/** Magnet button: off → weak → strong → off, for every chart (new charts read the saved mode). */
function cycleMagnet() {
  magnetMode = MAGNET_MODES[(MAGNET_MODES.indexOf(magnetMode) + 1) % MAGNET_MODES.length];
  store.set('magnet', magnetMode);
  for (const v of views) v.drawings.setMagnet(magnetMode);
  renderToolbar();
  toast(MAGNET_LABEL[magnetMode]);
}

$('#toolbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !activeView) return;
  if (b.dataset.more) {
    const g = TOOL_GROUPS.find((x) => x.id === b.dataset.more);
    toolMenu.innerHTML = g.tools.map((id) => `<div class="tool-menu-row">
      <button class="layout-opt" data-pick="${id}">${TOOL_ICONS[id]}<span>${TOOLS[id].label}</span><kbd>${TOOL_KEYS[id] || ''}</kbd></button>
      <button type="button" class="tool-favorite" data-favorite="${id}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg></button>
    </div>`).join('');
    syncFavoriteButtons();
    openMenu(toolMenu, b.closest('.tool-group'), { side: true });
    return;
  }
  if (b.dataset.tool) selectTool(b.dataset.tool);
  if (b.id === 'magnet-btn') cycleMagnet();
  if (b.id === 'clear-drawings') {
    if (!activeView.drawings.items.length) { toast(t('app.tool.none')); return; }
    const view = activeView;
    askConfirm(t('app.tool.confirmClear', { ticker: view.ticker }), { ok: t('common.remove') })
      .then((yes) => { if (yes && !view.destroyed) view.clearDrawings(); });
  }
});
toolMenu.addEventListener('click', (e) => {
  const star = e.target.closest('[data-favorite]');
  if (star) { e.stopPropagation(); favoriteTools.toggle(star.dataset.favorite); return; }
  const b = e.target.closest('[data-pick]');
  if (!b) return;
  toolMenu.hidden = true;
  selectTool(b.dataset.pick);
});

// ---------------------------------------------------------------------------
// Indicators dialog (built-ins by category + your scripts)
// ---------------------------------------------------------------------------

const indModal = $('#ind-modal');
let indCat = 'All'; // a category id (English), also 'All', 'My scripts' and 'Community'
const catLabel = (c) => (c === 'All' ? t('common.all') : c === 'My scripts' ? t('app.ind.mine')
  : c === 'Community' ? t('app.ind.community') : c === 'Templates' ? t('tpl.indicators') : categoryLabel(c));

function renderIndicatorList() {
  const f = $('#ind-search').value.trim().toLowerCase();
  const cats = ['All', ...CATEGORIES, 'My scripts', 'Community', 'Templates'];
  $('#ind-cats').innerHTML = cats.map((c) => {
    const count = c === 'All' ? Object.keys(INDICATORS).length : c === 'My scripts' ? scriptStore.list().length
      : c === 'Community' ? (communityCount() ?? '') : c === 'Templates' ? templates.list('indicators').length
        : Object.values(INDICATORS).filter((d) => d.category === c).length;
    return `<button data-cat="${esc(c)}" class="${c === indCat ? 'on' : ''}">${esc(catLabel(c))}<small>${count}</small></button>`;
  }).join('');

  if (indCat === 'Community') {
    $('#ind-list').innerHTML = communityHtml(f);
    return;
  }
  if (indCat === 'Templates') {
    $('#ind-list').innerHTML = indicatorTemplatesHtml(f);
    return;
  }
  const match = (name, extra = '') => !f || name.toLowerCase().includes(f) || extra.toLowerCase().includes(f);
  let html = '';
  if (indCat === 'My scripts' || (indCat === 'All' && f)) {
    const scripts = scriptStore.list().filter((s) => match(s.name)).sort((a, b) => a.name.localeCompare(b.name));
    if (indCat === 'My scripts') {
      html += `<button class="ind-item ind-new" data-new="1"><span class="ind-name">${esc(t('app.ind.newScript'))}</span>
        <span class="ind-desc">${esc(t('app.ind.newScriptDesc'))}</span></button>`;
    }
    html += scripts.map((s) => `<div class="ind-item ind-script" data-script="${esc(s.id)}" role="button" tabindex="0">
        <span class="ind-name">${esc(s.name)}</span><span class="ind-desc">${esc(!s.community ? t('app.ind.yourScript') : isOfficial(s.community) ? t('app.ind.official')
          : t('app.ind.fromCommunity', { author: authorLabel(s.community) }))}</span>
        <button class="ind-edit" data-edit="${esc(s.id)}">${esc(t('common.edit'))}</button></div>`).join('');
    if (indCat === 'My scripts' && !scripts.length) html += `<div class="sr-empty">${esc(t('app.ind.noScripts'))}</div>`;
  }
  if (indCat !== 'My scripts') {
    html += Object.entries(INDICATORS)
      .filter(([, d]) => (indCat === 'All' || d.category === indCat) && match(d.name, `${d.short} ${d.description}`))
      .map(([key, d]) => `<button class="ind-item" data-type="${key}">
          <span class="ind-name">${esc(d.name)}</span>
          <span class="ind-desc">${esc(d.description)}${d.overlay ? '' : esc(t('app.ind.separatePane'))}</span>
        </button>`).join('');
  }
  $('#ind-list').innerHTML = html || `<div class="sr-empty">${esc(t('app.ind.noMatches'))}</div>`;
}

const rerenderIndicators = () => { if (!indModal.hidden) renderIndicatorList(); };

// --- Indicator templates (#43): a chart's indicators and strategies under a name -----------
/** Short names of a template's indicators, e.g. "Vol, EMA, RSI". */
function templateIndicatorNames(data) {
  const names = (Array.isArray(data?.indicators) ? data.indicators : []).map((i) => (i?.type === 'script'
    ? scriptStore.get(i.scriptId)?.name || t('app.ind.script')
    : INDICATORS[i?.type]?.short || INDICATORS[i?.type]?.name || '')).filter(Boolean);
  const text = names.join(', ');
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

function indicatorTemplatesHtml(filter) {
  const items = templates.list('indicators').filter((e) => !filter || e.name.toLowerCase().includes(filter))
    .map((e) => ({ id: e.id, name: e.name, note: templateIndicatorNames(e.data) }));
  return `<div class="tpl-box tpl-ind"><p class="pop-note">${esc(t('tpl.indHint'))}</p>${savedListHtml({
    items, placeholder: t('tpl.indName'), empty: t(filter ? 'app.ind.noMatches' : 'tpl.indEmpty'),
  })}</div>`;
}

bindSavedList($('#ind-list'), {
  onApply: (id) => {
    const e = templates.get('indicators', id);
    if (!e || !activeView) return;
    const { indicators, activeStrategy } = indicatorsFromTemplate(e.data);
    activeView.setIndicators(indicators, activeStrategy);
    indModal.hidden = true;
    toast(t('tpl.indApplied', { name: e.name }));
  },
  onDelete: async (id) => {
    const e = templates.get('indicators', id);
    if (e && await askConfirm(t('tpl.confirmDelete', { name: e.name }))) { templates.remove('indicators', id); renderIndicatorList(); }
  },
  onSave: async (name) => {
    if (!activeView) return;
    if (!activeView.state.indicators.length) { toast(t('tpl.indNone')); return; }
    const old = templates.find('indicators', name);
    if (old && !await askConfirm(t('tpl.confirmReplace', { name: old.name }), { ok: t('tpl.replace'), danger: false })) return;
    const saved = templates.save('indicators', name, indicatorTemplateOf(activeView.state));
    renderIndicatorList();
    if (saved) toast(t('tpl.indSaved', { name: saved.name }));
  },
});

function openIndicators() {
  indModal.hidden = false;
  $('#ind-search').value = '';
  renderIndicatorList();
  $('#ind-search').focus();
  loadCommunity({ onDone: rerenderIndicators }); // for the Community count
}

$('#ind-btn').addEventListener('click', openIndicators);
let indSearchTimer = 0; // re-render once typing pauses, not on every key
$('#ind-search').addEventListener('input', () => { clearTimeout(indSearchTimer); indSearchTimer = setTimeout(renderIndicatorList, 100); });
$('#ind-cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  indCat = b.dataset.cat;
  renderIndicatorList();
  if (indCat === 'Community') loadCommunity({ onDone: rerenderIndicators });
});
indModal.addEventListener('mousedown', (e) => { if (e.target === indModal) indModal.hidden = true; });
indModal.querySelector('.close').addEventListener('click', () => { indModal.hidden = true; });

/** Community list clicks: sort/filter, publish, retry, code, like, update, or add to the chart. */
async function onCommunityClick(e) {
  const target = e.target;
  const sort = target.closest('[data-cm-sort]'), kind = target.closest('[data-cm-kind]');
  if (sort || kind) { setCommunityView({ sort: sort?.dataset.cmSort, kind: kind?.dataset.cmKind }); renderIndicatorList(); return true; }
  if (target.closest('[data-cm-retry]')) { loadCommunity({ refresh: true, onDone: rerenderIndicators }); renderIndicatorList(); return true; }
  if (target.closest('[data-cm-publish]')) {
    indModal.hidden = true;
    editor.open();
    editor.print('info', t('app.ind.publishHint'));
    return true;
  }
  const like = target.closest('[data-cm-like]');
  if (like) { const s = communityEntry(like.dataset.cmLike); if (s) window.open(likeUrl(s), '_blank', 'noopener'); return true; }
  const code = target.closest('[data-cm-code]');
  if (code) {
    const s = communityEntry(code.dataset.cmCode);
    if (!s) return true;
    try {
      const copy = installedCopy(s);
      if (copy) { indModal.hidden = true; editor.edit(copy.id); return true; }
      const text = await fetchCommunityCode(s);
      indModal.hidden = true;
      if (await editor.confirmDiscard()) editor.loadTemplate({ name: t('app.ind.nameBy', { name: s.name, author: authorLabel(s) }), code: text });
      editor.open();
    } catch (err) { toast(err.message); }
    return true;
  }
  const upd = target.closest('[data-cm-update]');
  const row = target.closest('[data-comm]');
  if (!upd && !row) return false;
  const s = communityEntry(upd ? upd.dataset.cmUpdate : row.dataset.comm);
  if (!s) return true;
  if (upd && !await askConfirm(t('app.ind.confirmUpdate', { name: s.name }), { ok: t('comm.update') })) return true;
  try {
    const id = await installCommunity(s, { update: !!upd });
    if (upd) { toast(t('app.ind.updated', { name: s.name })); renderIndicatorList(); return true; }
    if (!activeView) return true;
    if (!activeView.hasScript(id)) activeView.addScript(id);
    indModal.hidden = true;
    toast(t('app.ind.addedBy', { name: s.name, author: authorLabel(s) }));
  } catch (err) { toast(err.message); }
  return true;
}

$('#ind-list').addEventListener('click', async (e) => {
  if (indCat === 'Community' && await onCommunityClick(e)) return;
  if (!activeView) return;
  const edit = e.target.closest('[data-edit]');
  if (edit) { indModal.hidden = true; editor.edit(edit.dataset.edit); return; }
  if (e.target.closest('[data-new]')) {
    indModal.hidden = true;
    if (await editor.confirmDiscard()) editor.loadTemplate(TEMPLATES[0]);
    editor.open();
    return;
  }
  const script = e.target.closest('[data-script]');
  if (script) {
    activeView.addScript(script.dataset.script);
    indModal.hidden = true;
    toast(t('app.ind.added', { name: scriptStore.get(script.dataset.script)?.name || t('app.ind.script') }));
    return;
  }
  const item = e.target.closest('[data-type]');
  if (!item) return;
  const added = activeView.addIndicator(item.dataset.type);
  indModal.hidden = true;
  toast(added ? t('app.ind.added', { name: INDICATORS[item.dataset.type].name }) : t('app.ind.volumeOn'));
});

// ---------------------------------------------------------------------------
// Script editor
// ---------------------------------------------------------------------------

const workspaceDock = new WorkspaceDock();

const editor = new ScriptEditor({ getView: () => activeView, toast });
$('#ed-btn').addEventListener('click', () => workspaceDock.togglePanel('editor', editor));

const tester = new StrategyTester({
  getView: () => activeView, toast, alpacaKey: () => openAlpacaKey(),
  browseStrategies: () => { indCat = 'Community'; setCommunityView({ kind: 'strategy' }); openIndicators(); },
  openYamlEditor: () => { editor.openYamlStrategy(); workspaceDock.focus('editor'); },
  getWatchlist: () => symbolsOf(watchSymbols),
  onPickSymbol: (sym) => activeView?.setSymbol(sym),
});
onAppearanceChange(() => tester.applyTheme());
$('#st-btn').addEventListener('click', () => { tester.setView(activeView); workspaceDock.togglePanel('tester', tester); });

// Paper trading and bar replay.
let journal = null;
const trading = new TradingPanel({
  getView: () => activeView,
  getViews: () => views,
  toast,
  onPick: (full) => activeView?.setSymbol(full),
  onClosedTrade: (tr) => {
    const snap = activeView && activeView.state.symbol === tr.symbol ? journal?.captureActiveChartSnapshot() : '';
    journal?.logPaperTrade(tr, { source: 'paper', screenshot: snap || '' });
  },
  evaluate: !POPOUT,
});
journal = new TradeJournal({
  getView: () => activeView,
  getPaperTrades: () => trading.live.trades,
  toast,
  onPickSymbol: (sym) => activeView?.setSymbol(sym),
});
$('#journal-btn')?.addEventListener('click', () => journal.open());
$('#tr-journal-btn')?.addEventListener('click', () => journal.open());
$('#tr-btn').addEventListener('click', () => workspaceDock.togglePanel('trading', trading));
const fearGreed = new FearGreedIndicator({
  hostBtn: $('#fg-btn'),
  popover: $('#fg-pop'),
  toast,
});

const multiReplay = new MultiReplayController({
  host: chartsEl,
  getViews: () => views,
  getActiveView: () => activeView,
  getSyncSettings: syncSettings,
  trading,
  toast,
  onStateChange: () => { syncHeader(); syncStatus(); syncTitle(); },
});

$('#rp-btn').addEventListener('click', () => {
  if (!activeView) return;
  if (multiReplay.isActive) multiReplay.stop();
  else if (!multiReplay.startPick()) toast(t('app.rp.wait'));
  syncHeader();
});

// Screener: rows open on the active chart.
const screener = new Screener({
  onPick: (full) => activeView?.setSymbol(full),
  getActiveSymbol: () => activeView?.state.symbol.replace(/^(YAHOO|MOOMOO):(?:US\.)?/i, ''),
});
$('#sc-btn').addEventListener('click', () => workspaceDock.togglePanel('screener', screener));

// Smart Money: read-only StratLab panels; clicking a signal targets its instrumentId on the chart.
const normSmartMoneyAsset = (sym) => String(sym || '')
  .toUpperCase()
  .replace(/^[A-Z0-9._-]+:/, '')
  .replace(/^US\./, '')
  .replace(/[-/]?(USDT|USD|USDC|PERP)$/, '');

const smartMoney = new SmartMoneyPanel({
  onPick: (symbol) => activeView?.setSymbol(symbol),
  getActiveSymbol: () => activeView?.state.symbol,
  baseUrl: () => stratLabBaseUrl,
  onSignal: (marker) => {
    if (!activeView) return;
    activeView.setExternalMarkers('smart-money', [marker]);
    if (Number.isFinite(marker.time)) activeView.setReplayTimestamp(marker.time);
    activeSignalMarker = marker;
    renderResearchContextBar();
  },
  onReplaySync: (markers) => {
    if (!activeView?.replay) return;
    const activeSym = String(activeView.state?.symbol || '').toUpperCase();
    const activeBase = normSmartMoneyAsset(activeSym);
    const matching = markers.filter((m) => {
      const sym = resolveCanonicalInstrumentId(m.instrumentId);
      if (!sym) return false;
      if (sym.toUpperCase() === activeSym) return true;
      return Boolean(activeBase) && normSmartMoneyAsset(sym) === activeBase;
    });
    activeView.setExternalMarkers('smart-money', matching);
  },
});
$('#sm-btn').addEventListener('click', () => workspaceDock.togglePanel('smart-money', smartMoney));

// Stock heatmap: tiles open on the active chart.
const heatmap = new HeatmapPanel({ onPick: (full) => activeView?.setSymbol(full) });
$('#hm-btn').addEventListener('click', () => workspaceDock.togglePanel('heatmap', heatmap));

// News: tickers open on the active chart; the symbol tab follows the active chart.
const newsPanel = new NewsPanel({
  onPick: (full) => activeView?.setSymbol(full),
  getActiveSymbol: () => activeView?.state.symbol,
});
$('#nw-btn').addEventListener('click', () => workspaceDock.togglePanel('news', newsPanel));

// Options: the option chain of the active chart's symbol; a contract opens its own chart there.
const optionsPanel = new OptionsPanel({
  onPick: (full) => activeView?.setSymbol(full),
  getActiveSymbol: () => activeView?.state.symbol,
});
$('#op-btn').addEventListener('click', () => workspaceDock.togglePanel('options', optionsPanel));
scriptStore.onChange(() => { if (!indModal.hidden) renderIndicatorList(); });

// ---------------------------------------------------------------------------
// Side panel: watchlist, markets, alerts
// ---------------------------------------------------------------------------

// Symbols and section headings in order (public/js/watchlist.js); collapsed sections by name.
let watchSymbols = cleanList(store.get('watchlist', DEFAULT_WATCHLIST)) || [...DEFAULT_WATCHLIST];
const collapsedSections = new Set(store.get('watchlistCollapsed', []));
const saveCollapsed = () => store.set('watchlistCollapsed', [...collapsedSections]);
window.__wicklineWatchlist = () => watchSymbols;
window.__wicklineAddWatchlist = (sym) => { if (sym && !watchSymbols.includes(sym)) setWatchlist([...watchSymbols, sym]); };
window.__wicklineToggleWatchlist = (sym) => { if (!sym) return false; if (watchSymbols.includes(sym)) { setWatchlist(watchSymbols.filter((s) => s !== sym)); return false; } setWatchlist([...watchSymbols, sym]); return true; };
let pendingAddSection = null;
const watchlistList = new QuoteList($('#wl-rows'), {
  onSelect: (full) => activeView?.setSymbol(full),
  onRemove: (full) => setWatchlist(watchSymbols.filter((s) => s !== full)),
  onAlert: (full) => openAlertDialog(full),
  onCopy: (full) => {
    const ticker = displayTicker(full);
    navigator.clipboard?.writeText(ticker).catch(() => {});
    toast(`Copied ${ticker}`);
  },
  onMove: (from, to) => setWatchlist(moveEntry(watchSymbols, from, to)),
  sections: {
    onToggle: (name) => {
      if (collapsedSections.has(name)) collapsedSections.delete(name); else collapsedSections.add(name);
      saveCollapsed();
      setWatchlist(watchSymbols);
    },
    onRename: (name, to) => {
      const next = renameSection(watchSymbols, name, to);
      if (collapsedSections.delete(name)) { collapsedSections.add(next.name); saveCollapsed(); }
      setWatchlist(next.list);
    },
    onRemove: (name) => {
      if (collapsedSections.delete(name)) saveCollapsed();
      setWatchlist(removeSection(watchSymbols, name));
    },
    onAdd: (name) => {
      pendingAddSection = name;
      search.open('add');
    },
  },
  empty: t('app.wl.empty'),
  useCredits: true,
});

function setWatchlist(list) {
  watchSymbols = cleanList(list) || [];
  store.set('watchlist', watchSymbols);
  watchlistList.setItems(watchSymbols.map((e) => (isSection(e)
    ? { section: sectionName(e), collapsed: collapsedSections.has(sectionName(e)) }
    : { full: e })));
  watchlistList.setActive(activeView?.state.symbol);
  marketsList.refreshStars();
}

// Markets: complete markets (every US stock and ETF, every crypto pair), curated lists, screeners.
const marketsList = new MarketBrowser($('#mk-rows'), $('#mk-count'), {
  onSelect: (full) => activeView?.setSymbol(full),
  onStar: (full) => {
    const on = watchSymbols.includes(full);
    setWatchlist(on ? watchSymbols.filter((s) => s !== full) : [...watchSymbols, full]);
    toast(on ? t('app.wl.removed', { ticker: displayTicker(full) }) : t('app.wl.added', { ticker: displayTicker(full) }));
  },
  isStarred: (full) => watchSymbols.includes(full),
});

const mkSelect = $('#mk-group');
const mkSector = $('#mk-sector');
const option = (g) => `<option value="${g.id}">${esc(g.title)}${g.items ? ` (${g.items.length})` : ''}</option>`;
function buildMarketSelect(server) {
  // Yahoo screeners need the server; on a static site the US lists are names only and
  // prices fill in from the live stream.
  const usLabel = server ? t('app.mk.complete') : t('app.mk.completeStatic');
  mkSelect.innerHTML = `
    <optgroup label="${esc(usLabel)}">${MARKET_GROUPS.filter((g) => g.universe).map(option).join('')}</optgroup>
    <optgroup label="${esc(t('app.mk.popular'))}">${MARKET_GROUPS.filter((g) => g.items).map(option).join('')}</optgroup>
    ${server ? `<optgroup label="${esc(t('app.mk.screeners'))}">${MARKET_GROUPS.filter((g) => g.screener).map(option).join('')}</optgroup>` : ''}`;
  mkSelect.value = store.get('marketGroup', 'all:us-stocks');
  if (!mkSelect.value) mkSelect.value = 'all:us-stocks';
}
buildMarketSelect(false);

// Popular ETFs first in the full ETF list (the source has no size or volume data).
const ETF_POPULAR = new Map((MARKET_GROUPS.find((g) => g.id === 'etfs')?.items || [])
  .map((it, i, a) => [it.full, a.length - i + 1e6]));
const universeCache = new Map(); // id -> { t, rows }

async function universeRows(id) {
  const hit = universeCache.get(id);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.rows;
  let rows = await loadUniverse(id);
  if (id === 'us-etfs') rows = rows.map((r) => ({ ...r, rank: ETF_POPULAR.get(r.full) || 0 }));
  universeCache.set(id, { t: Date.now(), rows });
  return rows;
}

let marketsSeq = 0;
let marketsLoaded = null;
async function loadMarketGroup() {
  const g = MARKET_GROUPS.find((x) => x.id === mkSelect.value) || MARKET_GROUPS[0];
  store.set('marketGroup', g.id);
  marketsLoaded = g.id;
  const seq = ++marketsSeq;
  $('#mk-filter').value = '';
  marketsList.filter = '';
  marketsList.sector = '';
  mkSector.hidden = true;
  const done = (rows) => {
    if (seq !== marketsSeq) return;
    marketsList.setRows(rows);
    const sectors = g.filterLabel ? marketsList.sectors() : [];
    mkSector.hidden = sectors.length < 2;
    mkSector.innerHTML = `<option value="">${esc(g.filterLabel || t('common.all'))}</option>`
      + sectors.map(([s, n]) => `<option value="${esc(s)}">${esc(sectorName(s))} (${n.toLocaleString(locale)})</option>`).join('');
    marketsList.setActive(activeView?.state.symbol);
  };
  if (g.items) {
    done(g.items.map((it, i, a) => ({ ...it, ticker: displayTicker(it.full), rank: a.length - i })));
    return;
  }
  marketsList.setMessage(g.universe ? t('app.mk.loading', { list: lang === 'en' ? g.title.toLowerCase() : g.title }) : t('common.loading'));
  try {
    if (g.universe) {
      done(await universeRows(g.universe));
    } else {
      const r = await fetch(apiUrl(`api/yahoo/screener?id=${encodeURIComponent(g.screener)}`));
      const rows = await r.json();
      if (!r.ok) throw new Error(rows?.error || t('common.error'));
      done(rows.map((q, i, a) => ({
        full: `YAHOO:${q.symbol}`, ticker: q.symbol, name: q.name, price: q.price, change: q.change, precision: q.precision, rank: a.length - i,
      })));
    }
  } catch (e) {
    if (seq === marketsSeq) marketsList.setMessage(t('app.mk.failed', { error: e.message }));
  }
}
mkSelect.addEventListener('change', loadMarketGroup);
mkSector.addEventListener('change', () => marketsList.setSector(mkSector.value));
$('#mk-sort').addEventListener('change', (e) => marketsList.setSort(e.target.value));
let filterTimer;
$('#mk-filter').addEventListener('input', (e) => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => marketsList.setFilter(e.target.value), 120);
});
$('#mk-filter').addEventListener('keydown', (e) => e.stopPropagation());

aiChat = createAiChat({
  getChartContext: () => {
    const v = activeView;
    if (!v) return null;
    const { source } = parseSymbol(v.state.symbol);
    return {
      symbol: v.state.symbol,
      ticker: v.ticker || displayTicker(v.state.symbol),
      source: SOURCES[source]?.name || source,
      timeframe: tfById(v.state.tf)?.label || v.state.tf,
      indicators: v.state.indicators || [],
      bars: v.bars || [],
      facts: computeChartFacts(v.bars || []),
      strategy: (() => {
        try {
          const entry = v.live?.get?.(v.state.activeStrategy);
          return entry?.report ? summarizeStrategy(entry.inst?.name || entry.name || entry.inst?.scriptId, entry.report) : null;
        } catch { return null; }
      })(),
      news: (() => {
        try {
          if (!newsPanel.isOpen) return null;
          const data = newsPanel.state.view === 'symbol' ? newsPanel.symbolNews : newsPanel.news;
          const stories = (data?.stories || []).slice(0, 5).map((s) => ({
            title: String(s.title || '').slice(0, 90),
            source: String(s.source || '').slice(0, 24),
            tickers: (s.tickers || []).slice(0, 4).map((x) => String(x?.symbol || x).slice(0, 12)),
          }));
          return stories.length ? stories : null;
        } catch { return null; }
      })(),
      replayClock: Math.floor(window.__wicklineReplayClock || 0) || null,
    };
  },
});

function showTab(tab) {
  store.set('sideTab', tab);
  document.querySelectorAll('.side-tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('.side-panel').forEach((p) => { p.hidden = p.dataset.panel !== tab; });
  const wasAi = document.body.classList.contains('ai-tab-open');
  const isAi = tab === 'ai';
  document.body.classList.toggle('ai-tab-open', isAi);
  $('#ai-btn')?.classList.toggle('on', isAi && !document.body.classList.contains('wl-closed'));
  if (wasAi !== isAi) window.dispatchEvent(new Event('resize'));
  if (tab === 'markets') {
    if (marketsLoaded !== mkSelect.value) loadMarketGroup();
    else marketsList.resume();
  } else {
    marketsList.stop(); // don't stream quotes for a hidden list
  }
  if (isAi) aiChat?.onShow();
}
document.querySelector('.side-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) showTab(b.dataset.tab);
});
$('#wl-add').addEventListener('click', () => { pendingAddSection = null; search.open('add'); });
$('#wl-sec-add').addEventListener('click', () => {
  const { list, name } = addSection(watchSymbols, t('wl.newSection'));
  setWatchlist(list);
  watchlistList.el.scrollTop = watchlistList.el.scrollHeight;
  watchlistList.editSection(name); // type its name right away
});
$('#wl-browse')?.addEventListener('click', () => showTab('markets'));
$('#wl-cfg-btn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  openWlColPicker(e.currentTarget);
});

// Alerts
const alertModal = $('#alert-modal');
const alertLineModal = $('#alert-line-modal');
let alertSymbol = null;
let alertLineId = null;

function syncAlertLineFields(prefix) {
  const visible = $(`#${prefix}visible`).checked;
  $(`#${prefix}color`).disabled = !visible;
  $(`#${prefix}style`).disabled = !visible;
}

function fillAlertLineFields(prefix, value) {
  const line = alertLineStyle(value);
  $(`#${prefix}visible`).checked = line.visible;
  $(`#${prefix}color`).value = line.color;
  $(`#${prefix}style`).value = line.style;
  syncAlertLineFields(prefix);
}

function readAlertLineFields(prefix) {
  return alertLineStyle({ visible: $(`#${prefix}visible`).checked,
    color: $(`#${prefix}color`).value, style: $(`#${prefix}style`).value });
}

for (const prefix of ['al-line-', 'al-edit-line-']) {
  $(`#${prefix}visible`).addEventListener('change', () => syncAlertLineFields(prefix));
}

const alerts = new AlertManager({
  evaluate: !POPOUT,
  onTrigger: (a) => {
    const what = alertText(a.condition, displayTicker(a.symbol), formatNumber(a.price, smartDecimals(a.price)));
    chime();
    const card = document.createElement('div');
    card.className = 'alert-toast';
    card.innerHTML = `<b>🔔 ${esc(what)}</b><span>${esc(t('alert.now', { price: formatNumber(a.triggerPrice, smartDecimals(a.triggerPrice)) }))}${a.message ? ` · ${esc(a.message)}` : ''}</span><button aria-label="${esc(t('alert.dismiss'))}">×</button>`;
    card.querySelector('button').addEventListener('click', () => card.remove());
    card.addEventListener('click', (e) => { if (!e.target.closest('button')) { activeView?.setSymbol(a.symbol); card.remove(); } });
    $('#alert-toasts').prepend(card);
    setTimeout(() => card.remove(), 60000);
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification(`Wickline: ${what}`, { body: a.message || t('alert.notifyBody', { price: a.triggerPrice }), tag: a.id }); } catch { /* ignore */ }
    }
  },
  onChange: (items) => {
    for (const v of views) v.setAlerts(items);
    renderAlerts(items);
  },
});

function renderAlerts(items = alerts.items) {
  const active = items.filter((a) => a.active).length;
  const badge = $('#alert-count');
  badge.hidden = !active;
  badge.textContent = active;
  $('#al-rows').innerHTML = items.map((a) => {
    const isPrice = isPriceCondition(a.condition);
    const hasVal = needsThreshold(a.condition) && Number.isFinite(a.price);
    const valStr = hasVal ? (isPrice ? formatNumber(a.price, smartDecimals(a.price)) : String(a.price)) : '';
    const trigPx = Number.isFinite(a.triggerPrice) ? formatNumber(a.triggerPrice, smartDecimals(a.triggerPrice)) : '—';
    const meta = a.active
      ? `${t('alert.active')}${a.recurring ? ' · recurring' : ''}${a.webhook ? ' · webhook' : ''}`
      : t('alert.triggered', {
        time: new Date(a.triggeredAt).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        price: trigPx,
      });
    return `<div class="al-row${a.active ? '' : ' done'}" data-al-sym="${esc(a.symbol)}">
      <div class="al-main"><b>${esc(displayTicker(a.symbol))}</b> ${esc(CONDITIONS[a.condition] || a.condition)}${valStr ? ` <b>${valStr}</b>` : ''}
        ${a.message ? `<small>${esc(a.message)}</small>` : ''}<small class="${a.active ? 'up' : 'muted'}">${esc(meta)}</small></div>
      <div class="al-actions">
        ${isPrice ? `<button data-al="line" data-id="${esc(a.id)}" title="${esc(t('alert.lineSettings'))}" aria-label="${esc(t('alert.lineSettings'))}">⚙</button>` : ''}
        ${a.active ? '' : `<button data-al="rearm" data-id="${a.id}" title="${esc(t('alert.restart'))}">↻</button>`}
        <button data-al="del" data-id="${a.id}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}">×</button>
      </div></div>`;
  }).join('') || `<div class="wl-empty">${esc(t('alert.empty'))}</div>`;
}

$('#al-rows').addEventListener('click', (e) => {
  const b = e.target.closest('[data-al]');
  if (b) {
    if (b.dataset.al === 'del') alerts.remove(b.dataset.id);
    if (b.dataset.al === 'rearm') alerts.rearm(b.dataset.id);
    if (b.dataset.al === 'line') openAlertLineDialog(b.dataset.id);
    return;
  }
  const row = e.target.closest('[data-al-sym]');
  if (row) activeView?.setSymbol(row.dataset.alSym);
});
$('#al-add').addEventListener('click', () => openAlertDialog());
$('#al-clear').addEventListener('click', () => alerts.clearTriggered());
$('#alert-btn').addEventListener('click', () => openAlertDialog());

function syncAlertConditionFields() {
  const cond = $('#al-cond').value;
  const priceRow = $('#al-price-row');
  const priceInput = $('#al-price');
  const priceLabel = $('#al-price-label');
  const lineFieldset = $('#al-line-fieldset');
  const showVal = needsThreshold(cond);
  const isPrice = isPriceCondition(cond);
  if (priceRow) priceRow.hidden = !showVal;
  if (priceInput) priceInput.required = showVal;
  if (lineFieldset) lineFieldset.hidden = !isPrice;
  if (priceLabel) {
    if (cond === 'rsi_overbought' || cond === 'rsi_oversold') {
      priceLabel.textContent = 'RSI threshold (1–99)';
      if (!priceInput.dataset.userEdited || Number(priceInput.value) > 100 || Number(priceInput.value) <= 0) {
        priceInput.value = cond === 'rsi_overbought' ? '70' : '30';
      }
    } else if (isPrice) {
      priceLabel.textContent = t('common.price');
    }
  }
}

$('#al-cond')?.addEventListener('change', () => {
  const priceInput = $('#al-price');
  if (priceInput) delete priceInput.dataset.userEdited;
  syncAlertConditionFields();
});
$('#al-price')?.addEventListener('input', (e) => { e.target.dataset.userEdited = '1'; });
$('#al-webhook-on')?.addEventListener('change', (e) => {
  const row = $('#al-webhook-row');
  if (row) row.hidden = !e.target.checked;
  if (e.target.checked) $('#al-webhook-url')?.focus();
});
$('#al-webhook-test')?.addEventListener('click', async () => {
  const url = ($('#al-webhook-url')?.value || '').trim();
  const st = $('#al-webhook-status');
  if (!st) return;
  if (!url) { st.textContent = 'Enter an HTTPS webhook URL first.'; st.className = 'form-note set-status bad'; st.hidden = false; return; }
  st.textContent = 'Sending test webhook…';
  st.className = 'form-note set-status';
  st.hidden = false;
  const res = await sendAlertWebhook(url, {
    symbol: alertSymbol || activeView?.state.symbol || 'NVDA',
    condition: $('#al-cond').value,
    price: Number($('#al-price').value) || null,
    triggerPrice: Number($('#al-price').value) || null,
    text: `Test alert from Wickline for ${displayTicker(alertSymbol || activeView?.state.symbol || 'NVDA')}`,
    message: 'Webhook test delivery succeeded.',
  });
  st.textContent = res.ok ? `Delivered (HTTP ${res.status}).` : `Failed: ${res.error || 'delivery error'}`;
  st.className = `form-note set-status ${res.ok ? 'ok' : 'bad'}`;
});

function openAlertDialog(symbol = activeView?.state.symbol, price = null, precision = null) {
  if (!symbol) return;
  alertSymbol = symbol;
  $('#al-symbol').textContent = displayTicker(symbol);
  let p = price;
  if (p == null) {
    const v = views.find((x) => x.state.symbol === symbol && x.lastBar);
    p = v?.lastBar.close ?? watchlistList.lastPrice(symbol) ?? null;
  }
  const v = views.find((x) => x.state.symbol === symbol);
  const decimals = precision ?? v?.meta.precision ?? (p != null ? smartDecimals(p) : 2);
  $('#al-cond').value = 'cross';
  const priceInput = $('#al-price');
  delete priceInput.dataset.userEdited;
  priceInput.value = p != null ? Number(p).toFixed(decimals) : '';
  $('#al-msg').value = '';
  const rec = $('#al-recurring');
  if (rec) rec.checked = false;
  const whOn = $('#al-webhook-on');
  const whUrl = $('#al-webhook-url');
  const whRow = $('#al-webhook-row');
  const whSt = $('#al-webhook-status');
  if (whUrl) whUrl.value = alerts.webhookUrl || '';
  if (whOn) whOn.checked = !!alerts.webhookUrl;
  if (whRow) whRow.hidden = !alerts.webhookUrl;
  if (whSt) { whSt.hidden = true; whSt.textContent = ''; }
  fillAlertLineFields('al-line-');
  syncAlertConditionFields();
  closeAlertLineDialog();
  alertModal.hidden = false;
  priceInput.focus();
  priceInput.select();
}

$('#al-symbol').addEventListener('click', () => { alertModal.hidden = true; search.open('alert'); });
alertModal.addEventListener('mousedown', (e) => { if (e.target === alertModal) alertModal.hidden = true; });
alertModal.querySelectorAll('.close').forEach((b) => b.addEventListener('click', () => { alertModal.hidden = true; }));
$('#alert-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const cond = $('#al-cond').value;
  const needVal = needsThreshold(cond);
  const price = needVal ? Number($('#al-price').value) : null;
  if (!alertSymbol || (needVal && !Number.isFinite(price))) return;
  const whEnabled = !!$('#al-webhook-on')?.checked;
  const whUrl = ($('#al-webhook-url')?.value || '').trim();
  if (whEnabled && !/^https:\/\//i.test(whUrl)) {
    const st = $('#al-webhook-status');
    if (st) { st.textContent = 'Webhook URL must start with https://'; st.className = 'form-note set-status bad'; st.hidden = false; }
    return;
  }
  if (whEnabled && whUrl) alerts.setWebhookUrl(whUrl);
  alerts.add({
    symbol: alertSymbol,
    condition: cond,
    price,
    message: $('#al-msg').value.trim(),
    recurring: !!$('#al-recurring')?.checked,
    webhook: whEnabled && !!whUrl,
    webhookUrl: whEnabled ? whUrl : '',
    line: isPriceCondition(cond) ? readAlertLineFields('al-line-') : undefined,
  });
  alertModal.hidden = true;
  toast(t('alert.set', { what: alertText(cond, displayTicker(alertSymbol), price) }));
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
});

function closeAlertLineDialog() {
  alertLineModal.hidden = true;
  alertLineId = null;
}

function openAlertLineDialog(id) {
  const a = alerts.items.find((x) => x.id === id);
  if (!a) return;
  alertLineId = id;
  alertModal.hidden = true;
  const precision = views.find((x) => x.state.symbol === a.symbol)?.meta.precision ?? 0;
  $('#al-edit-line-summary').textContent = `${displayTicker(a.symbol)} · ${formatNumber(a.price, Math.max(precision, smartDecimals(a.price)))}`;
  fillAlertLineFields('al-edit-line-', a.line);
  alertLineModal.hidden = false;
  $('#al-edit-line-visible').focus();
}

alertLineModal.addEventListener('mousedown', (e) => { if (e.target === alertLineModal) closeAlertLineDialog(); });
alertLineModal.querySelectorAll('.close').forEach((b) => b.addEventListener('click', closeAlertLineDialog));
$('#alert-line-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (alertLineId && !alertLineModal.hidden) alerts.updateLine(alertLineId, readAlertLineFields('al-edit-line-'));
  closeAlertLineDialog();
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const search = new SymbolSearch({
  onSelect: (full, mode) => {
    if (mode === 'add') {
      const target = pendingAddSection;
      pendingAddSection = null;
      const next = target ? insertIntoSection(watchSymbols, full, target) : [...watchSymbols, full];
      setWatchlist(next);
      toast(t('app.wl.added', { ticker: displayTicker(full) }));
    } else if (mode === 'compare') {
      if (activeView?.addCompare(full)) toast(t('app.cmp.on', { ticker: displayTicker(full) }));
      else toast(t('app.cmp.dup'));
    } else if (mode === 'alert') openAlertDialog(full);
    else activeView?.setSymbol(full);
  },
});
$('#symbol-btn').addEventListener('click', () => search.open('open'));

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

const isTyping = (e) => e.target instanceof Element && !!e.target.closest('input, textarea, select, [contenteditable]');
const symKbd = $('#symbol-kbd');
if (symKbd) symKbd.textContent = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? '⌘K' : 'Ctrl K';

const anyModal = () => !$('#search-modal').hidden || !indModal.hidden || !alertModal.hidden || !alertLineModal.hidden || !settingsModal.hidden || !$('#journal-modal')?.hidden;
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (search.isOpen) search.close();
    else search.open('open');
    return;
  }
  if (e.key === 'Escape') {
    if (search.isOpen) { search.close(); return; }
    if (!indModal.hidden) { indModal.hidden = true; return; }
    if (!alertModal.hidden) { alertModal.hidden = true; return; }
    if (!alertLineModal.hidden) { closeAlertLineDialog(); return; }
    if ($('#journal-modal') && !$('#journal-modal').hidden) { journal.close(); return; }
    if (drawingKeyAction(e, { settingsOpen: !settingsModal.hidden }) === 'closeSettings') { settingsModal.hidden = true; return; }
    if (!layoutMenu.hidden || !toolMenu.hidden || !moreMenu.hidden) { layoutMenu.hidden = true; toolMenu.hidden = true; moreMenu.hidden = true; return; }
    if (tfBar.closeMenu()) return;
    if (settingsOpen()) { closeSettings(); return; }
    if (multiReplay?.cancelPick() || activeView?.cancelReplayPick()) { syncHeader(); return; }
    if (activeView?.cancelDrawing()) return;
    selectTool('cursor');
    return;
  }
  if (isTyping(e) || anyModal() || !activeView) return;
  // Drawings: delete, duplicate Ctrl+D, undo Ctrl+Z, redo Ctrl+Y or Ctrl+Shift+Z (Cmd on a Mac); see js/key-actions.js.
  const act = drawingKeyAction(e);
  if (act === 'delete' && activeView.deleteSelectedDrawing()) { e.preventDefault(); return; }
  if (act === 'duplicate' && activeView.duplicateSelectedDrawing()) { e.preventDefault(); return; }
  if (act === 'undo' && activeView.undoDrawing()) { e.preventDefault(); return; }
  if (act === 'redo' && activeView.redoDrawing()) { e.preventDefault(); return; }
  if (multiReplay?.active && !multiReplay.picking && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'ArrowRight') { multiReplay.pause(); multiReplay.step(); e.preventDefault(); return; }
    if (e.key === 'ArrowDown') { multiReplay.togglePlay(); e.preventDefault(); return; }
  }
  if (e.altKey && e.key === 'Enter') {
    if (views.length > 1) setMaximized(maximized === activeView ? null : activeView);
    e.preventDefault();
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const k = e.key.toLowerCase();
    if (k === 'a') { openAlertDialog(); e.preventDefault(); return; }
    const tool = { t: 'trend', h: 'hline', v: 'vline', r: 'rect', f: 'fib', c: 'channel', m: 'measure', x: 'text', w: 'avwap', arrowup: 'arrowUp', arrowdown: 'arrowDown' }[k];
    if (tool) { selectTool(tool); e.preventDefault(); }
    return;
  }
  if (e.key === '/' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); openIndicators(); return; }
  // A digit opens "Change interval" (45 → 45 minutes, then Enter); tickers
  // starting with a digit (7203.T) go on to symbol search from there. A letter opens the search.
  if (!e.ctrlKey && !e.metaKey && !e.shiftKey && /^[0-9]$/.test(e.key)) {
    e.preventDefault();
    intervalBox.open(e.key);
    return;
  }
  if (!e.ctrlKey && !e.metaKey && /^[a-z0-9^]$/i.test(e.key)) {
    e.preventDefault();
    search.open('open', e.key);
  }
});

// Clock (charts show exchange time for stocks and your local time for crypto)
function tickClock() {
  $('#clock').textContent = new Date().toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
setInterval(tickClock, 1000);
tickClock();

window.addEventListener('hashchange', () => {
  if (POPOUT || !activeView) return;
  const h = new URLSearchParams(location.hash.slice(1));
  if (tfIdOf(h.get('tf'))) activeView.setTimeframe(tfIdOf(h.get('tf')));
  if (h.get('s')) activeView.setSymbol(h.get('s'));
});

// ---------------------------------------------------------------------------
// Obsidian Collapsible Left Sidebar, Slide-Over Drawer & 4-Tier Research View
// ---------------------------------------------------------------------------

const sidebarEl = $('#app-sidebar');
const sidebarBackdrop = $('#app-sidebar-backdrop');
const navDrawerBtn = $('#nav-drawer-btn');
const sbToggleBtn = $('#sb-toggle-btn');
const sbToggleLabel = $('#sb-toggle-label');
const researchEl = $('#research-view');

let navCollapsed = cleanSidebarCollapsed(store.get(SIDEBAR_COLLAPSED_KEY, true));
function applySidebarCollapsed(collapsed) {
  navCollapsed = !!collapsed;
  document.body.classList.toggle('nav-collapsed', navCollapsed);
  if (sbToggleLabel) sbToggleLabel.textContent = navCollapsed ? 'Expand' : 'Collapse';
  if (sbToggleBtn) sbToggleBtn.setAttribute('aria-expanded', String(!navCollapsed));
  store.set(SIDEBAR_COLLAPSED_KEY, navCollapsed);
  queueMicrotask(() => { fitHeader(); window.dispatchEvent(new Event('resize')); });
}
applySidebarCollapsed(navCollapsed);

function setSidebarDrawer(open) {
  document.body.classList.toggle('sb-drawer-open', !!open);
  if (sidebarBackdrop) sidebarBackdrop.hidden = !open;
}

const researchWorkspace = researchEl ? new ResearchWorkspace(researchEl, {
  getWatchlist: () => ({ items: watchlistList?.items || [], quotes: watchlistList?.quotes || new Map() }),
  getActiveSymbol: () => activeView?.full || '',
  getActiveTf: () => activeView?.state?.tf?.toUpperCase() || '1H',
  getFearGreed: () => fearGreed?.data || null,
  getAlerts: () => alerts?.list || [],
  onOpenChart: (sym) => {
    setWorkspaceView('chart');
    if (sym && activeView && sym !== activeView.full) activeView.setSymbol(sym);
  },
  onOpenScreener: () => {
    setWorkspaceView('chart');
    screener?.toggle();
  },
  onOpenOptions: (sym) => {
    setWorkspaceView('chart');
    if (sym && activeView && sym !== activeView.full) activeView.setSymbol(sym);
    optionsPanel?.toggle();
  },
  onOpenAi: (sym) => {
    if (sym && activeView && sym !== activeView.full) activeView.setSymbol(sym);
    setWorkspaceView('chart');
    $('#ai-btn')?.click();
  },
  onOpenAlerts: () => {
    setWorkspaceView('chart');
    document.body.classList.remove('wl-closed');
    showTab('alerts');
  },
}) : null;

function setWorkspaceView(view) {
  const isResearch = view === 'research' && !!researchWorkspace;
  document.body.classList.toggle('research-open', isResearch);
  if (isResearch) {
    researchWorkspace.show();
  } else {
    researchWorkspace?.hide();
    queueMicrotask(() => window.dispatchEvent(new Event('resize')));
  }
  if (sidebarEl) {
    for (const b of sidebarEl.querySelectorAll('[data-sb-view]')) {
      b.classList.toggle('on', b.dataset.sbView === (isResearch ? 'research' : 'chart'));
    }
  }
}

window.__wicklineOpenResearch = () => {
  setSidebarDrawer(false);
  setWorkspaceView('research');
};
window.__wicklineToggleDrawer = (open) => setSidebarDrawer(open !== undefined ? open : !document.body.classList.contains('sb-drawer-open'));

navDrawerBtn?.addEventListener('click', () => setSidebarDrawer(!document.body.classList.contains('sb-drawer-open')));
sidebarBackdrop?.addEventListener('click', () => setSidebarDrawer(false));
$('#sb-close-drawer')?.addEventListener('click', () => setSidebarDrawer(false));
sbToggleBtn?.addEventListener('click', () => applySidebarCollapsed(!navCollapsed));

sidebarEl?.addEventListener('click', (e) => {
  const viewBtn = e.target.closest('[data-sb-view]');
  if (viewBtn) {
    setSidebarDrawer(false);
    setWorkspaceView(viewBtn.dataset.sbView);
    return;
  }
  const actBtn = e.target.closest('[data-sb-act]');
  if (actBtn) {
    setSidebarDrawer(false);
    if (actBtn.dataset.sbAct !== 'settings-btn') setWorkspaceView('chart');
    document.getElementById(actBtn.dataset.sbAct)?.click();
  }
});

// Validated StratLab research links & safe app-relative return navigation bar.
let researchBarEl = null;
function currentWorkspaceReturnPath() {
  const sym = activeView?.full || activeView?.state?.symbol || '';
  const inst = activeSignalMarker?.instrumentId || EMBED_CFG.instrumentId || chartSymbolToCanonicalInstrumentId(sym) || undefined;
  const tf = activeView?.state?.tf || undefined;
  const rpSec = activeView?.replay?.clock || activeSignalMarker?.time || undefined;
  let at;
  if (rpSec) {
    try { at = epochSecondsToRfc3339(rpSec); } catch { /* ignore */ }
  }
  return buildWorkspacePath({
    instrumentId: inst,
    tf,
    at,
    signalId: activeSignalMarker?.id || EMBED_CFG.signalId || undefined,
  });
}

function renderResearchContextBar() {
  const hasReturn = Boolean(EMBED_CFG.returnTo);
  const hasMarker = Boolean(activeSignalMarker);
  const hasStratLab = Boolean(stratLabBaseUrl);
  if (!hasReturn && !hasMarker && !hasStratLab && !EMBED_CFG.signalId) {
    if (researchBarEl) researchBarEl.hidden = true;
    return;
  }
  if (!researchBarEl) {
    researchBarEl = document.createElement('div');
    researchBarEl.id = 'research-nav-bar';
    researchBarEl.className = 'research-nav-bar';
    researchBarEl.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:45;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;border-radius:8px;background:rgba(15,17,24,0.92);border:1px solid rgba(255,255,255,0.14);color:#e2e8f0;font-size:12px;backdrop-filter:blur(8px);max-width:92vw;';
    document.body.appendChild(researchBarEl);
  }
  const retPath = currentWorkspaceReturnPath();
  const parts = [];
  if (EMBED_CFG.returnTo) {
    parts.push(`<a class="rn-return" href="${esc(EMBED_CFG.returnTo)}" style="color:#60a5fa;text-decoration:none;font-weight:600;">← Return</a>`);
  }
  if (activeSignalMarker) {
    const label = activeSignalMarker.text || activeSignalMarker.id || 'Signal';
    const evtText = activeSignalMarker.eventTime ? `event ${activeSignalMarker.eventTime}` : `t=${activeSignalMarker.time}`;
    const availText = activeSignalMarker.availableAt ? ` · avail ${activeSignalMarker.availableAt}` : '';
    parts.push(`<span class="rn-signal" data-signal-id="${esc(activeSignalMarker.id || '')}" title="${esc(evtText + availText)}">${esc(label)}${availText ? ` <small style="opacity:0.75">(${esc(availText.slice(3))})</small>` : ''}</span>`);
  }
  const stratId = activeSignalMarker?.strategyId || (hasStratLab ? 'default' : null);
  const btId = activeSignalMarker?.backtestId || null;
  const dsId = activeSignalMarker?.datasetId || null;
  const stratUrl = stratId ? buildStratLabUrl('strategy', stratId, { baseUrl: stratLabBaseUrl, returnTo: retPath }) : null;
  const btUrl = btId ? buildStratLabUrl('backtest', btId, { baseUrl: stratLabBaseUrl, returnTo: retPath }) : null;
  const dsUrl = dsId ? buildStratLabUrl('dataset', dsId, { baseUrl: stratLabBaseUrl, returnTo: retPath }) : null;
  if (stratUrl) parts.push(`<a class="rn-link" data-research-kind="strategy" href="${esc(stratUrl)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;text-decoration:none;">Strategy ↗</a>`);
  if (btUrl) parts.push(`<a class="rn-link" data-research-kind="backtest" href="${esc(btUrl)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;text-decoration:none;">Backtest ↗</a>`);
  if (dsUrl) parts.push(`<a class="rn-link" data-research-kind="dataset" href="${esc(dsUrl)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;text-decoration:none;">Dataset ↗</a>`);
  if (hasMarker) parts.push(`<button type="button" class="rn-close" aria-label="Dismiss" style="background:none;border:0;color:#94a3b8;cursor:pointer;font-size:13px;padding:0 2px;">×</button>`);

  researchBarEl.innerHTML = parts.join('');
  researchBarEl.hidden = parts.length === 0;
  researchBarEl.querySelector('.rn-close')?.addEventListener('click', () => {
    activeSignalMarker = null;
    renderResearchContextBar();
  });
}

// Cross-platform embed postMessage bridge
embedBridge = installEmbedBridge({
  embed: EMBED,
  onSymbol: (sym) => {
    if (activeView) {
      activeView.setSymbol(sym);
      saveWorkspace();
    }
  },
  onTimeframe: (tf) => {
    const id = tfIdOf(tf);
    if (id && activeView) {
      activeView.setTimeframe(id);
      saveWorkspace();
    }
  },
  onStyle: (st) => {
    setUiStyle(st, { syncPreset: true, persist: false });
    if (st === 'classic') setWorkspaceView('chart');
    queueMicrotask(() => { fitHeader(); window.dispatchEvent(new Event('resize')); });
  },
  onMode: (m) => applyTheme(m),
  onReplayTime: (time) => {
    if (!activeView) return;
    const res = activeView.setReplayTimestamp?.(time);
    if (!res?.pending) {
      embedBridge.notifyReplayChanged(Boolean(res?.active), res?.time ?? null, activeView.full || activeView.state?.symbol || '');
    }
  },
  onAddMarkers: (source, markers) => {
    if (activeView) activeView.setExternalMarkers?.(source, markers);
  },
  onClearMarkers: (source) => {
    if (activeView) activeView.clearExternalMarkers?.(source);
    if (!source || activeSignalMarker?.source === source) {
      activeSignalMarker = null;
      renderResearchContextBar();
    }
  },
});

// Read-only diagnostic hook for deterministic browser integration tests (never exposes secrets).
window.__wicklineWorkspace = {
  getState: () => ({
    symbol: activeView?.full || activeView?.state?.symbol || null,
    tf: activeView?.state?.tf || null,
    markers: activeView?.getExternalMarkers?.() || [],
    replayActive: Boolean(activeView?.replay),
    replayTime: activeView?.el?.dataset?.replayTime || null,
    activeSignalId: activeSignalMarker?.id || null,
    returnTo: EMBED_CFG.returnTo,
  }),
  selectMarker: (id) => activeView?.selectExternalMarker?.(id) || null,
};

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const ws = loadWorkspace();
renderToolbar();
setWatchlist(watchSymbols);
renderAlerts();
applyLayout(ws.layout);
if (EMBED_CFG.symbol && activeView) {
  activeView.setSymbol(EMBED_CFG.symbol);
  saveWorkspace();
}
if (EMBED_CFG.tf && tfIdOf(EMBED_CFG.tf) && activeView) {
  activeView.setTimeframe(tfIdOf(EMBED_CFG.tf));
  saveWorkspace();
}
if (EMBED_CFG.replayTime && activeView) {
  activeView.setReplayTimestamp?.(EMBED_CFG.replayTime);
}
if (EMBED_CFG.view === 'smart-money') smartMoney.open();
else if (EMBED_CFG.view === 'screener') screener.open();
else if (EMBED_CFG.view === 'heatmap') heatmap.open();
else if (EMBED_CFG.view === 'news') newsPanel.open();
else if (EMBED_CFG.view === 'options') optionsPanel.open();
renderResearchContextBar();
const applyDetectedMode = (mode) => {
  modeNow = mode;
  document.body.dataset.mode = mode;
  buildMarketSelect(mode === 'server');
  syncDataMode();
  syncHeader();
  showTab(store.get('sideTab', 'watchlist'));
  if (mode === 'server') {
    fetch(apiUrl('api/health')).then((r) => r.json()).then((j) => {
      const tag = $('#version-tag');
      if (tag && j?.version) tag.textContent = `v${j.version}`;
      if (Array.isArray(j?.embedAllowedOrigins) && j.embedAllowedOrigins.length) {
        embedBridge?.setAllowedOrigins?.(j.embedAllowedOrigins);
      }
      if (typeof j?.stratLabBaseUrl === 'string' && j.stratLabBaseUrl) {
        stratLabBaseUrl = j.stratLabBaseUrl;
        renderResearchContextBar();
      }
    }).catch(() => {});
  }
};
onDataModeChange(applyDetectedMode);
dataMode().then(applyDetectedMode);
if (POPOUT) document.title = `${activeView.ticker} · Wickline`;

// Desktop app: tell the user when a newer version is on GitHub Releases (they can turn it off).
async function updateCheck() {
  const box = $('#update');
  if (!IS_DESKTOP || POPOUT || store.get('updateCheck', true) === false) { box.hidden = true; return; }
  let current;
  try { current = (await (await fetch(apiUrl('api/health'))).json()).version; } catch { return; }
  const rel = await checkForUpdate({ current, dismissed: store.get('updateDismissed', null) });
  if (!rel) { box.hidden = true; return; }
  $('#update-link').textContent = t('upd.available', { version: rel.version });
  $('#update-link').href = rel.url;
  box.hidden = false;
  $('#update-dismiss').onclick = () => { store.set('updateDismissed', rel.version); box.hidden = true; };
  selfUpdate(rel);
}

// The installed Windows app and the Linux AppImage update themselves (desktop/updater.mjs): the notice
// downloads the new version, then offers a restart (closing the app installs it too). Elsewhere, or
// if that fails, it stays a link to the release.
let selfRel = null;
async function selfUpdate(rel) {
  const d = window.wicklineDesktop;
  if (selfRel || !d?.canSelfUpdate || !(await d.canSelfUpdate().catch(() => false))) return;
  selfRel = rel;
  const link = $('#update-link');
  const asLink = () => { link.textContent = t('upd.available', { version: rel.version }); link.href = rel.url; link.target = '_blank'; link.onclick = null; };
  d.onUpdateStatus((s) => {
    if (s.state === 'downloading') link.textContent = t('upd.downloading', { version: s.version || rel.version, pct: s.percent ?? 0 });
    else if (s.state === 'ready') {
      link.textContent = t('upd.ready', { version: s.version || rel.version });
      link.href = '#';
      link.removeAttribute('target');
      link.onclick = (e) => { e.preventDefault(); d.installUpdate(); };
    } else if (s.state === 'error' || s.state === 'none') { asLink(); selfRel = null; }
  });
  d.downloadUpdate().catch(() => { asLink(); selfRel = null; });
}
setTimeout(updateCheck, 5000);
// Downloaded history: the downloads indicator in the status bar (js/history-ui.js).
if (!POPOUT) initHistoryUI({ openSettings });
setInterval(updateCheck, 12 * 3600 * 1000);
$('#set-updates').addEventListener('change', (e) => {
  store.set('updateCheck', e.target.checked);
  if (!e.target.checked) { window.wicklineDesktop?.cancelUpdate?.()?.catch?.(() => {}); selfRel = null; } // opted out: stop a download and the install at quit
  updateCheck();
});


// Replay Trade Review: switches chart to symbol, zooms to trade window, and places native Buy/Sell arrows
window.__reviewReplayTrade = async (tr) => {
  if (!activeView || !tr?.symbol) return;

  if (activeView.state?.symbol !== tr.symbol) {
    await activeView.setSymbol(tr.symbol);
  }

  setTimeout(() => {
    try {
      const series = activeView.main || activeView.mainSeries || activeView.series;
      if (!series) return;

      // Clear previous replay review markers
      if (window.__rpMarkerPlugin) {
        try { window.__rpMarkerPlugin.setMarkers([]); } catch {}
      }

      const toSec = (t) => (!t ? 0 : (t > 1e12 ? Math.floor(t / 1000) : Math.floor(t)));
      const t1 = toSec(tr.openTime);
      const t2 = toSec(tr.closeTime);

      // Snap timestamps to the nearest available bar on the chart so arrows always render
      const bars = activeView.bars || activeView.data || [];
      const snap = (sec) => {
        if (!sec || !bars.length) return sec;
        let best = bars[0].time, bestD = Infinity;
        for (const b of bars) {
          const bt = typeof b.time === 'number' ? b.time : 0;
          const d = Math.abs(bt - sec);
          if (d < bestD) { bestD = d; best = bt; }
        }
        return best;
      };

      const isLong = String(tr.side || 'long').toLowerCase() !== 'short';
      const markers = [];
      if (t1) {
        markers.push({
          time: snap(t1),
          position: isLong ? 'belowBar' : 'aboveBar',
          color: isLong ? '#22c55e' : '#ef4444',
          shape: isLong ? 'arrowUp' : 'arrowDown',
          text: `${isLong ? 'BUY' : 'SHORT'} ${tr.qty} @ ${tr.entry ? tr.entry.toFixed(2) : ''}`,
        });
      }
      if (t2) {
        markers.push({
          time: snap(t2),
          position: isLong ? 'aboveBar' : 'belowBar',
          color: isLong ? '#ef4444' : '#22c55e',
          shape: isLong ? 'arrowDown' : 'arrowUp',
          text: `${isLong ? 'SELL' : 'COVER'} @ ${tr.exit ? tr.exit.toFixed(2) : ''}`,
        });
      }
      markers.sort((a, b) => a.time - b.time);

      if (typeof (window.__LWC || window.LightweightCharts)?.createSeriesMarkers === 'function') {
        window.__rpMarkerPlugin = (window.__LWC || window.LightweightCharts).createSeriesMarkers(series, markers);
      } else if (typeof series.setMarkers === 'function') {
        series.setMarkers(markers);
      }

      // Zoom chart to the trade window
      const ts = activeView.chart?.timeScale?.();
      if (ts && (t1 || t2)) {
        const lo = Math.min(t1 || t2, t2 || t1);
        const hi = Math.max(t1 || t2, t2 || t1);
        const pad = Math.max(86400 * 7, Math.floor((hi - lo) * 0.5));
        ts.setVisibleRange({ from: lo - pad, to: hi + pad });
      }
    } catch (e) {
      console.warn('Trade review arrows error:', e);
    }
  }, 600);
};
