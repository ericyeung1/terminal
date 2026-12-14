// @ts-check
// Smart Money panel (T04): read-only StratLab wallets, signals, derivatives flow and rankings.
// All data comes from Terminal's authenticated /api/smart-money/* routes; this module never
// holds service keys and never persists operational state. Clicking a row targets the active
// chart by canonical instrumentId.
import { apiUrl } from './env.js';
import { csrfHeaders, getCsrfToken } from './session.js';
import { $, esc } from './util.js';
import {
  buildSignalResearchLinks,
  buildSignalWorkspacePath,
  describeFlowMetric,
  describeFreshness,
  isSafeInstrumentId,
  isWalletPinned,
  mergeSmartMoneyEvents,
  resolveSavedView,
  resolveSignalChartTarget,
  signalToChartMarker,
} from './smart-money-model.js';
import { resolveCanonicalInstrumentId } from './research-links.js';

const VIEWS = [
  ['wallets', 'Wallets'],
  ['signals', 'Live signals'],
  ['flow', 'Derivatives & flow'],
  ['ranking', 'Ranking'],
];
const POLL_MS = 30_000;
const PAGE_LIMIT = 25;

const toneClass = (v) => (Number(v) > 0 ? 'up' : Number(v) < 0 ? 'down' : '');
const money = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
};
const pct = (v) => (Number.isFinite(Number(v)) ? `${Number(v) > 0 ? '+' : Number(v) < 0 ? '−' : ''}${Math.abs(Number(v)).toFixed(2)}%` : '—');
const when = (iso) => {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? new Date(t).toLocaleString() : '—';
};
const confidencePct = (c) => (c && Number.isFinite(Number(c.score)) ? `${Math.round(Number(c.score) * 100)}%` : '—');

