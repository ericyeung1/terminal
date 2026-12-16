// Trade Journal & Monthly P&L Calendar: persistent journal of paper, replay, and manual trades
// with setup/emotion tags, R-multiple & expectancy analytics, optional chart snapshots, and a
// clickable monthly P&L heatmap calendar.

import { $, esc, store, uid, fixed } from './util.js';
import { displayTicker } from './datafeed.js';
import { locale } from './i18n.js';

export const JOURNAL_SETUPS = [
  'Breakout',
  'Pullback',
  'Trend Follow',
  'Mean Reversion',
  'Squeeze',
  'Earnings / News',
  'Scalp',
  'Other',
];

export const JOURNAL_EMOTIONS = [
  'Disciplined',
  'Confident',
  'FOMO',
  'Hesitant',
  'Impatient',
  'Revenge',
  'Overconfident',
];

const MAX_SNAPSHOT_CHARS = 650_000;
const SNAPSHOT_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function sanitizeSnapshotDataUrl(url) {
  if (typeof url !== 'string' || !url.length || url.length > MAX_SNAPSHOT_CHARS) return '';
  return SNAPSHOT_RE.test(url) ? url : '';
}

function dateKeyFromSec(sec) {
  const d = new Date((Number.isFinite(sec) ? sec : Date.now() / 1000) * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function normalizeJournalEntry(raw = {}) {
  const exitTime = Number.isFinite(Number(raw.exitTime)) ? Number(raw.exitTime) : Math.floor(Date.now() / 1000);
  const entry = Number(raw.entry);
  const exit = Number(raw.exit);
  const qty = Number(raw.qty);
  const side = raw.side === 'short' ? 'short' : 'long';
  let pnl = Number(raw.pnl);
  if (!Number.isFinite(pnl) && Number.isFinite(entry) && Number.isFinite(exit) && Number.isFinite(qty)) {
    pnl = (exit - entry) * qty * (side === 'long' ? 1 : -1);
  }
  const risk = Number(raw.risk);
  const validRisk = Number.isFinite(risk) && risk > 0 ? risk : null;
  const rMultiple = Number.isFinite(Number(raw.rMultiple))
    ? Number(raw.rMultiple)
    : (validRisk && Number.isFinite(pnl) ? pnl / validRisk : null);

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : uid(),
    sourceId: typeof raw.sourceId === 'string' ? raw.sourceId : '',
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'manual',
    symbol: String(raw.symbol || '').trim().slice(0, 32) || 'UNKNOWN',
    side,
    qty: Number.isFinite(qty) && qty > 0 ? qty : 0,
    entry: Number.isFinite(entry) ? entry : null,
    exit: Number.isFinite(exit) ? exit : null,
    pnl: Number.isFinite(pnl) ? pnl : 0,
    risk: validRisk,
    rMultiple: Number.isFinite(rMultiple) ? rMultiple : null,
    exitTime,
    date: typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : dateKeyFromSec(exitTime),
    setup: String(raw.setup || '').trim().slice(0, 40),
    emotion: String(raw.emotion || '').trim().slice(0, 40),
    notes: String(raw.notes || '').trim().slice(0, 2000),
    snapshot: sanitizeSnapshotDataUrl(raw.snapshot),
  };
}

export function computeJournalStats(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let netPnl = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  let rSum = 0;
  let rCount = 0;
  const bySetup = new Map();
  const byEmotion = new Map();
  const byDay = new Map();

  for (const e of list) {
    const p = Number(e?.pnl) || 0;
    netPnl += p;
    if (p > 0) { wins++; grossWin += p; }
    else if (p < 0) { losses++; grossLoss += Math.abs(p); }
    if (Number.isFinite(e?.rMultiple)) { rSum += e.rMultiple; rCount++; }

    const setupKey = e?.setup || 'Untagged';
    const sRec = bySetup.get(setupKey) || { name: setupKey, count: 0, wins: 0, pnl: 0, rSum: 0, rCount: 0 };
    sRec.count++;
    if (p > 0) sRec.wins++;
    sRec.pnl += p;
    if (Number.isFinite(e?.rMultiple)) { sRec.rSum += e.rMultiple; sRec.rCount++; }
    bySetup.set(setupKey, sRec);

    const emoKey = e?.emotion || 'Untagged';
    const eRec = byEmotion.get(emoKey) || { name: emoKey, count: 0, wins: 0, pnl: 0 };
    eRec.count++;
    if (p > 0) eRec.wins++;
    eRec.pnl += p;
    byEmotion.set(emoKey, eRec);

    if (e?.date) {
      byDay.set(e.date, (byDay.get(e.date) || 0) + p);
    }
  }

  const count = list.length;
  const winRate = count ? (wins / count) * 100 : null;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null);
  const avgWin = wins ? grossWin / wins : 0;
  const avgLoss = losses ? grossLoss / losses : 0;
  const expectancy = count ? netPnl / count : null;
  const avgR = rCount ? rSum / rCount : null;

  let bestDay = null;
  let worstDay = null;
  for (const [date, pnl] of byDay.entries()) {
    if (!bestDay || pnl > bestDay.pnl) bestDay = { date, pnl };
    if (!worstDay || pnl < worstDay.pnl) worstDay = { date, pnl };
  }

  return {
    count,
    wins,
    losses,
    winRate,
    netPnl,
    profitFactor,
    avgWin,
    avgLoss,
    expectancy,
    avgR,
    bestDay,
    worstDay,
    bySetup: [...bySetup.values()].sort((a, b) => b.pnl - a.pnl),
    byEmotion: [...byEmotion.values()].sort((a, b) => b.pnl - a.pnl),
  };
}

