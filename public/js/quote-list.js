// A live-updating list of symbols with last price, change, extended hours, and volume.
// Used by the Watchlist (with sections, inline filter, sorting, drag-to-reorder, progressive
// responsive columns, magnetic splitter resize, density toggle, and row context menu).

import { QuoteStream, displayTicker, sourceName } from './datafeed.js';
import { apiUrl } from './env.js';
import { currentUsMarketSession, isUsSessionSymbol } from './market-sessions.js';
import { esc, formatNumber, smartDecimals, fixed } from './util.js';
import { t } from './i18n.js';
import {
  WL_LIMITS,
  WL_PRESETS,
  DEFAULT_WL_PREFS,
  widthTier,
  tierLabel,
  snapWidth,
  normalizePrefs,
  resolveColumns,
  buildGridTracks,
  clampColWidth,
  effectiveColWidths,
  minWidthForColumns,
  nextSortState,
  countSectionSymbols,
  filterWatchlistItems,
  sortWatchlistItems,
} from './watchlist-layout.js';

import {
  WATCHLIST_FLAG_COLORS,
  isValidFlagColor,
  toggleFlagColor,
  logoSymbolFor,
  fallbackBadgeFor,
  fallbackNameFor,
  formatSignedDelta,
  formatSignedPct,
} from './watchlist-icons.js';

const _WL_PREFS_KEY = 'wickline.wlPrefs.v4';
const _WL_PREFS_OLD_KEY = 'wickline.wlPrefs.v3';
const _WL_FLAGS_KEY = 'wickline.wlFlags.v1';
const _WL_WIDTH_KEY = 'wl.width';
const _WL_WIDTH_VER_KEY = 'wl.width.v10';
const _TV_DEFAULT_WIDTH = 324;

const ICON_STAR = '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" fill="currentColor"/></svg>';
const ICON_ARROW = '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_MOON = '<svg class="wl-sess-ico wl-sess-post" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M11.6 10.6A5.2 5.2 0 0 1 5.4 4.4a5.2 5.2 0 0 1 .5-2.2 5.8 5.8 0 1 0 7.9 7.9 5.2 5.2 0 0 1-2.2.5z" fill="currentColor"/></svg>';
const ICON_SUN = '<svg class="wl-sess-ico wl-sess-pre" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8" cy="8" r="3.1" fill="currentColor"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const DRAG_START = 5;

function _loadWlFlags() {
  try {
    const raw = JSON.parse(localStorage.getItem(_WL_FLAGS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      const clean = {};
      for (const [k, v] of Object.entries(raw)) {
        if (isValidFlagColor(v)) clean[k] = v;
      }
      return clean;
    }
  } catch {}
  return {};
}

function _saveWlFlags(flags) {
  try { localStorage.setItem(_WL_FLAGS_KEY, JSON.stringify(flags)); } catch {}
}

function _loadWlPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(_WL_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') return normalizePrefs(raw);
    const old = JSON.parse(localStorage.getItem(_WL_PREFS_OLD_KEY) || 'null');
    if (old && typeof old === 'object') {
      return normalizePrefs({ ...old, density: 'card' });
    }
  } catch {}
  return normalizePrefs({ ...DEFAULT_WL_PREFS, density: 'card' });
}

function _saveWlPrefs(prefs) {
  const norm = normalizePrefs(prefs);
  try { localStorage.setItem(_WL_PREFS_KEY, JSON.stringify(norm)); } catch {}
  return norm;
}

function _currentWlWidth() {
  const wl = typeof document !== 'undefined' ? document.querySelector('.watchlist') : null;
  if (wl) {
    const rect = wl.getBoundingClientRect();
    if (rect.width > 0) return Math.round(rect.width);
  }
  const saved = Number(typeof localStorage !== 'undefined' ? localStorage.getItem(_WL_WIDTH_KEY) : 0);
  if (Number.isFinite(saved) && saved >= WL_LIMITS.min && saved <= WL_LIMITS.max) return Math.round(saved);
  return WL_LIMITS.defaultWidth;
}

let _lastOpenWidth = WL_LIMITS.defaultWidth;
let _resizeRaf = 0;
function _scheduleWindowResize() {
  if (_resizeRaf || typeof requestAnimationFrame !== 'function') return;
  _resizeRaf = requestAnimationFrame(() => {
    _resizeRaf = 0;
    window.dispatchEvent(new Event('resize'));
  });
}

function _setWlWidth(px, { persist = true, immediateResize = false } = {}) {
  const next = Math.max(WL_LIMITS.min, Math.min(WL_LIMITS.max, Math.round(px)));
  _lastOpenWidth = next;
  document.documentElement.style.setProperty('--wl-w', `${next}px`);
  if (persist) {
    try { localStorage.setItem(_WL_WIDTH_KEY, String(next)); } catch {}
  }
  _applyWlLayout(next);
  if (immediateResize) window.dispatchEvent(new Event('resize'));
  else _scheduleWindowResize();
  return next;
}

function _applyWlLayout(widthOverride) {
  if (typeof document === 'undefined') return;
  const prefs = _loadWlPrefs();
  const width = Number.isFinite(widthOverride) ? widthOverride : _currentWlWidth();
  const resolved = resolveColumns(width, prefs);
  const wl = document.querySelector('.watchlist');
  if (wl) {
    wl.dataset.wlTier = resolved.tier;
    wl.dataset.wlDensity = resolved.density;
    wl.dataset.wlMode = resolved.mode;
    wl.dataset.wlInlineExt = resolved.showInlineExt ? '1' : '0';
  }

  let st = document.getElementById('wl-dyn-cols');
  if (!st) {
    st = document.createElement('style');
    st.id = 'wl-dyn-cols';
    document.head.appendChild(st);
  }

  const tracks = buildGridTracks(resolved, prefs.colWidths);

  st.textContent = resolved.density === 'card'
    ? ''
    : `
    #wl-rows .wl-hdr, #wl-rows .wl-row { grid-template-columns: ${tracks.join(' ')} !important; min-width: 0 !important; }
    ${resolved.last ? '' : '#wl-rows .wl-h-last-cell, #wl-rows .wl-row .wl-price { display:none !important; }'}
    ${resolved.chg ? '' : '#wl-rows .wl-h-chg-cell, #wl-rows .wl-row .wl-chg { display:none !important; }'}
    ${resolved.ext ? '' : '#wl-rows .wl-h-ext-cell, #wl-rows .wl-row .wl-ext { display:none !important; }'}
    ${resolved.extChg ? '' : '#wl-rows .wl-h-extchg-cell, #wl-rows .wl-row .wl-ext-chg { display:none !important; }'}
    ${resolved.vol ? '' : '#wl-rows .wl-h-vol-cell, #wl-rows .wl-row .wl-vol { display:none !important; }'}
  `;
}