export class SmartMoneyPanel {
  /**
   * @param {Object} opts
   * @param {(symbol: string) => void} opts.onPick
   * @param {(marker: Record<string, any>, signal: Record<string, any>) => void} [opts.onSignal]
   * @param {() => string} [opts.getActiveSymbol]
   * @param {string | (() => string)} [opts.baseUrl]
   */
  constructor({ onPick, onSignal, getActiveSymbol, baseUrl = '' } = {}) {
    this.onPick = onPick;
    this.onSignal = onSignal || (() => {});
    this.getActiveSymbol = getActiveSymbol || (() => '');
    this.baseUrl = typeof baseUrl === 'function' ? baseUrl : () => baseUrl;

    this.el = $('#smart-money');
    this.body = $('#sm-body');
    this.statusEl = $('#sm-status');
    this.pagerEl = $('#sm-pager');
    this.savedViewEl = $('#sm-filter-saved-view');
    this.view = 'signals';
    this.offset = 0;
    this.signals = [];
    this.preferences = { pinnedWallets: [], savedViews: [], alertPreferences: null };
    this.timer = null;
    this.loading = false;
    this.requestSeq = 0;
    this.lastSource = null;
    this.lastWarnings = [];
    this.lastPagination = { limit: PAGE_LIMIT, offset: 0, total: 0, hasMore: false };

    this.el.querySelector('#sm-close')?.addEventListener('click', () => this.close());
    this.el.querySelector('#sm-pull-now')?.addEventListener('click', () => this.pullLiveNow());
    this.el.querySelector('#sm-wallet-add')?.addEventListener('submit', (e) => this.addWallet(e));
    this.el.querySelectorAll('[data-sm-view]').forEach((btn) => {
      btn.addEventListener('click', () => this.setView(btn.dataset.smView));
    });
    this.el.addEventListener('change', (e) => {
      if (e.target === this.savedViewEl) {
        this.applySelectedSavedView();
        return;
      }
      this.offset = 0;
      if (this.savedViewEl && this.savedViewEl.value) this.savedViewEl.value = '';
      this.load();
    });
    this.el.addEventListener('submit', (e) => { e.preventDefault(); this.offset = 0; this.load(); });
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const row = e.target.closest('tr[data-instrument]');
        if (row) {
          e.preventDefault();
          this.activateRow(row);
        }
      }
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  open() {
    this.el.hidden = false;
    document.body.classList.add('smart-money-open');
    this.syncTabs();
    this.load();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.load({ quiet: true }), POLL_MS);
    window.dispatchEvent(new Event('resize'));
  }

  close() {
    this.el.hidden = true;
    document.body.classList.remove('smart-money-open');
    clearInterval(this.timer);
    this.timer = null;
    window.dispatchEvent(new Event('resize'));
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** @param {'wallets'|'signals'|'flow'|'ranking'} view */
  setView(view) {
    if (!VIEWS.some(([id]) => id === view) || view === this.view) return;
    this.view = view;
    this.offset = 0;
    this.signals = [];
    this.syncTabs();
    this.load();
  }

  syncTabs() {
    this.el.querySelectorAll('[data-sm-view]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.smView === this.view);
      btn.setAttribute('aria-selected', String(btn.dataset.smView === this.view));
    });
    const addForm = this.el.querySelector('#sm-wallet-add');
    if (addForm) addForm.hidden = this.view !== 'wallets';
  }

  syncPreferences(preferences) {
    if (!preferences || typeof preferences !== 'object') return;
    this.preferences = {
      pinnedWallets: Array.isArray(preferences.pinnedWallets) ? preferences.pinnedWallets : [],
      savedViews: Array.isArray(preferences.savedViews) ? preferences.savedViews : [],
      alertPreferences: preferences.alertPreferences || null,
    };
    if (!this.savedViewEl) return;
    const current = this.savedViewEl.value;
    const options = ['<option value="">Custom</option>'].concat(
      this.preferences.savedViews.map((sv) => `<option value="${esc(sv.id)}">${esc(sv.name)}</option>`),
    );
    this.savedViewEl.innerHTML = options.join('');
    if (current && this.preferences.savedViews.some((sv) => sv.id === current)) {
      this.savedViewEl.value = current;
    }
  }

  applySelectedSavedView() {
    const id = String(this.savedViewEl?.value || '').trim();
    const resolved = resolveSavedView(this.preferences.savedViews, id);
    if (!resolved) {
      this.offset = 0;
      this.load();
      return;
    }
    const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val; };
    setVal('#sm-filter-instrument', resolved.filters.instrumentId);
    setVal('#sm-filter-window', resolved.filters.window);
    setVal('#sm-filter-direction', resolved.filters.direction);
    setVal('#sm-filter-metric', resolved.filters.metric);
    setVal('#sm-filter-min', resolved.filters.minScore);
    const pinEl = $('#sm-filter-pinned');
    if (pinEl) pinEl.checked = Boolean(resolved.filters.pinnedOnly);
    this.offset = 0;
    this.signals = [];
    if (VIEWS.some(([vid]) => vid === resolved.view)) this.view = resolved.view;
    this.syncTabs();
    this.load();
  }

  filters() {
    const instrumentId = String($('#sm-filter-instrument')?.value || '').trim();
    const metric = String($('#sm-filter-metric')?.value || '').trim();
    const window = String($('#sm-filter-window')?.value || '').trim();
    const direction = String($('#sm-filter-direction')?.value || '').trim();
    const minScore = String($('#sm-filter-min')?.value || '').trim();
    const chain = String($('#sm-filter-chain')?.value || '').trim();
    const pinnedOnly = Boolean($('#sm-filter-pinned')?.checked);
    const savedViewId = String(this.savedViewEl?.value || '').trim();
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: String(this.offset) });
    if (instrumentId) params.set('instrumentId', instrumentId);
    if (metric) params.set('metric', metric);
    if (window) params.set('window', window);
    if (direction) params.set('direction', direction);
    if (minScore) params.set('minScore', minScore);
    if (chain && this.view === 'wallets') params.set('chain', chain);
    if (pinnedOnly) params.set('pinnedOnly', '1');
    if (savedViewId) params.set('savedViewId', savedViewId);
    return params;
  }

  renderStatus() {
    const src = this.lastSource;
    const fresh = describeFreshness(src);
    const reason = src?.reason ? esc(src.reason) : '';
    const pinnedCount = this.preferences.pinnedWallets.length;
    const alertInfo = this.preferences.alertPreferences
      ? `Alerts: ${this.preferences.alertPreferences.enabled ? 'on' : 'off'}`
      : '';
    const prefSummary = [
      pinnedCount ? `${pinnedCount} pinned` : '',
      alertInfo,
    ].filter(Boolean).join(' · ');
    const warnings = Array.isArray(this.lastWarnings) ? this.lastWarnings.map((w) => `<span>${esc(w)}</span>`).join('') : '';
    const label = src ? `${esc(src.label || 'Smart Money')} · ${fresh.label} · ${fresh.ageText}` : 'Not loaded';
    this.statusEl.className = `sm-status ${fresh.tone}`;
    this.statusEl.innerHTML = `<b>${label}</b>${prefSummary ? `<i>${esc(prefSummary)}</i>` : ''}${reason ? `<i>${reason}</i>` : ''}${warnings ? `<small>${warnings}</small>` : ''}`;
  }

  renderPager() {
    if (!this.pagerEl) return;
    const p = this.lastPagination || { limit: PAGE_LIMIT, offset: 0, total: 0, hasMore: false };
    if (!p.total || (p.offset === 0 && !p.hasMore)) {
      this.pagerEl.hidden = true;
      this.pagerEl.innerHTML = '';
      return;
    }
    const start = p.offset + 1;
    const end = Math.min(p.total, p.offset + p.limit);
    this.pagerEl.hidden = false;
    this.pagerEl.innerHTML = `
      <span>Showing ${start}–${end} of ${p.total}</span>
      <span class="spacer"></span>
      <button type="button" class="tb-btn" data-sm-page="prev" ${p.offset <= 0 ? 'disabled' : ''}>Previous</button>
      <button type="button" class="tb-btn" data-sm-page="next" ${!p.hasMore ? 'disabled' : ''}>Next</button>
    `;
  }

  async load({ quiet = false } = {}) {
    if (this.loading && quiet) return;
    const seq = ++this.requestSeq;
    this.loading = true;
    if (!quiet) this.body.innerHTML = '<div class="st-empty">Loading Smart Money…</div>';
    try {
      await getCsrfToken();
      const params = this.filters();
      const view = this.view;
      const url = apiUrl(`api/modules/smart-money/${view}?${params.toString()}`);
      const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
      const data = await r.json().catch(() => null);
      if (seq !== this.requestSeq) return;
      if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
      this.lastSource = data?.source || null;
      this.lastWarnings = data?.warnings || [];
      this.lastPagination = data?.pagination || { limit: PAGE_LIMIT, offset: this.offset, total: 0, hasMore: false };
      if (data?.preferences) this.syncPreferences(data.preferences);
      if (view === 'signals') {
        this.signals = this.offset === 0 ? mergeSmartMoneyEvents(this.signals, data.signals || []) : (data.signals || []);
      }
      this.render(data);
    } catch (e) {
      if (seq !== this.requestSeq) return;
      this.lastSource = null;
      this.lastPagination = { limit: PAGE_LIMIT, offset: 0, total: 0, hasMore: false };
      this.statusEl.className = 'sm-status warn';
      this.statusEl.innerHTML = '<b>Smart Money unavailable</b><i>Charts and market feeds are unaffected.</i>';
      this.body.innerHTML = `<div class="st-empty"><b>Could not load Smart Money</b><span>${esc(e.message || String(e))}</span></div>`;
      this.renderPager();
    } finally {
      if (seq === this.requestSeq) this.loading = false;
    }
  }

  render(data) {
    this.renderStatus();
    this.renderPager();
    const view = data?.view || this.view;
    if (view === 'wallets') return this.renderWallets(data);
    if (view === 'signals') return this.renderSignals(data);
    if (view === 'flow') return this.renderFlow(data);
    return this.renderRanking(data);
  }

  empty(label) {
    this.body.innerHTML = `<div class="st-empty"><b>No ${esc(label)} returned</b><span>The source reported no matching rows for these filters.</span></div>`;
  }

  table(headers, rows) {
    if (!rows.length) return false;
    this.body.innerHTML = `<div class="sm-table-wrap"><table class="sm-table"><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
    return true;
  }

  renderWallets(data) {
    const pinnedList = this.preferences.pinnedWallets;
    const rows = (data.wallets || []).map((w) => {
      const inst = w.instrumentId && isSafeInstrumentId(w.instrumentId) ? w.instrumentId : '';
      const pinned = isWalletPinned(w, pinnedList);
      const pinBadge = pinned ? ' <span class="sm-chip sm-pin">Pinned</span>' : '';
      const chainBadge = w.chain ? `<span class="sm-chain-badge">${esc(w.chain)}</span>` : '—';
      const pos = w.positioning ? `<span class="sm-chip">${esc(w.positioning.label)} · ${confidencePct(w.positioning.confidence)}</span>` : '—';
      const delBtn = !w.pinned ? ` <button type="button" class="sm-del-btn" data-sm-del-wallet="${esc(w.walletId)}" title="Remove wallet">×</button>` : '';
      return `<tr data-instrument="${esc(inst)}" data-pinned="${pinned ? '1' : '0'}" ${inst ? 'class="clickable" tabindex="0"' : ''}>
        <td><b>${esc(w.label || w.walletId)}</b>${pinBadge}${delBtn}<small>${esc(w.address || w.walletId)}</small></td>
        <td>${chainBadge}</td>
        <td>${esc((w.tags || []).join(', ') || '—')}</td>
        <td>${money(w.equityUsd)}</td>
        <td class="${toneClass(w.pnl24hUsd)}">${money(w.pnl24hUsd)}</td>
        <td class="${toneClass(w.netFlowUsd)}">${money(w.netFlowUsd)}</td>
        <td>${pos}</td>
        <td>${when(w.availableAt)}</td>
      </tr>`;
    });
    if (!this.table(['Wallet', 'Chain', 'Tags', 'Equity', '24h PnL', 'Net flow', 'Inferred positioning', 'Available'], rows)) this.empty('wallets');
  }

  renderSignals(data) {
    const signals = this.signals.length ? this.signals : data.signals || [];
    const rows = signals.map((s) => {
      const inst = s.instrumentId && isSafeInstrumentId(s.instrumentId) ? s.instrumentId : '';
      const links = buildSignalResearchLinks(s, { baseUrl: this.baseUrl() });
      const linkHtml = [
        links.strategy ? `<a href="${esc(links.strategy)}" target="_blank" rel="noopener noreferrer">Strategy</a>` : '',
        links.backtest ? `<a href="${esc(links.backtest)}" target="_blank" rel="noopener noreferrer">Backtest</a>` : '',
        links.dataset ? `<a href="${esc(links.dataset)}" target="_blank" rel="noopener noreferrer">Dataset</a>` : '',
      ].filter(Boolean).join(' ');
      return `<tr data-signal="${esc(s.sourceEventId)}" data-instrument="${esc(inst)}" ${inst ? 'class="clickable" tabindex="0"' : ''}>
        <td><b>${esc(s.label || s.direction || 'Signal')}</b><small>${esc(s.category || 'signal')} · rev ${esc(String(s.revision ?? 1))}</small></td>
        <td>${esc(s.direction || '—')}</td>
        <td>${confidencePct(s.confidence)} <small>${esc(s.confidence?.semantics || '')}</small></td>
        <td>${esc(s.instrumentId || '—')}</td>
        <td>${when(s.eventTime || s.observedAt)}</td>
        <td>${when(s.availableAt)}</td>
        <td>${linkHtml || '—'}</td>
      </tr>`;
    });
    if (!this.table(['Signal', 'Direction', 'Confidence', 'Instrument', 'Event time', 'Available', 'Research'], rows)) this.empty('signals');
  }

  renderFlow(data) {
    const rows = (data.flow || []).map((f) => {
      const d = describeFlowMetric(f);
      return `<tr data-instrument="${esc(isSafeInstrumentId(f.instrumentId) ? f.instrumentId : '')}" class="clickable" tabindex="0">
        <td><b>${esc(f.metric)}</b><small>${esc(d.meaning)}</small></td>
        <td>${esc(f.instrumentId)}</td>
        <td>${esc(d.formatted)} <small>${esc(d.unit)} · ${esc(f.window)}</small></td>
        <td class="${toneClass(f.changePct)}">${pct(f.changePct)}</td>
        <td>${confidencePct(f.confidence)}</td>
        <td>${when(f.availableAt)}</td>
      </tr>`;
    });
    if (!this.table(['Metric', 'Instrument', 'Value', 'Change', 'Confidence', 'Available'], rows)) this.empty('flow metrics');
  }

  renderRanking(data) {
    const rows = (data.ranking || []).map((r) => `<tr data-instrument="${esc(isSafeInstrumentId(r.instrumentId) ? r.instrumentId : '')}" class="clickable" tabindex="0">
      <td>${esc(String(r.rank))}</td>
      <td><b>${esc(r.displaySymbol || r.instrumentId)}</b><small>${esc(r.instrumentId)}</small></td>
      <td>${Number.isFinite(Number(r.score)) ? Number(r.score).toFixed(2) : '—'} <small>${esc(r.scoreSemantics || '')}</small></td>
      <td class="${toneClass(r.netFlowUsd)}">${money(r.netFlowUsd)}</td>
      <td class="${toneClass(r.changePct)}">${pct(r.changePct)}</td>
      <td>${when(r.availableAt)}</td>
    </tr>`);
    if (!this.table(['#', 'Instrument', 'Score', 'Net flow', 'Change', 'Available'], rows)) this.empty('rankings');
  }

  activateRow(row) {
    const instrumentId = row.dataset.instrument;
    const symbol = resolveCanonicalInstrumentId(instrumentId);
    if (!symbol) return;
    this.onPick(symbol);
    const signalId = row.dataset.signal;
    if (signalId && this.view === 'signals') {
      const signal = this.signals.find((s) => s.sourceEventId === signalId);
      const target = signal ? resolveSignalChartTarget(signal) : null;
      const marker = signal ? signalToChartMarker(signal) : null;
      if (signal && target && marker) this.onSignal(marker, signal);
      const workspace = signal ? buildSignalWorkspacePath(signal, { baseUrl: this.baseUrl(), tf: '' }) : null;
      if (workspace) window.history.replaceState(null, '', workspace.workspacePath);
    }
  }

  async pullLiveNow() {
    try {
      const headers = await csrfHeaders();
      await fetch(apiUrl('api/modules/smart-money/refresh'), { method: 'POST', credentials: 'same-origin', headers });
      await this.load();
    } catch {
      await this.load();
    }
  }

  async addWallet(e) {
    e.preventDefault();
    const chain = String($('#sm-add-chain')?.value || 'ETH').trim();
    const address = String($('#sm-add-address')?.value || '').trim();
    const label = String($('#sm-add-label')?.value || '').trim();
    if (!address || !label) return;
    try {
      const headers = await csrfHeaders({ 'Content-Type': 'application/json' });
      const r = await fetch(apiUrl('api/modules/smart-money/wallets'), {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ chain, address, label }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      if ($('#sm-add-address')) $('#sm-add-address').value = '';
      if ($('#sm-add-label')) $('#sm-add-label').value = '';
      await this.load();
    } catch (err) {
      this.statusEl.className = 'sm-status warn';
      this.statusEl.innerHTML = `<b>Wallet add failed</b><i>${esc(err.message || String(err))}</i>`;
    }
  }

  onClick(e) {
    const delBtn = e.target.closest('button[data-sm-del-wallet]');
    if (delBtn) {
      e.stopPropagation();
      const walletId = delBtn.dataset.smDelWallet;
      if (walletId) {
        csrfHeaders().then((headers) =>
          fetch(apiUrl(`api/modules/smart-money/wallets?walletId=${encodeURIComponent(walletId)}`), {
            method: 'DELETE',
            credentials: 'same-origin',
            headers,
          }),
        ).then(() => this.load()).catch(() => {});
      }
      return;
    }
    const pageBtn = e.target.closest('button[data-sm-page]');
    if (pageBtn) {
      if (pageBtn.dataset.smPage === 'prev') this.offset = Math.max(0, this.offset - PAGE_LIMIT);
      else if (pageBtn.dataset.smPage === 'next') this.offset += PAGE_LIMIT;
      this.signals = [];
      this.load();
      return;
    }
    const link = e.target.closest('a[href]');
    if (link) return; // validated research deep links open normally
    const row = e.target.closest('tr[data-instrument]');
    if (!row) return;
    this.activateRow(row);
  }
}
