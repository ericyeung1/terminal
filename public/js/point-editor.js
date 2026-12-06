// Edit a drawing by the numbers (issue #6): the exact price and date/time of each of its points,
// and a label for lines and shapes. Opened by double-clicking a drawing or the pencil in its toolbar.
// The pure parts (which fields a drawing has, reading and writing the date/time box) are exported
// for the tests; chart-view.js applies the edits through the drawing layer.

import { t } from './i18n.js';
import { esc } from './util.js';
import {
  calcPositionMetrics,
  calcTargetPrice,
  calcTargetPriceByRr,
  formatMoney,
  formatPct,
  formatQty,
  formatRr,
  loadPositionDefaults,
  sanitizePositionSettings,
  savePositionDefaults,
} from './position-calc.js';

/** Drawings that can carry a label of their own (text and arrow symbols already have one). */
export const LABEL_TOOLS = new Set(['trend', 'ray', 'extended', 'arrow', 'channel', 'hline', 'hray', 'vline', 'rect']);

/**
 * Where a drawing's label sits unless the user picks a place (issue #18): 'left' | 'center' | 'right'
 * along it (on a vertical line: top / middle / bottom). A horizontal line's label sits at the right
 * edge, a ray's at its start, a rectangle's at its top-left corner, a line's above its middle.
 */
export function labelPosDefault(type) {
  switch (type) {
    case 'hline': return 'right';
    case 'hray': case 'vline': case 'rect': return 'left';
    default: return 'center';
  }
}

/**
 * The points a drawing's editor shows: [{ key, name, price, time }]. price / time say whether that
 * part of the point means anything for the drawing (a horizontal line has no time, a vertical line
 * no price; a position's stop shares the entry's time).
 */
export function editablePoints(d) {
  const P = (key, name, price = true, time = true) => ({ key, name, price, time });
  const n = (k) => t('draw.ed.point', { n: k });
  switch (d?.type) {
    case 'hline': return [P('p1', t('draw.ed.level'), true, false)];
    case 'vline': return [P('p1', t('draw.ed.time'), false, true)];
    case 'avwap': return [P('p1', t('draw.ed.anchor'), false, true)];
    case 'hray': case 'text': case 'arrowUp': case 'arrowDown': return [P('p1', n(1))];
    case 'long': case 'short':
      return [P('p1', t('draw.ed.entry')), P('p2', t('draw.ed.target')), P('p3', t('draw.ed.stop'), true, false)];
    case 'channel': return [P('p1', n(1)), P('p2', n(2)), P('p3', n(3))];
    case undefined: case null: return [];
    default: return [P('p1', n(1)), P('p2', n(2))];
  }
}

const pad = (v) => String(v).padStart(2, '0');

/**
 * A chart time (seconds; chart times are wall-clock times stored as UTC) for the date box: "2026-11-20"
 * on daily charts, "2026-11-20T14:35" (a datetime-local value) otherwise.
 */