export function buildMonthlyCalendar(entries, year, month) {
  const y = Number(year);
  const m = Number(month); // 0..11
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prefix = `${y}-${String(m + 1).padStart(2, '0')}-`;

  const dayMap = new Map();
  for (const e of entries || []) {
    if (!e?.date || !e.date.startsWith(prefix)) continue;
    const rec = dayMap.get(e.date) || { pnl: 0, count: 0, wins: 0, losses: 0 };
    const p = Number(e.pnl) || 0;
    rec.pnl += p;
    rec.count++;
    if (p > 0) rec.wins++;
    else if (p < 0) rec.losses++;
    dayMap.set(e.date, rec);
  }

  const cells = [];
  for (let i = 0; i < firstDow; i++) cells.push({ inMonth: false });
  let monthPnl = 0;
  let monthTrades = 0;
  let winDays = 0;
  let lossDays = 0;
  let maxAbsDay = 0;

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${prefix}${String(d).padStart(2, '0')}`;
    const rec = dayMap.get(dateStr) || { pnl: 0, count: 0, wins: 0, losses: 0 };
    monthPnl += rec.pnl;
    monthTrades += rec.count;
    if (rec.count > 0) {
      if (rec.pnl > 0) winDays++;
      else if (rec.pnl < 0) lossDays++;
      maxAbsDay = Math.max(maxAbsDay, Math.abs(rec.pnl));
    }
    cells.push({ inMonth: true, day: d, dateStr, ...rec });
  }
  while (cells.length % 7 !== 0) cells.push({ inMonth: false });

  return { year: y, month: m, cells, monthPnl, monthTrades, winDays, lossDays, maxAbsDay };
}

const fmtMoney = (v, sign = false) => {
  if (!Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? '−' : sign && v > 0 ? '+' : ''}$${s}`;
};
const pnlCls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

export class TradeJournal {
  constructor({ getView, getPaperTrades, toast, onPickSymbol } = {}) {
    this.getView = getView;
    this.getPaperTrades = getPaperTrades;
    this.toast = toast;
    this.onPickSymbol = onPickSymbol;
    this.entries = (store.get('journal', []) || []).map(normalizeJournalEntry);
    const now = new Date();
    this.calYear = now.getFullYear();
    this.calMonth = now.getMonth();
    this.selectedDate = null;
    this.filterSetup = '';
    this.filterEmotion = '';
    this.filterQuery = '';
    this.tab = 'calendar'; // 'calendar' | 'analytics'
    this.editingId = null;
    this.draftSnapshot = '';

    this.modal = $('#journal-modal');
    this.bind();
  }

  save() {
    store.set('journal', this.entries.slice(0, 1000));
  }

  addEntry(raw) {
    const item = normalizeJournalEntry(raw);
    if (item.sourceId && this.entries.some((e) => e.sourceId === item.sourceId)) return null;
    this.entries.unshift(item);
    this.entries.sort((a, b) => (b.exitTime || 0) - (a.exitTime || 0));
    this.save();
    if (this.modal && !this.modal.hidden) this.render();
    return item;
  }

