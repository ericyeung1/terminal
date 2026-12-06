
const _WL_COL_KEY = 'wickline.wlCols';
const _WL_WIDTH_KEY = 'wickline.wlWidth';
function _getWlCols() {
  try {
    const s = JSON.parse(localStorage.getItem(_WL_COL_KEY) || 'null');
    if (s && typeof s === 'object') return { last: true, chg: true, ext: true, extChg: true, vol: true, ...s };
  } catch {}
  return { last: true, chg: true, ext: true, extChg: true, vol: true };
}
function _applyWlCols(cols) {
  let st = document.getElementById('wl-dyn-cols');
  if (!st) { st = document.createElement('style'); st.id = 'wl-dyn-cols'; document.head.appendChild(st); }
  const tracks = ['minmax(0, 1.35fr)'];
  if (cols.last) tracks.push('minmax(0, 1fr)');
  if (cols.chg) tracks.push('minmax(0, 0.95fr)');
  if (cols.ext) tracks.push('minmax(0, 1fr)');
  if (cols.extChg) tracks.push('minmax(0, 0.95fr)');
  if (cols.vol) tracks.push('minmax(0, 0.95fr)');
  const minW = 0;
  st.textContent = `
    .wl-hdr, .wl-row { grid-template-columns: ${tracks.join(' ')} !important; min-width: 0 !important; }
    ${cols.last ? '' : '.wl-h-last, .wl-row .wl-price { display:none !important; }'}
    ${cols.chg ? '' : '.wl-h-chg, .wl-row .wl-chg { display:none !important; }'}
    ${cols.ext ? '' : '.wl-h-ext, .wl-row .wl-ext { display:none !important; }'}
    ${cols.extChg ? '' : '.wl-h-extchg, .wl-row .wl-ext-chg { display:none !important; }'}
    ${cols.vol ? '' : '.wl-h-vol, .wl-row .wl-vol { display:none !important; }'}
  `;
}
function _initWlSidebarResize(listEl) {
  if (window.__wlResizeBound) return;
  const side = document.getElementById('watchlist') || listEl.closest('aside');
  if (!side) return;
  window.__wlResizeBound = true;
  const saved = Number(localStorage.getItem(_WL_WIDTH_KEY) || 0);
  if (saved >= 220 && saved <= 580) { side.style.width = saved + 'px'; side.style.minWidth = saved + 'px'; side.style.maxWidth = saved + 'px'; document.documentElement.style.setProperty('--side-w', saved + 'px'); }
  side.style.position = side.style.position || 'relative';
  const handle = document.createElement('div');
  handle.title = 'Drag to resize Watchlist';
  handle.style.display = 'none'; // superseded by .wl-splitter (--wl-w grid resize)
  handle.addEventListener('mouseenter', () => { handle.style.background = 'rgba(59,130,246,0.45)'; });
  handle.addEventListener('mouseleave', () => { handle.style.background = 'transparent'; });
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side.getBoundingClientRect().width;
    const onMove = (ev) => {
      const next = Math.max(220, Math.min(580, Math.round(startW + (startX - ev.clientX))));
      side.style.width = next + 'px';
      side.style.minWidth = next + 'px';
      side.style.maxWidth = next + 'px';
      document.documentElement.style.setProperty('--side-w', next + 'px');
      localStorage.setItem(_WL_WIDTH_KEY, String(next));
      window.dispatchEvent(new Event('resize'));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  side.appendChild(handle);
}
function _openWlColPicker(btn) {
  document.querySelectorAll('.wl-col-pop').forEach((n) => n.remove());
  const cols = _getWlCols();
  const pop = document.createElement('div');
  pop.className = 'wl-col-pop';
  pop.style.cssText = 'position:fixed;z-index:99999;background:#161b22;color:#e6edf3;border:1px solid rgba(255,255,255,0.16);border-radius:8px;padding:8px 10px;box-shadow:0 10px 28px rgba(0,0,0,0.55);font-size:12px;min-width:150px;';
  const defs = [['last','Last (RTH)'], ['chg','Chg %'], ['ext','Ext Price'], ['extChg','Ext %'], ['vol','Volume']];
  pop.innerHTML = '<div style="font-weight:600;margin-bottom:6px;color:#94a3b8;font-size:11.5px;">Watchlist Columns</div>' +
    defs.map(([k, lbl]) => `<label style="display:flex;align-items:center;gap:7px;padding:3px 0;cursor:pointer;"><input type="checkbox" data-col="${k}" ${cols[k] ? 'checked' : ''}><span>${lbl}</span></label>`).join('');
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  pop.style.top = (r.bottom + 4) + 'px';
  pop.style.left = Math.max(8, Math.min(r.left - 110, window.innerWidth - 170)) + 'px';
  pop.addEventListener('change', (ev) => {
    const k = ev.target?.dataset?.col;
    if (!k) return;
    cols[k] = !!ev.target.checked;
    localStorage.setItem(_WL_COL_KEY, JSON.stringify(cols));
    _applyWlCols(cols);
  });
  const close = (ev) => { if (!pop.contains(ev.target) && ev.target !== btn) { pop.remove(); window.removeEventListener('mousedown', close, true); } };
  setTimeout(() => window.addEventListener('mousedown', close, true), 0);
}
if (typeof document !== 'undefined') _applyWlCols(_getWlCols());


if (typeof document !== 'undefined' && !document.getElementById('wl-tv-cols-style')) {
  const st = document.createElement('style');
  st.id = 'wl-tv-cols-style';
  st.textContent = `
    .wl-cols { display:none !important; }
    #wl-list, .wl-list { overflow-x:hidden !important; }
    .wl-hdr, .wl-row {
      display:grid !important;
      grid-template-columns: minmax(54px, 1fr) 46px 44px 46px 42px 44px !important;
      align-items:center;
      gap:2px !important;
    min-width: 0 !important;
    padding:3px 6px !important;
      position:relative;
    }
    .wl-hdr {
      font-size:10.5px;
      color:rgba(230,237,243,0.55);
      border-bottom:1px solid rgba(255,255,255,0.08);
      position:sticky;
      top:0;
      background:var(--panel, #0d1117);
      z-index:3;
      user-select:none;
    }
    .wl-hdr span:not(:first-child),
    .wl-row .wl-price, .wl-row .wl-chg, .wl-row .wl-ext, .wl-row .wl-ext-chg, .wl-row .wl-vol {
      text-align:right;
      font-variant-numeric:tabular-nums;
      font-size:11.5px;
      white-space:nowrap;
    }
    .wl-row .wl-sym { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .wl-row .wl-grip { display:none !important; }
    .wl-row .wl-del, .wl-row .wl-star { position:absolute; right:4px; top:50%; transform:translateY(-50%); background:#161b22; z-index:2; }
    .wl-row .wl-ext { color:#cbd5e1; }
    .wl-row .wl-ext-chg.up { color:#26a69a; }
    .wl-row .wl-ext-chg.down { color:#ef5350; }
    .wl-row .wl-vol { color:rgba(230,237,243,0.65); }
  `;
  document.head.appendChild(st);
}
function _fmtWlVol(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
}

// A live-updating list of symbols with last price and change (used by the watchlist and Markets).
// The watchlist's version also has sections (named groups that collapse) and drag-to-reorder.

import { QuoteStream, displayTicker, sourceName } from './datafeed.js';
import { esc, formatNumber, smartDecimals, fixed } from './util.js';
import { t } from './i18n.js';

const ICON_STAR = '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" fill="currentColor"/></svg>';
const ICON_ARROW = '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const DRAG_START = 5; // pixels the pointer moves before a press becomes a drag

export class QuoteList {
  /**
   * opts: onSelect(full), onRemove(full) → shows ×, onStar(full) + isStarred(full) → shows ☆,
   *       empty: text when the list is empty,
   *       onMove(from, to): rows can be dragged; the entry at index `from` goes before the one at `to`,
   *       sections: { onToggle(name), onRename(name, newName), onRemove(name) } for section rows.
   */
  constructor(el, opts) {
    this.el = el;
    this.opts = opts;
    this.items = [];
    this.active = null;
    this.quotes = new Map();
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
      if (cfg) { e.stopPropagation(); _openWlColPicker(cfg); return; }
      if (this.dragged) return; // the click that ends a drag
      const sec = e.target.closest('.wl-sec');
      if (sec) {
        if (e.target.closest('input')) return;
        if (e.target.closest('.wl-sec-del')) this.opts.sections?.onRemove(sec.dataset.sec);
        else this.opts.sections?.onToggle(sec.dataset.sec);
        return;
      }
      const row = e.target.closest('.wl-row');
      if (!row) return;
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
    el.addEventListener('dblclick', (e) => {
      const name = e.target.closest('.wl-sec-name');
      if (name) this.editSection(name.closest('.wl-sec').dataset.sec);
    });
    if (opts.onMove) this.enableDrag();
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
      b.style.cssText = 'font-size:11.5px;font-weight:600;color:#f59e0b;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.35);border-radius:4px;padding:3px 8px;margin:4px 6px;display:flex;justify-content:space-between;align-items:center;';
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
          this.onQuote(full, { price: q.price, change: q.change, extPrice: q.extPrice ?? null, extChange: q.extChange ?? null, volume: q.volume ?? null });
        }
      }
    } catch {}
  }


  setActive(full) {
    this.active = full;
    this.el.querySelectorAll('.wl-row').forEach((r) => r.classList.toggle('active', r.dataset.sym === full));
  }

  render() {
    const { onRemove, onStar } = this.opts;
    const scroll = this.el.scrollTop;
    let hidden = false; // inside a collapsed section
    const hdr = this.items.length ? '<div class="wl-hdr"><span class="wl-h-sym" style="display:flex;align-items:center;gap:4px;">Symbol <button type="button" class="wl-col-cfg" title="Customize columns" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:12px;padding:0 2px;line-height:1;">⚙</button></span><span class="wl-h-num wl-h-last">Last</span><span class="wl-h-num wl-h-chg">Chg%</span><span class="wl-h-num wl-h-ext">Ext</span><span class="wl-h-num wl-h-extchg">Ext%</span><span class="wl-h-num wl-h-vol">Vol</span></div>' : '';
    this.el.innerHTML = hdr + this.items.map((it, i) => {
      if (it.section != null) {
        hidden = !!it.collapsed;
        return `<div class="wl-sec${it.collapsed ? ' closed' : ''}" data-i="${i}" data-sec="${esc(it.section)}">
          <button class="wl-sec-toggle" title="${esc(t('wl.collapse'))}" aria-label="${esc(t('wl.collapse'))}" aria-expanded="${!it.collapsed}">${ICON_ARROW}</button>
          <span class="wl-sec-name" title="${esc(t('wl.renameHint'))}">${esc(it.section)}</span>
          <button class="wl-sec-del" title="${esc(t('wl.deleteSection'))}" aria-label="${esc(t('wl.deleteSection'))}">×</button>
        </div>`;
      }
      return `
      <div class="wl-row${it.full === this.active ? ' active' : ''}" data-i="${i}" data-sym="${esc(it.full)}" title="${esc(it.name || '')}"${hidden ? ' hidden' : ''}>
        ${this.opts.onMove ? '<span class="wl-grip" aria-hidden="true"></span>' : ''}
        <span class="wl-sym"><b>${esc(displayTicker(it.full))}</b><small>${esc(it.name || sourceName(it.full))}</small></span>
        <span class="wl-price">—</span>
        <span class="wl-chg">—</span>
        <span class="wl-ext">—</span>
        <span class="wl-ext-chg">—</span>
        <span class="wl-vol">—</span>
        ${onRemove ? `<button class="wl-del" title="${t('common.remove')}" aria-label="${t('common.remove')}">×</button>` : ''}
        ${onStar ? `<button class="wl-star" title="${t('mk.watchToggleTitle')}" aria-label="${t('mk.watchToggleAria')}">${ICON_STAR}</button>` : ''}
      </div>`;
    }).join('') || `<div class="wl-empty">${esc(this.opts.empty || t('mk.nothingHere'))}</div>`;
    this.el.scrollTop = scroll;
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
      e.stopPropagation(); // typing a name mustn't trigger the chart's shortcuts
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  // --- drag to reorder ---------------------------------------------------------
  // Mouse: press a row (or a section's header) and move. Touch: the grip at the row's left edge,
  // so a finger can still scroll the list.
  enableDrag() {
    const el = this.el;
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input')) return;
      const row = e.target.closest('.wl-row, .wl-sec');
      if (!row || (e.pointerType === 'touch' && !e.target.closest('.wl-grip'))) return;
      drag = { row, id: e.pointerId, y: e.clientY, on: false, to: null };
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.on) {
        if (Math.abs(e.clientY - drag.y) < DRAG_START) return;
        drag.on = true;
        try { el.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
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
      this.dragged = true; // swallow the click that follows
      setTimeout(() => { this.dragged = false; }, 0);
      if (e.type === 'pointerup' && d.to != null) this.opts.onMove(Number(d.row.dataset.i), d.to);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  /**
   * Where a drop at height y goes: the index of the visible row below the pointer's half-way mark.
   * A section only lands between sections (or at the end), so the line shows where it really goes.
   */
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
    this.dropLine.style.top = `${Math.max(0, y)}px`; // at the very top, keep it inside the list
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
    const price = row.querySelector('.wl-price');
    const chg = row.querySelector('.wl-chg');
    price.textContent = formatNumber(q.price, q.precision ?? smartDecimals(q.price));
    if (q.change == null || !Number.isFinite(q.change)) {
      chg.textContent = '—';
      chg.className = 'wl-chg';
    } else {
      chg.textContent = `${q.change >= 0 ? '+' : ''}${fixed(q.change, 2)}%`;
      chg.className = `wl-chg ${q.change >= 0 ? 'up' : 'down'}`;
    }
    const extEl = row.querySelector('.wl-ext');
    const extChgEl = row.querySelector('.wl-ext-chg');
    const volEl = row.querySelector('.wl-vol');
    if (extEl) extEl.textContent = Number.isFinite(q.extPrice) ? formatNumber(q.extPrice, q.precision ?? smartDecimals(q.extPrice)) : '—';
    if (extChgEl) {
      if (Number.isFinite(q.extChange)) {
        extChgEl.textContent = `${q.extChange >= 0 ? '+' : ''}${fixed(q.extChange, 2)}%`;
        extChgEl.className = `wl-ext-chg ${q.extChange >= 0 ? 'up' : 'down'}`;
      } else {
        extChgEl.textContent = '—';
        extChgEl.className = 'wl-ext-chg';
      }
    }
    if (volEl) volEl.textContent = _fmtWlVol(q.volume);
    if (!document.hidden && (flash || (extFlash && extEl))) {
      const now = performance.now();
      if (now - (Number(row.dataset.lastFlash) || 0) >= 400) {
        row.dataset.lastFlash = String(now);
        if (flash) {
          price.classList.remove('flash-up', 'flash-down');
          void price.offsetWidth;
          price.classList.add(flash === 'up' ? 'flash-up' : 'flash-down');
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

// Left-edge Watchlist resize handle (expands left into chart, persists width)
(() => {
  const wl = document.querySelector('.watchlist');
  if (!wl || wl.querySelector('.wl-splitter')) return;
  wl.style.width = '';
  wl.style.minWidth = '';
  wl.style.maxWidth = '';
  if (!localStorage.getItem('wl.width.v3')) { localStorage.removeItem('wl.width'); localStorage.setItem('wl.width.v3', '1'); }
  if (!localStorage.getItem('wl.width.tv')) { localStorage.removeItem('wl.width'); localStorage.setItem('wl.width.tv', '1'); }
  const saved = Number(localStorage.getItem('wl.width'));
  if (Number.isFinite(saved) && saved >= 200 && saved <= 640) {
    document.documentElement.style.setProperty('--wl-w', saved + 'px');
  }
  const handle = document.createElement('div');
  handle.className = 'wl-splitter';
  handle.title = 'Drag left or right to resize Watchlist; double-click to auto-fit';
  wl.prepend(handle);

  const _autoFitWl = () => {
    const nodes = Array.from(wl.querySelectorAll('.wl-hdr, .wl-row'))
      .filter((n) => n.offsetParent !== null);
    let needed = 0;
    for (const node of nodes) {
      needed = Math.max(needed, node.scrollWidth || 0);
    }
    const next = Math.max(200, Math.min(640, Math.round(needed + 18)));
    document.documentElement.style.setProperty('--wl-w', next + 'px');
    localStorage.setItem('wl.width', String(next));
    window.dispatchEvent(new Event('resize'));
  };
  handle.addEventListener('dblclick', (e) => {
    e.preventDefault();
    _autoFitWl();
  });
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = wl.getBoundingClientRect().width;
    const onMove = (ev) => {
      const next = Math.max(200, Math.min(640, Math.round(startW + (startX - ev.clientX))));
      document.documentElement.style.setProperty('--wl-w', next + 'px');
      localStorage.setItem('wl.width', String(next));
      window.dispatchEvent(new Event('resize'));
    };
    const onUp = () => {
      handle.classList.remove('dragging');
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
})();

// Mobile bottom navigation & Watchlist landing page
(() => {
  if (typeof document === 'undefined' || document.querySelector('.mob-nav')) return;
  const nav = document.createElement('nav');
  nav.className = 'mob-nav';
  nav.setAttribute('aria-label', 'Mobile navigation');
  nav.innerHTML = `
    <button type="button" data-mob="wl" class="on">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 4h14v16l-7-4-7 4V4z"/></svg>
      <span>Watchlist</span>
    </button>
    <button type="button" data-mob="chart">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 18V6m0 12h16M7 14l4-4 3 3 5-6"/></svg>
      <span>Chart</span>
    </button>
    <button type="button" data-mob="search">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
      <span>Search</span>
    </button>
  `;
  document.body.appendChild(nav);

  const sync = () => {
    const wlOpen = document.body.classList.contains('wl-open');
    nav.querySelector('[data-mob="wl"]')?.classList.toggle('on', wlOpen);
    nav.querySelector('[data-mob="chart"]')?.classList.toggle('on', !wlOpen);
  };
  window.__wlMobNavSync = sync;

  if (window.innerWidth <= 640 && !/(^|[#&])s=/.test(location.hash)) {
    document.body.classList.add('wl-open');
    document.getElementById('wl-btn')?.classList.add('on');
  }
  sync();

  nav.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mob]');
    if (!btn) return;
    const mode = btn.dataset.mob;
    if (mode === 'wl') {
      document.body.classList.add('wl-open');
      document.getElementById('wl-btn')?.classList.add('on');
      sync();
    } else if (mode === 'chart') {
      document.body.classList.remove('wl-open');
      document.getElementById('wl-btn')?.classList.remove('on');
      sync();
      window.dispatchEvent(new Event('resize'));
    } else if (mode === 'search') {
      document.getElementById('symbol-btn')?.click();
    }
  });
})();