export function openWlColPicker(btn) {
  const existing = document.querySelector('.wl-col-pop');
  if (existing) {
    const sameAnchor = existing._anchor === btn;
    existing.remove();
    if (sameAnchor) return;
  }

  const pop = document.createElement('div');
  pop.className = 'wl-col-pop';
  pop._anchor = btn;
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Watchlist columns and sizing');

  const renderPop = () => {
    const prefs = _loadWlPrefs();
    const curW = _currentWlWidth();
    const resolved = resolveColumns(curW, prefs);
    const activePreset = WL_PRESETS.find((p) => Math.abs(curW - p.width) <= 12)?.id || '';
    const colDefs = [
      ['last', 'Last (RTH)'],
      ['chg', 'Chg %'],
      ['ext', 'Ext Price'],
      ['extChg', 'Ext %'],
      ['vol', 'Volume'],
    ];
    pop.innerHTML = `
      <div class="wl-pop-section">
        <div class="wl-pop-title">Panel Width <span class="wl-pop-meta">${curW}px · ${tierLabel(resolved.tier)}</span></div>
        <div class="wl-seg" role="group" aria-label="Panel width presets">
          ${WL_PRESETS.map((p) => `<button type="button" class="wl-seg-btn${activePreset === p.id ? ' on' : ''}" data-preset="${p.id}">${p.label}</button>`).join('')}
        </div>
      </div>
      <div class="wl-pop-row">
        <div class="wl-pop-section">
          <div class="wl-pop-title">Columns Mode</div>
          <div class="wl-seg" role="group" aria-label="Columns mode">
            <button type="button" class="wl-seg-btn${prefs.mode === 'auto' ? ' on' : ''}" data-mode="auto">Auto</button>
            <button type="button" class="wl-seg-btn${prefs.mode === 'manual' ? ' on' : ''}" data-mode="manual">Custom</button>
          </div>
        </div>
        <div class="wl-pop-section">
          <div class="wl-pop-title">Watchlist Style</div>
          <div class="wl-seg" role="group" aria-label="Watchlist style">
            <button type="button" class="wl-seg-btn${prefs.density === 'card' ? ' on' : ''}" data-density="card">TradingView</button>
            <button type="button" class="wl-seg-btn${prefs.density === 'default' ? ' on' : ''}" data-density="default">Table</button>
            <button type="button" class="wl-seg-btn${prefs.density === 'compact' ? ' on' : ''}" data-density="compact">Compact</button>
          </div>
        </div>
      </div>
      <div class="wl-pop-section">
        <div class="wl-pop-title">
          <span>Visible Columns${prefs.mode === 'auto' ? ' <span class="wl-pop-meta">auto</span>' : ''}</span>
          ${Object.keys(prefs.colWidths || {}).length ? '<button type="button" class="wl-pop-reset" data-reset-cols="1">Reset widths</button>' : ''}
        </div>
        <div class="wl-pop-checks">
          ${colDefs.map(([k, lbl]) => `<label class="wl-pop-check"><input type="checkbox" data-col="${k}" ${resolved[k] ? 'checked' : ''}><span>${lbl}</span></label>`).join('')}
          <label class="wl-pop-check wl-pop-check-sep"><input type="checkbox" data-inline-ext="1" ${prefs.inlineExt ? 'checked' : ''}><span>Inline Ext hours</span></label>
        </div>
      </div>
    `;
  };

  renderPop();
  document.body.appendChild(pop);

  const r = btn.getBoundingClientRect();
  const popW = Math.max(256, pop.offsetWidth || 256);
  pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - (pop.offsetHeight || 280) - 8)}px`;
  pop.style.left = `${Math.max(8, Math.min(r.right - popW, window.innerWidth - popW - 8))}px`;

  pop.addEventListener('click', (ev) => {
    const presetBtn = ev.target.closest('button[data-preset]');
    if (presetBtn && pop.contains(presetBtn)) {
      const p = WL_PRESETS.find((x) => x.id === presetBtn.dataset.preset);
      if (p) {
        document.body.classList.remove('wl-closed');
        document.getElementById('wl-btn')?.classList.add('on');
        _setWlWidth(p.width, { persist: true, immediateResize: true });
        renderPop();
      }
      return;
    }
    const modeBtn = ev.target.closest('button[data-mode]');
    if (modeBtn && pop.contains(modeBtn)) {
      const prefs = _loadWlPrefs();
      const nextMode = modeBtn.dataset.mode === 'manual' ? 'manual' : 'auto';
      if (nextMode === 'manual' && prefs.mode === 'auto') {
        const cur = resolveColumns(_currentWlWidth(), prefs);
        prefs.cols = { last: cur.last, chg: cur.chg, ext: cur.ext, extChg: cur.extChg, vol: cur.vol };
      }
      prefs.mode = nextMode;
      _saveWlPrefs(prefs);
      _applyWlLayout();
      renderPop();
      return;
    }
    const resetColsBtn = ev.target.closest('button[data-reset-cols]');
    if (resetColsBtn && pop.contains(resetColsBtn)) {
      const prefs = _loadWlPrefs();
      prefs.colWidths = {};
      _saveWlPrefs(prefs);
      _applyWlLayout();
      renderPop();
      return;
    }
    const densBtn = ev.target.closest('button[data-density]');
    if (densBtn && pop.contains(densBtn)) {
      const prefs = _loadWlPrefs();
      const d = densBtn.dataset.density;
      prefs.density = d === 'compact' || d === 'card' ? d : 'default';
      _saveWlPrefs(prefs);
      if (prefs.density === 'card' && window.innerWidth > 900 && _currentWlWidth() < 268) {
        _setWlWidth(_TV_DEFAULT_WIDTH, { persist: true, immediateResize: true });
      } else {
        _applyWlLayout();
      }
      renderPop();
    }
  });

  pop.addEventListener('change', (ev) => {
    const input = ev.target;
    if (!(input instanceof HTMLInputElement)) return;
    const prefs = _loadWlPrefs();
    if (input.dataset.inlineExt) {
      prefs.inlineExt = input.checked;
      _saveWlPrefs(prefs);
      _applyWlLayout();
      renderPop();
      return;
    }
    const k = input.dataset.col;
    if (!k) return;
    if (prefs.mode === 'auto') {
      const cur = resolveColumns(_currentWlWidth(), prefs);
      prefs.cols = { last: cur.last, chg: cur.chg, ext: cur.ext, extChg: cur.extChg, vol: cur.vol };
      prefs.mode = 'manual';
    }
    prefs.cols[k] = input.checked;
    _saveWlPrefs(prefs);
    _applyWlLayout();
    const minNeeded = minWidthForColumns(prefs.cols, prefs.colWidths);
    if (window.innerWidth > 900 && _currentWlWidth() < minNeeded) {
      _setWlWidth(minNeeded, { persist: true, immediateResize: true });
    }
    renderPop();
  });

  const close = (ev) => {
    if (!pop.contains(ev.target) && !btn.contains(ev.target)) {
      pop.remove();
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('keydown', onKey, true);
    }
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      pop.remove();
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('keydown', onKey, true);
    }
  };
  setTimeout(() => {
    window.addEventListener('mousedown', close, true);
    window.addEventListener('keydown', onKey, true);
  }, 0);
}

function _fmtWlVol(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function _fmtWlVolCompact(v) {
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function _closeRowContextMenu() {
  document.querySelectorAll('.wl-ctx-menu').forEach((n) => n.remove());
}

export class QuoteList {
  /**
   * opts: onSelect(full), onRemove(full), onAlert(full), onCopy(full),
   *       onStar(full) + isStarred(full), empty, onMove(from, to),
   *       sections: { onToggle(name), onRename(name, newName), onRemove(name), onAdd(name) }
   */
  constructor(el, opts) {
    this.el = el;
    this.opts = opts;
    this.items = [];
    this.active = null;
    this.filter = '';
    this.sort = { col: null, dir: null };
    this.quotes = new Map();
    this.flags = _loadWlFlags();
    this._replayClock = window.__wicklineReplayClock || 0;
    this._replayTimer = null;
    this.stream = new QuoteStream((full, q) => {
      if (this._replayClock > 0) return;
      this.onQuote(full, q);
    }, { useCredits: !!opts.useCredits });

    window.addEventListener('wickline-replay-change', (e) => {
      const clock = Number(e?.detail?.clock || 0);
      this._replayClock = clock;
      clearTimeout(this._replayTimer);
      if (clock > 0) {
        this._replayTimer = setTimeout(() => this._syncReplayQuotes(clock), 100);
      } else {
        this._syncReplayBadge(0);
        const syms = this.items.filter((i) => !i.section).map((i) => i.full);
        if (syms.length) this.stream.setSymbols(syms);
      }
    });

    el.addEventListener('click', (e) => {
      const cfg = e.target.closest('.wl-col-cfg');
      if (cfg) { e.stopPropagation(); openWlColPicker(cfg); return; }

      const sortBtn = e.target.closest('.wl-sort-btn');
      if (sortBtn) {
        e.stopPropagation();
        this.sort = nextSortState(this.sort, sortBtn.dataset.sort);
        this.render();
        return;
      }

      if (this.dragged) return;
      const sec = e.target.closest('.wl-sec');
      if (sec) {
        if (e.target.closest('input')) return;
        if (e.target.closest('.wl-sec-add')) {
          e.stopPropagation();
          this.opts.sections?.onAdd?.(sec.dataset.sec);
          return;
        }
        if (e.target.closest('.wl-sec-del')) this.opts.sections?.onRemove(sec.dataset.sec);
        else this.opts.sections?.onToggle(sec.dataset.sec);
        return;
      }

      const row = e.target.closest('.wl-row');
      if (!row) return;
      if (e.target.closest('.wl-flag')) {
        e.stopPropagation();
        this.setFlag(row.dataset.sym, toggleFlagColor(this.flags[row.dataset.sym] || null));
        return;
      }
      if (e.target.closest('.wl-del')) { this.opts.onRemove?.(row.dataset.sym); return; }
      if (e.target.closest('.wl-star')) { this.opts.onStar?.(row.dataset.sym); this.refreshStars(); return; }
      this.opts.onSelect(row.dataset.sym);
      if (window.innerWidth <= 900 && document.body.classList.contains('wl-open')) {
        document.body.classList.remove('wl-open');
        document.getElementById('wl-btn')?.classList.remove('on');
        window.__wlMobNavSync?.();
        window.dispatchEvent(new Event('resize'));
      }
    });

    el.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.wl-row');
      if (!row || (!this.opts.onRemove && !this.opts.onAlert && !this.opts.onCopy)) return;
      e.preventDefault();
      this._openContextMenu(row.dataset.sym, e.clientX, e.clientY);
    });

    el.addEventListener('dblclick', (e) => {
      const resizer = e.target.closest('.wl-col-resizer');
      if (resizer) {
        e.stopPropagation();
        const col = resizer.dataset.resizeCol;
        const prefs = _loadWlPrefs();
        if (prefs.colWidths && col in prefs.colWidths) {
          delete prefs.colWidths[col];
          _saveWlPrefs(prefs);
          _applyWlLayout();
        }
        return;
      }
      const name = e.target.closest('.wl-sec-name');
      if (name) this.editSection(name.closest('.wl-sec').dataset.sec);
    });
    this._enableColResize();
    if (opts.onMove) this.enableDrag();
  }

  _enableColResize() {
    this.el.addEventListener('pointerdown', (e) => {
      const resizer = e.target.closest('.wl-col-resizer');
      if (!resizer || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const col = resizer.dataset.resizeCol;
      if (!col) return;
      const prefs = _loadWlPrefs();
      const resolved = resolveColumns(_currentWlWidth(), prefs);
      const startW = effectiveColWidths(resolved, prefs.colWidths)[col] || 60;
      const startX = e.clientX;
      resizer.classList.add('dragging');
      document.body.classList.add('wl-resizing');
      try { resizer.setPointerCapture(e.pointerId); } catch {}

      const onMove = (ev) => {
        const nextW = clampColWidth(col, startW + (ev.clientX - startX));
        const cur = _loadWlPrefs();
        cur.colWidths = { ...(cur.colWidths || {}), [col]: nextW };
        _saveWlPrefs(cur);
        _applyWlLayout();
      };
      const onUp = () => {
        resizer.classList.remove('dragging');
        document.body.classList.remove('wl-resizing');
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        resizer.removeEventListener('pointercancel', onUp);
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
      resizer.addEventListener('pointercancel', onUp);
    });
  }

  setFlag(full, color) {
    if (!full) return;
    if (isValidFlagColor(color)) this.flags[full] = color;
    else delete this.flags[full];
    _saveWlFlags(this.flags);
    const row = this.el.querySelector(`.wl-row[data-sym="${CSS.escape(full)}"]`);
    if (row) {
      if (this.flags[full]) row.dataset.flag = this.flags[full];
      else delete row.dataset.flag;
      const btn = row.querySelector('.wl-flag');
      if (btn) btn.setAttribute('aria-pressed', String(Boolean(this.flags[full])));
    }
  }

  _openContextMenu(full, x, y) {
    _closeRowContextMenu();
    const menu = document.createElement('div');
    menu.className = 'wl-ctx-menu';
    menu.setAttribute('role', 'menu');
    const ticker = displayTicker(full);
    const curFlag = this.flags[full] || '';
    const flagSwatches = `
      <div class="wl-ctx-flags" role="group" aria-label="Flag color">
        ${WATCHLIST_FLAG_COLORS.map((f) => `<button type="button" class="wl-ctx-flag${curFlag === f.id ? ' on' : ''}" data-flag-pick="${f.id}" title="Flag ${f.label}" aria-label="Flag ${ticker} ${f.label}" style="--flag-c:${f.hex}"></button>`).join('')}
        ${curFlag ? `<button type="button" class="wl-ctx-flag-clear" data-flag-pick="" title="Clear flag" aria-label="Clear flag">×</button>` : ''}
      </div>`;
    const actions = [];
    if (this.opts.onAlert) actions.push({ id: 'alert', label: `Create alert on ${ticker}` });
    if (this.opts.onCopy) actions.push({ id: 'copy', label: `Copy ticker (${ticker})` });
    if (this.opts.onRemove) actions.push({ id: 'remove', label: `Remove ${ticker}`, danger: true });
    menu.innerHTML = flagSwatches + actions.map((a) => `<button type="button" role="menuitem" class="wl-ctx-item${a.danger ? ' danger' : ''}" data-act="${a.id}">${esc(a.label)}</button>`).join('');
    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 140;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 8))}px`;

    const dismiss = () => {
      menu.remove();
      window.removeEventListener('mousedown', onOutside, true);
      window.removeEventListener('keydown', onEsc, true);
    };
    const onOutside = (ev) => { if (!menu.contains(ev.target)) dismiss(); };
    const onEsc = (ev) => { if (ev.key === 'Escape') dismiss(); };
    menu.addEventListener('click', (ev) => {
      const flagPick = ev.target.closest('[data-flag-pick]');
      if (flagPick) {
        this.setFlag(full, flagPick.dataset.flagPick || null);
        dismiss();
        return;
      }
      const item = ev.target.closest('[data-act]');
      if (!item) return;
      const act = item.dataset.act;
      dismiss();
      if (act === 'alert') this.opts.onAlert?.(full);
      else if (act === 'copy') this.opts.onCopy?.(full);
      else if (act === 'remove') this.opts.onRemove?.(full);
    });
    setTimeout(() => {
      window.addEventListener('mousedown', onOutside, true);
      window.addEventListener('keydown', onEsc, true);
    }, 0);
  }

  setFilter(query) {
    this.filter = String(query ?? '');
    this.render();
  }

  /** items: [{ full, name?, price?, change?, precision? } or { section, collapsed }] */
  setItems(items) {
    this.items = items;
    for (const it of items) {
      if (!it.section && Number.isFinite(it.price) && !this.quotes.has(it.full)) {
        this.quotes.set(it.full, { price: it.price, change: it.change, precision: it.precision });
      }
    }
    this.render();
    const syms = items.filter((i) => !i.section).map((i) => i.full);
    if (this._replayClock > 0) {
      this._syncReplayQuotes(this._replayClock);
    } else {
      this.stream.setSymbols(syms);
    }
  }

  stop() { this.stream.stop(); }

  _syncReplayBadge(clock) {
    let b = this.el.querySelector('.wl-replay-badge');
    if (!clock) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('div');
      b.className = 'wl-replay-badge';
      this.el.prepend(b);
    }
    const d = new Date(clock * 1000).toISOString().slice(0, 10);
    b.textContent = `REPLAY · ${d}`;
  }

  async _syncReplayQuotes(clock) {
    if (!clock || clock !== this._replayClock) return;
    this._syncReplayBadge(clock);
    const syms = this.items.filter((i) => !i.section).map((i) => i.full);
    if (!syms.length) return;
    try {
      const r = await fetch(`/api/yahoo/quotes?symbols=${encodeURIComponent(syms.join(','))}&asOf=${clock}`);
      if (!r.ok || clock !== this._replayClock) return;
      const data = await r.json();
      for (const full of syms) {
        const q = data[full];
        if (q && Number.isFinite(q.price)) {
          this.onQuote(full, {
            price: q.price,
            change: q.change,
            extPrice: q.extPrice ?? null,
            extChange: q.extChange ?? null,
            volume: q.volume ?? null,
          });
        }
      }
    } catch {}
  }

  setActive(full) {
    this.active = full;
    this.el.querySelectorAll('.wl-row').forEach((r) => r.classList.toggle('active', r.dataset.sym === full));
  }

  _sortIndicator(col) {
    if (this.sort.col !== col) return '';
    return this.sort.dir === 'asc' ? ' <i class="wl-sort-arrow" aria-hidden="true">▲</i>' : ' <i class="wl-sort-arrow" aria-hidden="true">▼</i>';
  }

  render() {
    const { onRemove, onStar } = this.opts;
    const scroll = this.el.scrollTop;
    const isFiltering = this.filter.trim().length > 0;
    const filtered = filterWatchlistItems(this.items, this.filter, (it) => ({
      ticker: displayTicker(it.full),
      name: this.quotes.get(it.full)?.name || fallbackNameFor(it.full, it.name || '', sourceName(it.full)),
      source: sourceName(it.full),
    }));
    const visible = sortWatchlistItems(filtered, this.quotes, this.sort, displayTicker);
    const secCounts = countSectionSymbols(visible);

    const colCell = (cellCls, btnCls, col, label) => {
      const active = this.sort.col === col;
      const ariaSort = active ? (this.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      return `<div class="wl-h-cell ${cellCls}">
        <button type="button" class="wl-sort-btn ${btnCls}${active ? ' sorted' : ''}" data-sort="${col}" aria-sort="${ariaSort}" title="Sort by ${label}">${label}${this._sortIndicator(col)}</button>
        <span class="wl-col-resizer" data-resize-col="${col}" title="Drag to adjust ${label} width; double-click to reset" aria-hidden="true"></span>
      </div>`;
    };

    const hdr = this.items.length
      ? `<div class="wl-hdr" role="row">
          ${colCell('wl-h-sym-cell', 'wl-h-sym', 'sym', 'Symbol')}
          ${colCell('wl-h-last-cell', 'wl-h-num wl-h-last', 'last', 'Last')}
          ${colCell('wl-h-chg-cell', 'wl-h-num wl-h-chg', 'chg', 'Chg%')}
          ${colCell('wl-h-ext-cell', 'wl-h-num wl-h-ext', 'ext', 'Ext')}
          ${colCell('wl-h-extchg-cell', 'wl-h-num wl-h-extchg', 'extChg', 'Ext%')}
          ${colCell('wl-h-vol-cell', 'wl-h-num wl-h-vol', 'vol', 'Vol')}
          <span class="wl-h-act" aria-hidden="true"></span>
        </div>`
      : '';

    let hidden = false;
    const rowsHtml = visible.map((it) => {
      const idx = it.origIndex ?? 0;
      if (it.section != null) {
        hidden = !isFiltering && !!it.collapsed;
        const cnt = secCounts.get(it.section) ?? 0;
        return `<div class="wl-sec${hidden ? ' closed' : ''}" data-i="${idx}" data-sec="${esc(it.section)}">
          <button type="button" class="wl-sec-toggle" title="${esc(t('wl.collapse'))}" aria-label="${esc(t('wl.collapse'))}" aria-expanded="${!hidden}">${ICON_ARROW}</button>
          <span class="wl-sec-name" title="${esc(t('wl.renameHint'))}">${esc(it.section)}</span>
          <span class="wl-sec-cnt" aria-label="${cnt} symbols">${cnt}</span>
          ${this.opts.sections?.onAdd ? `<button type="button" class="wl-sec-add" title="Add symbol to ${esc(it.section)}" aria-label="Add symbol to ${esc(it.section)}">+</button>` : ''}
          <button type="button" class="wl-sec-del" title="${esc(t('wl.deleteSection'))}" aria-label="${esc(t('wl.deleteSection'))}">×</button>
        </div>`;
      }
      const ticker = displayTicker(it.full);
      const qName = this.quotes.get(it.full)?.name;
      const subtitle = fallbackNameFor(it.full, qName || it.name || '', sourceName(it.full));
      const logoSym = logoSymbolFor(it.full);
      const badge = fallbackBadgeFor(it.full);
      const flag = this.flags[it.full] || '';
      const flagAttr = flag ? ` data-flag="${esc(flag)}"` : '';
      const logoUrl = logoSym ? apiUrl(`api/logo/${encodeURIComponent(logoSym)}`) : '';
      return `
      <div class="wl-row${it.full === this.active ? ' active' : ''}" data-i="${idx}" data-sym="${esc(it.full)}"${flagAttr} title="${esc(subtitle || ticker)}"${hidden ? ' hidden' : ''}>
        ${this.opts.onMove ? '<span class="wl-grip" aria-hidden="true"></span>' : ''}
        <button type="button" class="wl-flag" title="Flag ${esc(ticker)}" aria-label="Flag ${esc(ticker)}" aria-pressed="${Boolean(flag)}"></button>
        <span class="wl-logo" data-kind="${esc(badge.kind)}" style="--wl-badge-bg:${esc(badge.bg)};--wl-badge-fg:${esc(badge.fg)}" aria-hidden="true"><span class="wl-logo-txt">${esc(badge.label)}</span>${logoUrl ? `<img class="wl-logo-img" src="${esc(logoUrl)}" alt="" decoding="async" referrerpolicy="no-referrer" draggable="false">` : ''}</span>
        <span class="wl-sym"><b>${esc(ticker)}</b><small>${esc(subtitle)}</small></span>
        <span class="wl-price"><span class="wl-val">—</span><small class="wl-sub-ext" hidden></small></span>
        <span class="wl-chg"><span class="wl-chg-abs" hidden></span><span class="wl-val">—</span><small class="wl-sub-ext" hidden></small></span>
        <span class="wl-tv-vol" hidden></span>
        <span class="wl-tv-ext" hidden></span>
        <span class="wl-ext">—</span>
        <span class="wl-ext-chg">—</span>
        <span class="wl-vol">—</span>
        <span class="wl-act">
          ${onRemove ? `<button type="button" class="wl-del" title="${t('common.remove')}" aria-label="${t('common.remove')}">×</button>` : ''}
          ${onStar ? `<button type="button" class="wl-star" title="${t('mk.watchToggleTitle')}" aria-label="${t('mk.watchToggleAria')}">${ICON_STAR}</button>` : ''}
        </span>
      </div>`;
    }).join('');

    const emptyMsg = isFiltering
      ? `No symbols matching "${this.filter.trim()}"`
      : (this.opts.empty || t('mk.nothingHere'));
    if (!this._logoErrBound) {
      this._logoErrBound = true;
      this.el.addEventListener('load', (ev) => {
        if (ev.target?.classList?.contains('wl-logo-img')) {
          ev.target.dataset.loaded = '1';
          ev.target.parentElement?.classList.add('has-img');
        }
      }, true);
      this.el.addEventListener('error', (ev) => {
        if (ev.target?.classList?.contains('wl-logo-img')) ev.target.remove();
      }, true);
    }
    this.el.innerHTML = hdr + (rowsHtml || `<div class="wl-empty">${esc(emptyMsg)}</div>`);
    // Synchronously reveal logos already satisfied from browser HTTP cache
    for (const img of this.el.querySelectorAll('.wl-logo-img')) {
      if (img.complete) {
        if (img.naturalWidth > 0) {
          img.dataset.loaded = '1';
          img.parentElement?.classList.add('has-img');
        } else {
          img.remove();
        }
      }
    }
    const moomooState = window.__wicklineMoomooConnectionState?.();
    const hasMoomoo = visible.some((it) => String(it.full || '').startsWith('MOOMOO:'));
    if (hasMoomoo && moomooState?.checked && !moomooState.connected) {
      const hint = document.createElement('div');
      hint.className = 'wl-moomoo-hint';
      hint.innerHTML = 'Moomoo is not connected. <button type="button" class="link-btn" data-moomoo-connect="1">Open settings</button>';
      hint.querySelector('[data-moomoo-connect]')?.addEventListener('click', () => {
        document.getElementById('settings-btn')?.click();
      });
      this.el.prepend(hint);
    }
    this.el.scrollTop = scroll;
    if (this._replayClock > 0) this._syncReplayBadge(this._replayClock);
    for (const [full, q] of this.quotes) this.paint(full, q, false);
    this.refreshStars();
  }

  /** Turns a section's name into a text box (Enter or leaving it saves, Esc cancels). */
  editSection(name) {
    const row = [...this.el.querySelectorAll('.wl-sec')].find((r) => r.dataset.sec === name);
    const label = row?.querySelector('.wl-sec-name');
    if (!label) return;
    const input = document.createElement('input');
    input.className = 'wl-sec-input';
    input.value = name;
    input.maxLength = 40;
    input.setAttribute('aria-label', t('wl.sectionName'));
    label.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      if (save && input.value.trim() && input.value.trim() !== name) this.opts.sections?.onRename(name, input.value);
      else this.render();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  // --- drag to reorder ---------------------------------------------------------
  enableDrag() {
    const el = this.el;
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input')) return;
      if (this.filter.trim() || this.sort.col) return; // keep manual order intact while sorted/filtered
      const row = e.target.closest('.wl-row, .wl-sec');
      if (!row || (e.pointerType === 'touch' && !e.target.closest('.wl-grip'))) return;
      drag = { row, id: e.pointerId, y: e.clientY, on: false, to: null };
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.on) {
        if (Math.abs(e.clientY - drag.y) < DRAG_START) return;
        drag.on = true;
        try { el.setPointerCapture(e.pointerId); } catch {}
        drag.row.classList.add('dragging');
        el.classList.add('wl-dragging');
      }
      e.preventDefault();
      const box = el.getBoundingClientRect();
      if (e.clientY < box.top + 28) el.scrollTop -= 14;
      else if (e.clientY > box.bottom - 28) el.scrollTop += 14;
      drag.to = this.dropIndex(e.clientY, drag.row.classList.contains('wl-sec'));
      this.showDrop(drag.to);
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      if (!d.on) return;
      d.row.classList.remove('dragging');
      el.classList.remove('wl-dragging');
      this.showDrop(null);
      this.dragged = true;
      setTimeout(() => { this.dragged = false; }, 0);
      if (e.type === 'pointerup' && d.to != null) this.opts.onMove(Number(d.row.dataset.i), d.to);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  dropIndex(y, section = false) {
    let to = this.items.length;
    for (const row of this.el.querySelectorAll('.wl-row:not([hidden]), .wl-sec')) {
      const r = row.getBoundingClientRect();
      if (y < r.top + r.height / 2) { to = Number(row.dataset.i); break; }
    }
    if (section) while (to < this.items.length && this.items[to].section == null) to++;
    return to;
  }

  showDrop(to) {
    if (!this.dropLine?.isConnected) {
      this.dropLine = document.createElement('div');
      this.dropLine.className = 'wl-drop';
      this.el.append(this.dropLine);
    }
    if (to == null) { this.dropLine.hidden = true; return; }
    const rows = [...this.el.querySelectorAll('.wl-row:not([hidden]), .wl-sec')];
    const below = rows.find((r) => Number(r.dataset.i) >= to);
    const last = rows[rows.length - 1];
    this.dropLine.hidden = false;
    const y = below ? below.offsetTop - 1 : last ? last.offsetTop + last.offsetHeight - 2 : 0;
    this.dropLine.style.top = `${Math.max(0, y)}px`;
  }

  refreshStars() {
    if (!this.opts.isStarred) return;
    this.el.querySelectorAll('.wl-row').forEach((r) => r.querySelector('.wl-star')?.classList.toggle('on', this.opts.isStarred(r.dataset.sym)));
  }

  onQuote(full, q) {
    const prev = this.quotes.get(full);
    const next = { ...prev, ...q, precision: q.precision ?? prev?.precision };
    this.quotes.set(full, next);
    const pFlash = prev && prev.price !== q.price ? (q.price > prev.price ? 'up' : 'down') : false;
    const eFlash = prev && Number.isFinite(q.extPrice) && prev.extPrice !== q.extPrice ? (q.extPrice > prev.extPrice ? 'up' : 'down') : false;
    this.paint(full, next, pFlash, eFlash);
  }

  paint(full, q, flash, extFlash = false) {
    const row = this.el.querySelector(`.wl-row[data-sym="${CSS.escape(full)}"]`);
    if (!row) return;
    if (q.name) {
      const cleanName = fallbackNameFor(full, q.name, sourceName(full));
      const sub = row.querySelector('.wl-sym small');
      if (sub && cleanName && sub.textContent !== cleanName) sub.textContent = cleanName;
      if (cleanName) row.title = cleanName;
    }
    const priceWrap = row.querySelector('.wl-price');
    const chgWrap = row.querySelector('.wl-chg');
    const priceVal = priceWrap?.querySelector('.wl-val') || priceWrap;
    const chgVal = chgWrap?.querySelector('.wl-val') || chgWrap;
    const chgAbsEl = chgWrap?.querySelector('.wl-chg-abs');
    const priceSub = priceWrap?.querySelector('.wl-sub-ext');
    const chgSub = chgWrap?.querySelector('.wl-sub-ext');
    const tvExtEl = row.querySelector('.wl-tv-ext');

    const prec = q.precision ?? smartDecimals(q.price);
    if (priceVal) {
      priceVal.textContent = Number.isFinite(q.price) ? formatNumber(q.price, prec) : '—';
      if (flash) {
        priceVal.classList.remove('flash-up', 'flash-down');
        void priceVal.offsetWidth;
        priceVal.classList.add(flash === 'up' ? 'flash-up' : 'flash-down');
        setTimeout(() => priceVal.classList.remove('flash-up', 'flash-down'), 700);
      }
    }

    const changeAbs = Number.isFinite(q.changeAbs)
      ? q.changeAbs
      : (Number.isFinite(q.price) && Number.isFinite(q.change) && (1 + q.change / 100) !== 0
        ? q.price - q.price / (1 + q.change / 100)
        : null);

    if (q.change == null || !Number.isFinite(q.change)) {
      if (chgVal) chgVal.textContent = '—';
      if (chgAbsEl) { chgAbsEl.textContent = ''; chgAbsEl.hidden = true; }
      chgWrap?.classList.remove('up', 'down');
    } else {
      if (chgVal) chgVal.textContent = formatSignedPct(q.change);
      if (chgAbsEl) {
        if (Number.isFinite(changeAbs)) {
          chgAbsEl.textContent = formatSignedDelta(changeAbs, prec);
          chgAbsEl.hidden = false;
        } else {
          chgAbsEl.textContent = '';
          chgAbsEl.hidden = true;
        }
      }
      chgWrap?.classList.toggle('up', q.change >= 0);
      chgWrap?.classList.toggle('down', q.change < 0);
    }

    const hasExt = Number.isFinite(q.extPrice);
    const extPrec = q.precision ?? smartDecimals(q.extPrice);
    const extFmt = hasExt ? formatNumber(q.extPrice, extPrec) : '';
    const hasExtChg = Number.isFinite(q.extChange);
    const extChgFmt = hasExtChg ? formatSignedPct(q.extChange) : '';
    const extAbs = Number.isFinite(q.extChangeAbs)
      ? q.extChangeAbs
      : (hasExt && Number.isFinite(q.price) ? q.extPrice - q.price : null);
    const extAbsFmt = Number.isFinite(extAbs) ? formatSignedDelta(extAbs, extPrec) : '';

    if (priceSub) {
      if (hasExt) {
        priceSub.textContent = `Ext ${extFmt}`;
        priceSub.hidden = false;
      } else {
        priceSub.textContent = '';
        priceSub.hidden = true;
      }
    }
    if (chgSub) {
      if (hasExt && hasExtChg) {
        chgSub.textContent = extChgFmt;
        chgSub.className = `wl-sub-ext ${q.extChange >= 0 ? 'up' : 'down'}`;
        chgSub.hidden = false;
      } else {
        chgSub.textContent = '';
        chgSub.className = 'wl-sub-ext';
        chgSub.hidden = true;
      }
    }
    const tvVolEl = row.querySelector('.wl-tv-vol');
    const volText = _fmtWlVol(q.volume);
    const hasVol = volText !== '—';
    const isUsEquity = isUsSessionSymbol(full);
    const curSess = isUsEquity ? currentUsMarketSession() : 'rth';
    const showNoExtTrades = !hasExt && isUsEquity && (curSess === 'post' || curSess === 'pre' || curSess === 'overnight');

    let showExtRow = false;
    if (tvExtEl) {
      if (hasExt) {
        const sessIcon = q.extSession === 'pre' ? ICON_SUN : ICON_MOON;
        const deltaCls = hasExtChg ? (q.extChange >= 0 ? 'up' : 'down') : '';
        tvExtEl.innerHTML = `<span class="wl-tv-ext-p">${sessIcon}${esc(extFmt)}</span>${hasExtChg ? `<span class="wl-tv-ext-d ${deltaCls}">${extAbsFmt ? `${esc(extAbsFmt)} ` : ''}${esc(extChgFmt)}</span>` : ''}`;
        tvExtEl.hidden = false;
        showExtRow = true;
      } else if (showNoExtTrades) {
        const sessIcon = curSess === 'pre' ? ICON_SUN : ICON_MOON;
        tvExtEl.innerHTML = `<span class="wl-tv-ext-none">${sessIcon}No trades</span>`;
        tvExtEl.hidden = false;
        showExtRow = true;
      } else {
        tvExtEl.innerHTML = '';
        tvExtEl.hidden = true;
      }
    }
    if (tvVolEl) {
      const compactVol = _fmtWlVolCompact(q.volume);
      if (compactVol) {
        tvVolEl.textContent = `Vol ${compactVol}`;
        tvVolEl.hidden = false;
      } else {
        tvVolEl.textContent = '';
        tvVolEl.hidden = true;
      }
    }
    row.classList.toggle('has-ext', showExtRow || hasVol);

    const extEl = row.querySelector('.wl-ext');
    const extChgEl = row.querySelector('.wl-ext-chg');
    const volEl = row.querySelector('.wl-vol');
    if (extEl) extEl.textContent = hasExt ? extFmt : '—';
    if (extChgEl) {
      if (hasExtChg) {
        extChgEl.textContent = extChgFmt;
        extChgEl.className = `wl-ext-chg ${q.extChange >= 0 ? 'up' : 'down'}`;
      } else {
        extChgEl.textContent = '—';
        extChgEl.className = 'wl-ext-chg';
      }
    }
    if (volEl) volEl.textContent = volText;

    if (!document.hidden && (flash || (extFlash && extEl))) {
      const now = performance.now();
      if (now - (Number(row.dataset.lastFlash) || 0) >= 400) {
        row.dataset.lastFlash = String(now);
        if (flash && priceVal) {
          priceVal.classList.remove('flash-up', 'flash-down');
          void priceVal.offsetWidth;
          priceVal.classList.add(flash === 'up' ? 'flash-up' : 'flash-down');
        }
        if (extFlash && extEl) {
          extEl.classList.remove('flash-up', 'flash-down');
          void extEl.offsetWidth;
          extEl.classList.add(extFlash === 'up' ? 'flash-up' : 'flash-down');
        }
      }
    }
  }

  lastPrice(full) { return this.quotes.get(full)?.price; }
}

// Tactile left-edge Watchlist splitter with magnetic presets, drag-to-collapse,
// live width tooltip, rAF-throttled chart resize, and ResizeObserver progressive columns.
(() => {
  if (typeof document === 'undefined') return;
  const wl = document.querySelector('.watchlist');
  if (!wl) return;

  if (!localStorage.getItem(_WL_WIDTH_VER_KEY)) {
    const prefs0 = _loadWlPrefs();
    const defW = prefs0.density === 'card' ? _TV_DEFAULT_WIDTH : WL_LIMITS.defaultWidth;
    localStorage.setItem(_WL_WIDTH_KEY, String(defW));
    localStorage.setItem(_WL_WIDTH_VER_KEY, '1');
  }
  const saved = Number(localStorage.getItem(_WL_WIDTH_KEY));
  const initialW = Number.isFinite(saved) && saved >= WL_LIMITS.min && saved <= WL_LIMITS.max
    ? Math.round(saved)
    : _TV_DEFAULT_WIDTH;
  _lastOpenWidth = initialW;
  document.documentElement.style.setProperty('--wl-w', `${initialW}px`);
  _applyWlLayout(initialW);

  if (typeof ResizeObserver === 'function') {
    let lastTier = '';
    let lastMode = '';
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width || 0);
      if (w < WL_LIMITS.min - 20) return;
      const prefs = _loadWlPrefs();
      const tier = widthTier(w);
      if (tier !== lastTier || prefs.mode !== lastMode) {
        lastTier = tier;
        lastMode = prefs.mode;
        _applyWlLayout(w);
      }
    });
    ro.observe(wl);
  }

  if (wl.querySelector('.wl-splitter')) return;
  const handle = document.createElement('div');
  handle.className = 'wl-splitter';
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', 'Resize Watchlist');
  handle.title = 'Drag to resize (snaps to presets; drag past edge to hide). Double-click to toggle Wide.';
  wl.prepend(handle);

  let tip = null;
  const showTip = (text, y, collapseWarn = false) => {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'wl-drag-tip';
      document.body.appendChild(tip);
    }
    tip.textContent = text;
    tip.classList.toggle('warn', collapseWarn);
    const rect = wl.getBoundingClientRect();
    tip.style.top = `${Math.max(48, Math.min(y - 14, window.innerHeight - 52))}px`;
    tip.style.left = `${Math.max(8, rect.left - (tip.offsetWidth || 120) - 12)}px`;
  };
  const hideTip = () => { if (tip) { tip.remove(); tip = null; } };

  handle.addEventListener('dblclick', (e) => {
    e.preventDefault();
    const curW = _currentWlWidth();
    const target = curW < 290 ? 314 : WL_LIMITS.defaultWidth;
    _setWlWidth(target, { persist: true, immediateResize: true });
  });

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.classList.add('dragging');
    document.body.classList.add('wl-resizing');
    try { handle.setPointerCapture(e.pointerId); } catch {}
    const startX = e.clientX;
    const startW = wl.getBoundingClientRect().width;
    let pendingCollapse = false;

    const onMove = (ev) => {
      const raw = startW + (startX - ev.clientX);
      const snapped = snapWidth(raw);
      pendingCollapse = snapped.collapsed;
      if (snapped.collapsed) {
        wl.classList.add('wl-collapse-preview');
        showTip('Release to hide Watchlist', ev.clientY, true);
      } else {
        wl.classList.remove('wl-collapse-preview');
        _setWlWidth(snapped.width, { persist: true, immediateResize: false });
        const label = snapped.preset ? tierLabel(snapped.tier) : tierLabel(snapped.tier);
        showTip(`${snapped.width}px · ${label}`, ev.clientY, false);
      }
    };

    const onUp = () => {
      handle.classList.remove('dragging');
      document.body.classList.remove('wl-resizing');
      wl.classList.remove('wl-collapse-preview');
      hideTip();
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      if (pendingCollapse) {
        document.documentElement.style.setProperty('--wl-w', `${_lastOpenWidth}px`);
        document.body.classList.add('wl-closed');
        document.getElementById('wl-btn')?.classList.remove('on');
      }
      window.dispatchEvent(new Event('resize'));
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
})();