  updateEntry(id, patch) {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    this.entries[idx] = normalizeJournalEntry({ ...this.entries[idx], ...patch, id });
    this.save();
    if (this.modal && !this.modal.hidden) this.render();
    return this.entries[idx];
  }

  removeEntry(id) {
    const next = this.entries.filter((e) => e.id !== id);
    if (next.length === this.entries.length) return;
    this.entries = next;
    this.save();
    if (this.modal && !this.modal.hidden) this.render();
  }

  /** Auto-log a closed paper trade (deduplicated by trade timestamp + symbol + qty + exit). */
  logPaperTrade(trade, { source = 'paper', screenshot = '' } = {}) {
    if (!trade || !trade.symbol) return null;
    const sourceId = `${source}:${trade.symbol}:${trade.exitTime}:${trade.entry}:${trade.exit}:${trade.qty}`;
    return this.addEntry({
      sourceId,
      source,
      symbol: trade.symbol,
      side: trade.side === 'short' ? 'short' : 'long',
      qty: trade.qty,
      entry: trade.entry,
      exit: trade.exit,
      pnl: trade.pnl,
      exitTime: trade.exitTime,
      notes: trade.reason ? `Closed via ${trade.reason}` : '',
      snapshot: screenshot,
    });
  }

  importPaperHistory() {
    const trades = this.getPaperTrades?.() || [];
    let added = 0;
    for (const tr of trades) {
      if (this.logPaperTrade(tr, { source: 'paper' })) added++;
    }
    this.toast?.(added ? `Imported ${added} closed paper trade${added === 1 ? '' : 's'} into journal.` : 'All paper trades are already in the journal.');
    this.render();
  }

  captureActiveChartSnapshot() {
    try {
      const view = this.getView?.();
      const canvas = view?.screenshot?.();
      if (!canvas) return '';
      // Downscale slightly so snapshots stay crisp yet lightweight in localStorage
      const maxW = 900;
      if (canvas.width > maxW) {
        const ratio = maxW / canvas.width;
        const off = document.createElement('canvas');
        off.width = Math.round(canvas.width * ratio);
        off.height = Math.round(canvas.height * ratio);
        off.getContext('2d')?.drawImage(canvas, 0, 0, off.width, off.height);
        return sanitizeSnapshotDataUrl(off.toDataURL('image/jpeg', 0.68));
      }
      return sanitizeSnapshotDataUrl(canvas.toDataURL('image/jpeg', 0.72));
    } catch {
      return '';
    }
  }