export function timeToInput(time, daily) {
  const d = new Date(time * 1000);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return daily ? date : `${date}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** The date box's value back to a chart time, or null when it isn't a complete date (and time). */
export function inputToTime(value, daily) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(value || '').trim());
  if (!m || (!daily && m[4] == null) || +m[1] < 1900) return null; // year 0002: still being typed
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/**
 * A price typed by the user, or null when it isn't a number: "1234.5", "1,234.5", "1.234,5", "1234,5".
 * With both separators the last one is the decimal mark; with one kind only, it's the decimal mark
 * unless it groups thousands the way the UI language writes them (decimalComma: the language
 * writes 1,5) — so "1,234" is 1234 in English and 1.234 in German.
 */
export function parsePrice(text, decimalComma = false) {
  let s = String(text ?? '').trim().replace(/[\s  ']/g, '');
  if (!s) return null;
  const dot = s.lastIndexOf('.'), comma = s.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) s = dot > comma ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  else if (comma >= 0) s = !decimalComma && /^[-+]?\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (dot >= 0 && decimalComma && /^[-+]?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

/**
 * The changes for one edited field, as a patch for the drawing: { p1: {...} } and, for a position,
 * the stop's time follows the entry's (its handle sits at the entry).
 */
export function pointPatch(d, key, field, value) {
  const point = { ...d[key], [field]: value };
  const patch = { [key]: point };
  if ((d.type === 'long' || d.type === 'short') && key === 'p1' && field === 'time' && d.p3) patch.p3 = { ...d.p3, time: value };
  return patch;
}

// --- the panel ----------------------------------------------------------------------------------

const panel = { el: null, id: null, d: null, opts: null, saveTimer: null, internal: false };

const isPositionDrawing = (d) => d?.type === 'long' || d?.type === 'short';

function emitChange(patch) {
  if (!panel.opts?.onChange) return;
  panel.internal = true;
  try {
    panel.opts.onChange(patch);
  } finally {
    panel.internal = false;
  }
}

/** A price for the price box: rounded to the symbol's decimals, with the language's decimal mark. */
function fmtPrice(v, opts) {
  if (!Number.isFinite(v)) return '';
  const s = String(+v.toFixed(Math.min(10, Math.max(0, opts.precision ?? 2))));
  return opts.decimalComma ? s.replace('.', ',') : s;
}

function fmtNum(v, opts, maxDecimals = 2) {
  if (!Number.isFinite(v)) return '';
  const s = String(+v.toFixed(maxDecimals));
  return opts.decimalComma ? s.replace('.', ',') : s;
}

function positionConfig(d) {
  return sanitizePositionSettings(d?.pos, loadPositionDefaults());
}

function positionMetricsOf(d, cfg) {
  const entry = d.p1?.price;
  const target = d.p2?.price;
  const stop = d.p3 ? d.p3.price : entry - (target - entry);
  return calcPositionMetrics({
    side: d.type,
    entry,
    target,
    stop,
    accountSize: cfg.accountSize,
    riskPct: cfg.riskPct,
  });
}

function updatePositionSummary() {
  if (!panel.el || !panel.d || !isPositionDrawing(panel.d)) return;
  const cfg = positionConfig(panel.d);
  const m = positionMetricsOf(panel.d, cfg);
  const set = (stat, text) => {
    const node = panel.el.querySelector(`[data-pe-stat="${stat}"]`);
    if (node) node.textContent = text;
  };
  set('riskUsd', m.riskAmount > 0 ? formatMoney(-m.riskAmount, { signed: true }) : '—');
  set('qty', m.valid ? formatQty(m.qty) : '—');
  set('posVal', m.valid ? `Val ${formatMoney(m.positionValue)}` : 'Set stop & risk');
  set('tpProfit', m.valid ? formatMoney(m.tpProfit, { signed: true }) : '—');
  set('tpPct', `${formatRr(m.signedRr)} (${formatPct(m.tpPct)})`);
  set('slLoss', m.valid ? formatMoney(m.slLoss, { signed: true }) : '—');
  set('slPct', formatPct(m.slPct));
  set('rr', m.rr > 0 ? `1 : ${m.rr.toFixed(2)}` : '—');
}

function positionSectionHtml(d, opts) {
  const cfg = positionConfig(d);
  const m = positionMetricsOf(d, cfg);
  const isRr = cfg.tpMode !== 'pct';
  const tpVal = isRr ? cfg.tpRr : cfg.tpPct;
  return `
    <div class="pe-pos-box">
      <div class="pop-section">Position Sizing</div>
      <label class="pe-field"><span>Account ($)</span>
        <input type="text" inputmode="decimal" data-pe="pos-account" value="${esc(fmtNum(cfg.accountSize, opts, 2))}" aria-label="Account size"></label>
      <label class="pe-field"><span>Risk (%)</span>
        <div class="pe-inline-group">
          <input type="text" inputmode="decimal" data-pe="pos-risk" value="${esc(fmtNum(cfg.riskPct, opts, 2))}" aria-label="Risk percent">
          <span class="pe-inline-hint" data-pe-stat="riskUsd">${esc(m.riskAmount > 0 ? formatMoney(-m.riskAmount, { signed: true }) : '—')}</span>
        </div>
      </label>
      <div class="pe-field">
        <span data-pe-tp-label>${isRr ? 'Default TP (R)' : 'Default TP (%)'}</span>
        <div class="pe-inline-group">
          <input type="text" inputmode="decimal" data-pe="pos-tp" value="${esc(fmtNum(tpVal, opts, 2))}" aria-label="${isRr ? 'Default take profit R:R' : 'Default take profit percent'}">
          <div class="pe-seg" role="group" aria-label="Take profit unit">
            <button type="button" class="pe-seg-btn${isRr ? ' on' : ''}" data-pe-tpmode="rr" aria-pressed="${isRr}">R:R</button>
            <button type="button" class="pe-seg-btn${!isRr ? ' on' : ''}" data-pe-tpmode="pct" aria-pressed="${!isRr}">%</button>
          </div>
          <button type="button" class="pe-mini-btn" data-pe="apply-tp" title="Apply Default TP to Target price">Apply</button>
        </div>
      </div>
      <div class="pe-pos-summary" aria-live="polite">
        <div class="pe-pos-stat">
          <span class="pe-stat-lbl">Suggested Size</span>
          <strong data-pe-stat="qty">${esc(m.valid ? formatQty(m.qty) : '—')}</strong>
          <small data-pe-stat="posVal">${esc(m.valid ? `Val ${formatMoney(m.positionValue)}` : 'Set stop & risk')}</small>
        </div>
        <div class="pe-pos-stat">
          <span class="pe-stat-lbl">TP Profit</span>
          <strong class="up" data-pe-stat="tpProfit">${esc(m.valid ? formatMoney(m.tpProfit, { signed: true }) : '—')}</strong>
          <small data-pe-stat="tpPct">${esc(`${formatRr(m.signedRr)} (${formatPct(m.tpPct)})`)}</small>
        </div>
        <div class="pe-pos-stat">
          <span class="pe-stat-lbl">Max Risk (SL)</span>
          <strong class="down" data-pe-stat="slLoss">${esc(m.valid ? formatMoney(m.slLoss, { signed: true }) : '—')}</strong>
          <small data-pe-stat="slPct">${esc(formatPct(m.slPct))}</small>
        </div>
        <div class="pe-pos-stat">
          <span class="pe-stat-lbl">Risk / Reward</span>
          <strong data-pe-stat="rr">${esc(m.rr > 0 ? `1 : ${m.rr.toFixed(2)}` : '—')}</strong>
          <small>R:R Ratio</small>
        </div>
      </div>
    </div>`;
}

function render() {
  const { d, opts } = panel;
  const daily = opts.daily;
  const isPos = isPositionDrawing(d);
  panel.el.classList.toggle('pe-is-pos', isPos);
  const fmt = (v) => fmtPrice(v, opts);
  const posHtml = isPos ? positionSectionHtml(d, opts) : '';
  const rows = editablePoints(d).map((p) => `
    <div class="pe-point" data-key="${p.key}">
      <div class="pop-section">${esc(p.name)}</div>
      ${p.price ? `<label class="pe-field"><span>${esc(t('draw.ed.price'))}</span>
        <input type="text" inputmode="decimal" data-pe="price" value="${esc(fmt(d[p.key]?.price))}" aria-label="${esc(`${p.name}: ${t('draw.ed.price')}`)}"></label>` : ''}
      ${p.time ? `<label class="pe-field"><span>${esc(t(daily ? 'draw.ed.date' : 'draw.ed.dateTime'))}</span>
        <input type="${daily ? 'date' : 'datetime-local'}" data-pe="time" value="${esc(timeToInput(d[p.key]?.time ?? 0, daily))}" aria-label="${esc(`${p.name}: ${t(daily ? 'draw.ed.date' : 'draw.ed.dateTime')}`)}"></label>` : ''}
    </div>`).join('');
  const vertical = d.type === 'vline';
  const pos = ['left', 'center', 'right'].includes(d.labelPos) ? d.labelPos : labelPosDefault(d.type);
  const posNames = vertical ? { left: 'draw.ed.posTop', center: 'draw.ed.posMiddle', right: 'draw.ed.posBottom' }
    : { left: 'draw.ed.posLeft', center: 'draw.ed.posCenter', right: 'draw.ed.posRight' };
  const label = LABEL_TOOLS.has(d.type) ? `
    <div class="pop-section"></div>
    <label class="pe-field pe-label"><span>${esc(t('draw.ed.label'))}</span>
      <input type="text" maxlength="60" data-pe="label" value="${esc(d.label || '')}" placeholder="${esc(t('draw.ed.labelPh'))}"></label>
    <label class="pe-field"><span>${esc(t('draw.ed.labelPos'))}</span>
      <select data-pe="labelPos">${Object.entries(posNames).map(([v, k]) => `<option value="${v}"${v === pos ? ' selected' : ''}>${esc(t(k))}</option>`).join('')}</select></label>` : '';
  const saveDefaultBtn = isPos
    ? '<button type="button" class="btn-ghost pe-save-defaults" data-pe="save-defaults">Save as default</button>'
    : '';
  panel.el.innerHTML = `<div class="pop-title">${esc(opts.title)}</div>${posHtml}${rows}${label}
    <div class="pop-actions">${saveDefaultBtn}<button type="button" class="btn-primary" data-pe="done">${esc(t('common.done'))}</button></div>`;
}

function readPosInputs() {
  const cur = positionConfig(panel.d);
  if (!panel.el || !panel.opts) return cur;
  const read = (attr, fb, max = Infinity) => {
    const inp = panel.el.querySelector(`input[data-pe="${attr}"]`);
    if (!inp) return fb;
    const parsed = parsePrice(inp.value, panel.opts.decimalComma);
    return parsed != null && parsed >= 0 && parsed <= max ? parsed : fb;
  };
  const isRr = cur.tpMode !== 'pct';
  const tpVal = read('pos-tp', isRr ? cur.tpRr : cur.tpPct);
  return sanitizePositionSettings({
    accountSize: read('pos-account', cur.accountSize),
    riskPct: read('pos-risk', cur.riskPct, 100),
    tpMode: cur.tpMode,
    tpRr: isRr ? tpVal : cur.tpRr,
    tpPct: isRr ? cur.tpPct : tpVal,
  }, cur);
}

function applyDefaultTpToTarget(tpValOverride) {
  if (!panel.d || !panel.opts || !isPositionDrawing(panel.d)) return;
  const cur = readPosInputs();
  const isRr = cur.tpMode !== 'pct';
  const val = tpValOverride != null ? tpValOverride : (isRr ? cur.tpRr : cur.tpPct);
  const nextPos = sanitizePositionSettings({
    ...cur,
    [isRr ? 'tpRr' : 'tpPct']: val,
  }, cur);
  const entry = panel.d.p1?.price;
  const stop = panel.d.p3 ? panel.d.p3.price : entry - (panel.d.p2?.price - entry);
  const targetPrice = isRr
    ? calcTargetPriceByRr(entry, stop, nextPos.tpRr, panel.d.type)
    : calcTargetPrice(entry, nextPos.tpPct, panel.d.type);
  if (targetPrice == null) return;
  const patch = { pos: nextPos, p2: { ...panel.d.p2, price: targetPrice } };
  emitChange(patch);
  const targetInput = panel.el?.querySelector('.pe-point[data-key="p2"] input[data-pe="price"]');
  if (targetInput && document.activeElement !== targetInput) {
    targetInput.value = fmtPrice(targetPrice, panel.opts);
  }
  updatePositionSummary();
}

function ensurePanel() {
  if (panel.el) return;
  const el = document.createElement('div');
  el.className = 'popover point-editor';
  el.hidden = true;
  document.body.append(el);
  panel.el = el;

  const commitPosField = (input, { applyTp = false, restore = true } = {}) => {
    const what = input.dataset.pe;
    if (!panel.d || !panel.opts || !isPositionDrawing(panel.d)) return;
    const cur = positionConfig(panel.d);
    const key = what === 'pos-account' ? 'accountSize'
      : what === 'pos-risk' ? 'riskPct'
      : what === 'pos-tp' ? (cur.tpMode === 'pct' ? 'tpPct' : 'tpRr')
      : null;
    if (!key) return;
    const parsed = parsePrice(input.value, panel.opts.decimalComma);
    if (parsed == null || parsed < 0 || (key === 'riskPct' && parsed > 100)) {
      if (restore) input.value = fmtNum(cur[key], panel.opts, 2);
      return;
    }
    const nextPos = sanitizePositionSettings({ ...cur, [key]: parsed }, cur);
    if (applyTp && what === 'pos-tp' && parsed > 0) {
      applyDefaultTpToTarget(parsed);
      return;
    }
    emitChange({ pos: nextPos });
    updatePositionSummary();
  };

  // A field is applied when it's left or Enter is pressed (text boxes report that as "change"), and
  // a date as soon as it's a whole date: picked from the calendar, or typed (a date box reports
  // "change" after every part, with a year of 0002 on the way to 2026: those are skipped). A value
  // that doesn't parse goes back to the drawing's when the box is left.
  const commit = (input, restore = true) => {
    const what = input.dataset.pe;
    if (!panel.d || !panel.opts || !what) return;
    if (what === 'pos-account' || what === 'pos-risk' || what === 'pos-tp') {
      commitPosField(input, { applyTp: what === 'pos-tp', restore });
      return;
    }
    if (what === 'label') { emitChange({ label: input.value.trim() || undefined }); return; }
    if (what === 'labelPos') { emitChange({ labelPos: input.value === labelPosDefault(panel.d.type) ? undefined : input.value }); return; }
    const key = input.closest('.pe-point')?.dataset.key;
    if (!key) return;
    const value = what === 'price' ? parsePrice(input.value, panel.opts.decimalComma) : inputToTime(input.value, panel.opts.daily);
    const old = panel.d[key]?.[what];
    if (value == null) { // back to the drawing's value, in place (rebuilding the panel would lose the focus)
      if (restore) input.value = what === 'price' ? fmtPrice(old, panel.opts) : timeToInput(old ?? 0, panel.opts.daily);
      return;
    }
    if (value !== old) {
      emitChange(pointPatch(panel.d, key, what, value));
      updatePositionSummary();
    }
  };
  el.addEventListener('input', (e) => {
    const what = e.target.dataset?.pe;
    if (what === 'pos-account' || what === 'pos-risk' || what === 'pos-tp') {
      commitPosField(e.target, { applyTp: false, restore: false });
    }
  });
  el.addEventListener('change', (e) => commit(e.target, e.target.dataset.pe !== 'time'));
  el.addEventListener('focusout', (e) => { if (e.target.dataset?.pe === 'time') commit(e.target); });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-pe="done"]')) { closePointEditor(); return; }
    const modeBtn = e.target.closest('[data-pe-tpmode]');
    if (modeBtn && panel.d && isPositionDrawing(panel.d)) {
      const nextMode = modeBtn.dataset.peTpmode === 'pct' ? 'pct' : 'rr';
      const cur = readPosInputs();
      if (cur.tpMode !== nextMode) {
        const nextPos = sanitizePositionSettings({ ...cur, tpMode: nextMode }, cur);
        emitChange({ pos: nextPos });
        const lbl = el.querySelector('[data-pe-tp-label]');
        if (lbl) lbl.textContent = nextMode === 'rr' ? 'Default TP (R)' : 'Default TP (%)';
        const tpInput = el.querySelector('input[data-pe="pos-tp"]');
        if (tpInput) {
          tpInput.value = fmtNum(nextMode === 'rr' ? nextPos.tpRr : nextPos.tpPct, panel.opts, 2);
          tpInput.setAttribute('aria-label', nextMode === 'rr' ? 'Default take profit R:R' : 'Default take profit percent');
        }
        el.querySelectorAll('[data-pe-tpmode]').forEach((b) => {
          const on = b.dataset.peTpmode === nextMode;
          b.classList.toggle('on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      }
      return;
    }
    if (e.target.closest('[data-pe="apply-tp"]')) {
      const tpInput = el.querySelector('input[data-pe="pos-tp"]');
      const parsed = tpInput ? parsePrice(tpInput.value, panel.opts?.decimalComma) : null;
      applyDefaultTpToTarget(parsed != null && parsed > 0 ? parsed : undefined);
      return;
    }
    const saveBtn = e.target.closest('[data-pe="save-defaults"]');
    if (saveBtn && panel.d && isPositionDrawing(panel.d)) {
      const cfg = readPosInputs();
      savePositionDefaults(cfg);
      emitChange({ pos: cfg });
      updatePositionSummary();
      saveBtn.textContent = 'Saved ✓';
      saveBtn.classList.add('saved');
      clearTimeout(panel.saveTimer);
      panel.saveTimer = setTimeout(() => {
        if (saveBtn.isConnected) {
          saveBtn.textContent = 'Save as default';
          saveBtn.classList.remove('saved');
        }
      }, 1500);
    }
  });
  // Typing here must not reach the chart's shortcuts (Delete would remove the drawing).
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closePointEditor();
    else if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur();
  });
  document.addEventListener('mousedown', (e) => {
    if (!el.hidden && !el.contains(e.target) && !e.target.closest('[data-db="edit"], [data-db="pos"]')) closePointEditor();
  });
}

/**
 * Opens the editor for drawing d near `anchor` (an element, or { x, y } on screen).
 * opts: { title, daily, precision, decimalComma, onChange(patch) }.
 */
export function openPointEditor(anchor, d, opts) {
  ensurePanel();
  panel.id = d.id;
  panel.d = d;
  panel.opts = opts;
  render();
  const { el } = panel;
  el.hidden = false;
  const r = anchor?.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor?.x ?? 100, bottom: anchor?.y ?? 100 };
  el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 12))}px`;
  el.style.top = `${Math.max(8, Math.min(r.bottom + 6, window.innerHeight - el.offsetHeight - 12))}px`;
  el.querySelector('input')?.focus();
}

/** The drawing changed (dragged, or an edit applied): show its values again, unless a field is being typed in. */
export function refreshPointEditor(d) {
  if (!panel.el || panel.el.hidden || panel.id !== d?.id) return;
  panel.d = d;
  if (panel.internal || panel.el.contains(document.activeElement)) {
    updatePositionSummary();
    return;
  }
  render();
}

export function closePointEditor() {
  if (panel.el) panel.el.hidden = true;
  clearTimeout(panel.saveTimer);
  panel.saveTimer = null;
  panel.id = null;
  panel.d = null;
  panel.opts = null;
}

/** Id of the drawing the editor is open for, or null. */
export const pointEditorId = () => (panel.el && !panel.el.hidden ? panel.id : null);