// Mobile bottom navigation (Watchlist, Chart, Markets, Alerts) & Edit mode
(() => {
  if (typeof document === 'undefined' || document.querySelector('.mob-nav')) return;
  const nav = document.createElement('nav');
  nav.className = 'mob-nav';
  nav.setAttribute('aria-label', 'Mobile navigation');
  nav.innerHTML = `
    <button type="button" data-mob="watchlist" class="on">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14v16l-7-4-7 4V4z"/></svg>
      <span>Watchlist</span>
    </button>
    <button type="button" data-mob="chart">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 18V6m0 12h16M7 14l4-4 3 3 5-6"/></svg>
      <span>Chart</span>
    </button>
    <button type="button" data-mob="markets">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
      <span>Markets</span>
    </button>
    <button type="button" data-mob="alerts">
      <span class="mob-nav-ico">
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
        <span id="mob-alert-badge" class="mob-nav-badge" hidden></span>
      </span>
      <span>Alerts</span>
    </button>
    <button type="button" data-mob="ai">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></svg>
      <span>AI</span>
    </button>
  `;
  document.body.appendChild(nav);

  const activeSideTab = () => document.querySelector('.side-tabs [data-tab].on')?.dataset.tab || 'watchlist';
  const sync = () => {
    const wlOpen = document.body.classList.contains('wl-open');
    const tab = activeSideTab();
    nav.querySelector('[data-mob="watchlist"]')?.classList.toggle('on', wlOpen && tab === 'watchlist');
    nav.querySelector('[data-mob="markets"]')?.classList.toggle('on', wlOpen && tab === 'markets');
    nav.querySelector('[data-mob="alerts"]')?.classList.toggle('on', wlOpen && tab === 'alerts');
    nav.querySelector('[data-mob="ai"]')?.classList.toggle('on', wlOpen && tab === 'ai');
    nav.querySelector('[data-mob="chart"]')?.classList.toggle('on', !wlOpen);
    const srcBadge = document.getElementById('alert-count');
    const mobBadge = document.getElementById('mob-alert-badge');
    if (srcBadge && mobBadge) {
      const txt = (srcBadge.textContent || '').trim();
      const show = !srcBadge.hidden && txt !== '' && txt !== '0';
      mobBadge.hidden = !show;
      mobBadge.textContent = txt;
    }
  };
  window.__wlMobNavSync = sync;

  document.querySelector('.side-tabs')?.addEventListener('click', () => setTimeout(sync, 0));
  const alertCountEl = document.getElementById('alert-count');
  if (alertCountEl && typeof MutationObserver !== 'undefined') {
    new MutationObserver(sync).observe(alertCountEl, { attributes: true, childList: true, characterData: true, subtree: true });
  }

  // Mobile Watchlist safe Edit toggle (reveals delete buttons only when editing)
  const editBtn = document.getElementById('wl-mob-edit');
  if (editBtn) {
    const setEdit = (on) => {
      document.body.classList.toggle('wl-mob-edit', on);
      editBtn.classList.toggle('on', on);
      editBtn.setAttribute('aria-pressed', String(on));
      editBtn.textContent = on ? 'Done' : 'Edit';
    };
    editBtn.addEventListener('click', () => setEdit(!document.body.classList.contains('wl-mob-edit')));
    window.__wlMobExitEdit = () => setEdit(false);
  }

  if (window.innerWidth <= 640 && !/(^|[#&])s=/.test(location.hash)) {
    document.body.classList.add('wl-open');
    document.getElementById('wl-btn')?.classList.add('on');
  }
  sync();

  nav.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mob]');
    if (!btn) return;
    const mode = btn.dataset.mob;
    if (mode === 'watchlist' || mode === 'markets' || mode === 'alerts' || mode === 'ai') {
      document.body.classList.add('wl-open');
      document.getElementById('wl-btn')?.classList.add('on');
      document.querySelector(`.side-tabs [data-tab="${mode}"]`)?.click();
      if (mode !== 'watchlist') window.__wlMobExitEdit?.();
      sync();
    } else if (mode === 'chart') {
      document.body.classList.remove('wl-open');
      document.getElementById('wl-btn')?.classList.remove('on');
      window.__wlMobExitEdit?.();
      sync();
      window.dispatchEvent(new Event('resize'));
    }
  });
})();