  exportCsv() {
    const headers = ['Date', 'Symbol', 'Side', 'Qty', 'Entry', 'Exit', 'P&L', 'Risk', 'R-Multiple', 'Setup', 'Emotion', 'Source', 'Notes'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [headers.join(',')];
    for (const e of this.filteredEntries()) {
      rows.push([
        e.date, displayTicker(e.symbol), e.side, e.qty, e.entry ?? '', e.exit ?? '',
        Number(e.pnl).toFixed(2), e.risk ?? '', e.rMultiple != null ? e.rMultiple.toFixed(2) : '',
        e.setup, e.emotion, e.source, e.notes,
      ].map(cell).join(','));
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wickline-journal-${dateKeyFromSec(Date.now() / 1000)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  filteredEntries() {
    const q = this.filterQuery.trim().toLowerCase();
    return this.entries.filter((e) => {
      if (this.selectedDate && e.date !== this.selectedDate) return false;
      if (this.filterSetup && e.setup !== this.filterSetup) return false;
      if (this.filterEmotion && e.emotion !== this.filterEmotion) return false;
      if (q && !`${e.symbol} ${e.setup} ${e.emotion} ${e.notes}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  open() {
    if (!this.modal) return;
    this.modal.hidden = false;
    this.render();
  }

  close() {
    if (!this.modal) return;
    this.modal.hidden = true;
    const formBox = $('#jn-form-wrap');
    if (formBox) formBox.hidden = true;
    this.editingId = null;
  }

  openForm(entry = null) {
    const wrap = $('#jn-form-wrap');
    const form = $('#jn-form');
    if (!wrap || !form) return;
    this.editingId = entry?.id || null;
    this.draftSnapshot = entry?.snapshot || '';
    const view = this.getView?.();
    form.elements.symbol.value = entry ? displayTicker(entry.symbol) : (view ? displayTicker(view.state.symbol) : '');
    form.elements.side.value = entry?.side || 'long';
    form.elements.date.value = entry?.date || dateKeyFromSec(Date.now() / 1000);
    form.elements.qty.value = entry?.qty || '';
    form.elements.entry.value = entry?.entry ?? (view?.lastBar?.close ?? '');
    form.elements.exit.value = entry?.exit ?? '';
    form.elements.pnl.value = entry ? Number(entry.pnl).toFixed(2) : '';
    form.elements.risk.value = entry?.risk ?? '';
    form.elements.setup.value = entry?.setup || '';
    form.elements.emotion.value = entry?.emotion || '';
    form.elements.notes.value = entry?.notes || '';
    this.syncSnapPreview();
    wrap.hidden = false;
    form.elements.symbol.focus();
  }

  syncSnapPreview() {
    const img = $('#jn-snap-preview');
    const clearBtn = $('#jn-snap-clear');
    if (!img || !clearBtn) return;
    if (this.draftSnapshot) {
      img.src = this.draftSnapshot;
      img.hidden = false;
      clearBtn.hidden = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      clearBtn.hidden = true;
    }
  }

  bind() {
    if (!this.modal) return;
    this.modal.addEventListener('click', (e) => {
      if (e.target === this.modal || e.target.closest('[data-jn-close]')) { this.close(); return; }
      const tab = e.target.closest('[data-jn-tab]')?.dataset.jnTab;
      if (tab) { this.tab = tab; this.render(); return; }
      const nav = e.target.closest('[data-jn-month]')?.dataset.jnMonth;
      if (nav) {
        const d = new Date(this.calYear, this.calMonth + (nav === 'prev' ? -1 : 1), 1);
        this.calYear = d.getFullYear();
        this.calMonth = d.getMonth();
        this.render();
        return;
      }
      const dayCell = e.target.closest('[data-jn-date]');
      if (dayCell) {
        const dt = dayCell.dataset.jnDate;
        this.selectedDate = this.selectedDate === dt ? null : dt;
        this.render();
        return;
      }
      const act = e.target.closest('[data-jn-act]')?.dataset.jnAct;
      if (!act) return;
      const id = e.target.closest('[data-jn-id]')?.dataset.jnId;
      if (act === 'new') this.openForm(null);
      else if (act === 'import-paper') this.importPaperHistory();
      else if (act === 'export-csv') this.exportCsv();
      else if (act === 'clear-date') { this.selectedDate = null; this.render(); }
      else if (act === 'edit' && id) this.openForm(this.entries.find((x) => x.id === id) || null);
      else if (act === 'del' && id) this.removeEntry(id);
      else if (act === 'pick-sym') {
        const sym = e.target.closest('[data-sym]')?.dataset.sym;
        if (sym) { this.onPickSymbol?.(sym); this.close(); }
      } else if (act === 'snap') {
        const snap = this.captureActiveChartSnapshot();
        if (snap) { this.draftSnapshot = snap; this.syncSnapPreview(); }
        else this.toast?.('Could not capture chart snapshot.');
      } else if (act === 'snap-clear') {
        this.draftSnapshot = '';
        this.syncSnapPreview();
      } else if (act === 'cancel-form') {
        const wrap = $('#jn-form-wrap');
        if (wrap) wrap.hidden = true;
        this.editingId = null;
      } else if (act === 'view-snap' && id) {
        const item = this.entries.find((x) => x.id === id);
        const box = $('#jn-lightbox');
        const img = $('#jn-lightbox-img');
        if (item?.snapshot && box && img) {
          img.src = item.snapshot;
          box.hidden = false;
        }
      } else if (act === 'close-lightbox') {
        const box = $('#jn-lightbox');
        if (box) box.hidden = true;
      }
    });

    $('#jn-filter-setup')?.addEventListener('change', (e) => { this.filterSetup = e.target.value; this.render(); });
    $('#jn-filter-emotion')?.addEventListener('change', (e) => { this.filterEmotion = e.target.value; this.render(); });
    $('#jn-filter-q')?.addEventListener('input', (e) => { this.filterQuery = e.target.value; this.render(); });

    $('#jn-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const dateStr = f.date.value || dateKeyFromSec(Date.now() / 1000);
      const exitTime = Math.floor(new Date(`${dateStr}T16:00:00`).getTime() / 1000) || Math.floor(Date.now() / 1000);
      const payload = {
        symbol: f.symbol.value.trim().toUpperCase(),
        side: f.side.value,
        date: dateStr,
        exitTime,
        qty: Number(f.qty.value) || 0,
        entry: f.entry.value !== '' ? Number(f.entry.value) : null,
        exit: f.exit.value !== '' ? Number(f.exit.value) : null,
        pnl: f.pnl.value !== '' ? Number(f.pnl.value) : NaN,
        risk: f.risk.value !== '' ? Number(f.risk.value) : null,
        setup: f.setup.value,
        emotion: f.emotion.value,
        notes: f.notes.value,
        snapshot: this.draftSnapshot,
      };
      if (!payload.symbol) { this.toast?.('Enter a symbol.'); return; }
      if (this.editingId) this.updateEntry(this.editingId, payload);
      else this.addEntry(payload);
      $('#jn-form-wrap').hidden = true;
      this.editingId = null;
      this.render();
    });
  }

  render() {
    if (!this.modal) return;
    this.modal.querySelectorAll('[data-jn-tab]').forEach((b) => b.classList.toggle('on', b.dataset.jnTab === this.tab));

    const filtered = this.filteredEntries();
    const stats = computeJournalStats(filtered);
    const statsEl = $('#jn-stats');
    if (statsEl) {
      const card = (label, val, cls = '') => `<div class="jn-stat"><span>${esc(label)}</span><b class="${cls}">${val}</b></div>`;
      statsEl.innerHTML = [
        card('Net P&L', fmtMoney(stats.netPnl, true), pnlCls(stats.netPnl)),
        card('Win Rate', stats.winRate == null ? '—' : `${fixed(stats.winRate, 1)}%`),
        card('Profit Factor', stats.profitFactor == null ? '—' : stats.profitFactor === Infinity ? '∞' : fixed(stats.profitFactor, 2)),
        card('Avg R-Multiple', stats.avgR == null ? '—' : `${stats.avgR >= 0 ? '+' : ''}${fixed(stats.avgR, 2)}R`, pnlCls(stats.avgR || 0)),
        card('Expectancy', stats.expectancy == null ? '—' : fmtMoney(stats.expectancy, true), pnlCls(stats.expectancy || 0)),
        card('Trades', `${stats.count} (${stats.wins}W / ${stats.losses}L)`),
      ].join('');
    }

    const body = $('#jn-body');
    if (!body) return;
    if (this.tab === 'analytics') {
      const rowsHtml = (arr) => arr.length
        ? arr.map((r) => `<tr>
            <td><b>${esc(r.name)}</b></td>
            <td class="num">${r.count}</td>
            <td class="num">${fixed((r.wins / r.count) * 100, 1)}%</td>
            <td class="num ${pnlCls(r.pnl)}">${fmtMoney(r.pnl, true)}</td>
            <td class="num ${pnlCls(r.pnl)}">${fmtMoney(r.pnl / r.count, true)}</td>
          </tr>`).join('')
        : '<tr><td colspan="5" class="muted">No journal entries yet.</td></tr>';
      body.innerHTML = `<div class="jn-analytics">
        <div class="jn-card">
          <h4>Performance by Setup</h4>
          <table class="st-table"><thead><tr><th>Setup</th><th class="num">Trades</th><th class="num">Win %</th><th class="num">Net P&amp;L</th><th class="num">Expectancy</th></tr></thead>
          <tbody>${rowsHtml(stats.bySetup)}</tbody></table>
        </div>
        <div class="jn-card">
          <h4>Performance by Discipline / Emotion</h4>
          <table class="st-table"><thead><tr><th>State</th><th class="num">Trades</th><th class="num">Win %</th><th class="num">Net P&amp;L</th><th class="num">Expectancy</th></tr></thead>
          <tbody>${rowsHtml(stats.byEmotion)}</tbody></table>
        </div>
      </div>`;
      return;
    }

    const cal = buildMonthlyCalendar(this.entries, this.calYear, this.calMonth);
    const monthLabel = new Date(cal.year, cal.month, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
    const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const cellsHtml = cal.cells.map((c) => {
      if (!c.inMonth) return '<div class="jn-day empty"></div>';
      const intensity = c.count > 0 && cal.maxAbsDay > 0 ? Math.min(1, 0.25 + 0.75 * (Math.abs(c.pnl) / cal.maxAbsDay)) : 0;
      const tone = c.count === 0 ? '' : c.pnl > 0 ? 'pos' : c.pnl < 0 ? 'neg' : 'flat';
      const active = this.selectedDate === c.dateStr ? ' on' : '';
      const style = tone === 'pos' ? ` style="--hl:${intensity.toFixed(2)}"` : tone === 'neg' ? ` style="--hl:${intensity.toFixed(2)}"` : '';
      return `<button type="button" class="jn-day ${tone}${active}" data-jn-date="${esc(c.dateStr)}"${style}>
        <span class="jn-dnum">${c.day}</span>
        ${c.count > 0 ? `<b class="jn-dpnl">${fmtMoney(c.pnl, true)}</b><small>${c.count}t</small>` : ''}
      </button>`;
    }).join('');

    const listHtml = filtered.length
      ? `<table class="st-table jn-table"><thead><tr>
          <th>Date</th><th>Symbol</th><th>Side</th><th class="num">P&amp;L</th><th class="num">R</th><th>Setup</th><th>Emotion</th><th>Notes</th><th></th>
        </tr></thead><tbody>${filtered.slice(0, 200).map((e) => `<tr>
          <td class="num">${esc(e.date)}</td>
          <td><button type="button" class="tr-sym" data-jn-act="pick-sym" data-sym="${esc(e.symbol)}">${esc(displayTicker(e.symbol))}</button></td>
          <td class="${e.side === 'long' ? 'up' : 'down'}">${e.side === 'long' ? 'Long' : 'Short'}</td>
          <td class="num ${pnlCls(e.pnl)}">${fmtMoney(e.pnl, true)}</td>
          <td class="num ${pnlCls(e.rMultiple || 0)}">${e.rMultiple != null ? `${e.rMultiple >= 0 ? '+' : ''}${fixed(e.rMultiple, 2)}R` : '—'}</td>
          <td>${e.setup ? `<span class="jn-tag">${esc(e.setup)}</span>` : '—'}</td>
          <td>${e.emotion ? `<span class="jn-tag muted">${esc(e.emotion)}</span>` : '—'}</td>
          <td class="jn-notes-cell">${e.snapshot ? `<button type="button" class="jn-thumb-btn" data-jn-act="view-snap" data-jn-id="${esc(e.id)}" title="View chart snapshot">Img</button>` : ''}${esc(e.notes.slice(0, 90))}${e.notes.length > 90 ? '…' : ''}</td>
          <td class="act">
            <button type="button" class="tb-btn" data-jn-act="edit" data-jn-id="${esc(e.id)}">Edit</button>
            <button type="button" class="tb-btn" data-jn-act="del" data-jn-id="${esc(e.id)}" title="Delete">×</button>
          </td>
        </tr>`).join('')}</tbody></table>`
      : `<div class="st-empty"><b>No trades logged${this.selectedDate ? ` on ${esc(this.selectedDate)}` : ''}</b><span>Closed paper trades auto-log here, or click "+ Log Trade" / "Import Paper History".</span></div>`;

    body.innerHTML = `<div class="jn-cal-wrap">
        <div class="jn-cal-head">
          <button type="button" class="tb-btn" data-jn-month="prev">‹</button>
          <b>${esc(monthLabel)}</b>
          <button type="button" class="tb-btn" data-jn-month="next">›</button>
          <span class="jn-cal-sum">Month: <b class="${pnlCls(cal.monthPnl)}">${fmtMoney(cal.monthPnl, true)}</b> · ${cal.monthTrades} trades (${cal.winDays}W / ${cal.lossDays}L days)</span>
          ${this.selectedDate ? `<button type="button" class="tb-btn" data-jn-act="clear-date">Clear ${esc(this.selectedDate)} ×</button>` : ''}
        </div>
        <div class="jn-cal-grid">${dows.map((d) => `<div class="jn-dow">${d}</div>`).join('')}${cellsHtml}</div>
      </div>
      <div class="jn-list-wrap">${listHtml}</div>`;
  }
}
