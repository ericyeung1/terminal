// 4-Tier Institutional Research Workspace:
// 1) Minimal 56px sticky breadcrumb header + action row
// 2) 4-card KPI strip (live active quote, watchlist breadth, top mover, market sentiment)
// 3) Asymmetric 12-column master-detail workspace (8-col market matrix + 4-col asset brief)
// 4) Dense hairline-divided alerts / live movers table

import { esc, formatNumber, smartDecimals } from './util.js';
import { SOURCES, displayTicker, parseSymbol } from './datafeed.js';

function fmtPrice(v, precision) {
  if (!Number.isFinite(v)) return '—';
  const d = Number.isFinite(precision) ? precision : smartDecimals(v);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

function fmtPct(v) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtVol(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  return formatNumber(v);
}

function fmtRating(v) {
  if (!v || typeof v !== 'string') return null;
  return v.trim().replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Pure KPI aggregator from live watchlist items, quote map, active symbol, and Fear & Greed data.
 * Never fabricates placeholder telemetry — returns explicit '—' / empty flags when live data is pending.
 */
export function computeResearchKpis({ items = [], quotes = new Map(), activeFull = '', fearGreed = null } = {}) {
  const symbols = items.filter((it) => it && !it.section && it.full);
  let advancing = 0;
  let declining = 0;
  let pricedCount = 0;
  let sumChg = 0;
  let topMover = null;
  let rows = [];

  for (const it of symbols) {
    const q = quotes.get(it.full) || null;
    const price = Number.isFinite(q?.price) ? q.price : (Number.isFinite(it.price) ? it.price : null);
    const change = Number.isFinite(q?.change) ? q.change : (Number.isFinite(it.change) ? it.change : null);
    const volume = Number.isFinite(q?.volume) ? q.volume : null;
    const extPrice = Number.isFinite(q?.extPrice) ? q.extPrice : null;
    const extChange = Number.isFinite(q?.extChange) ? q.extChange : null;
    const precision = Number.isFinite(q?.precision) ? q.precision : it.precision;
    const parsed = parseSymbol(it.full);
    const ticker = displayTicker(it.full);
    const isCrypto = Boolean(SOURCES[parsed.source]?.crypto);
    rows.push({
      full: it.full,
      ticker,
      name: it.name || parsed.ticker || ticker,
      exchange: it.exchange || parsed.exchange || parsed.source || 'Market',
      type: it.type || (isCrypto ? 'Crypto' : 'Equity'),
      price,
      change,
      volume,
      extPrice,
      extChange,
      precision,
    });
    if (Number.isFinite(change)) {
      pricedCount++;
      sumChg += change;
      if (change > 0) advancing++;
      else if (change < 0) declining++;
      if (!topMover || Math.abs(change) > Math.abs(topMover.change)) {
        topMover = { full: it.full, ticker, price, change, precision };
      }
    }
  }

  const activeRow = rows.find((r) => r.full === activeFull) || rows[0] || null;
  const breadthPct = pricedCount > 0 ? (advancing / pricedCount) * 100 : null;
  const meanChange = pricedCount > 0 ? sumChg / pricedCount : null;

  let sentimentTone = 'neutral';
  const fgScore = Number.isFinite(fearGreed?.score) ? Math.round(fearGreed.score) : null;
  if (fgScore != null) {
    sentimentTone = fgScore >= 55 ? 'up' : fgScore <= 45 ? 'down' : 'warn';
  } else if (meanChange != null) {
    sentimentTone = meanChange > 0.2 ? 'up' : meanChange < -0.2 ? 'down' : 'warn';
  }

  return {
    rows,
    activeRow,
    totalCount: symbols.length,
    pricedCount,
    advancing,
    declining,
    breadthPct,
    meanChange,
    topMover,
    sentiment: {
      score: fgScore,
      rating: fmtRating(fearGreed?.rating),
      tone: sentimentTone,
      prevClose: fearGreed?.previousClose ?? null,
      prev1w: fearGreed?.previous1Week ?? null,
    },
  };
}

export class ResearchWorkspace {
  constructor(el, {
    getWatchlist,
    getActiveSymbol,
    getActiveTf,
    getFearGreed,
    getAlerts,
    onOpenChart,
    onOpenScreener,
    onOpenOptions,
    onOpenAi,
    onOpenAlerts,
  }) {
    this.el = el;
    this.getWatchlist = getWatchlist;
    this.getActiveSymbol = getActiveSymbol;
    this.getActiveTf = getActiveTf;
    this.getFearGreed = getFearGreed;
    this.getAlerts = getAlerts;
    this.onOpenChart = onOpenChart;
    this.onOpenScreener = onOpenScreener;
    this.onOpenOptions = onOpenOptions;
    this.onOpenAi = onOpenAi;
    this.onOpenAlerts = onOpenAlerts;

    this.filter = '';
    this.selectedFull = '';
    this.visible = false;
    this.timer = null;

    this.el.addEventListener('click', (e) => this._onClick(e));
    this.el.addEventListener('input', (e) => {
      if (e.target.matches('[data-rs-filter]')) {
        this.filter = e.target.value;
        this.render({ preserveFocus: true });
      }
    });
  }

  show() {
    this.visible = true;
    this.el.hidden = false;
    this.selectedFull = this.getActiveSymbol?.() || this.selectedFull;
    this.render();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.visible && !document.hidden) this.render({ preserveFocus: true });
    }, 2000);
  }

  hide() {
    this.visible = false;
    this.el.hidden = true;
    clearInterval(this.timer);
    this.timer = null;
  }

  _onClick(e) {
    const act = e.target.closest('[data-rs-act]');
    if (act) {
      const a = act.dataset.rsAct;
      const sym = act.dataset.rsSym || this.selectedFull || this.getActiveSymbol?.();
      if (a === 'chart') this.onOpenChart?.(sym);
      else if (a === 'screener') this.onOpenScreener?.();
      else if (a === 'options') this.onOpenOptions?.(sym);
      else if (a === 'ai') this.onOpenAi?.(sym);
      else if (a === 'alerts') this.onOpenAlerts?.();
      return;
    }
    const row = e.target.closest('tr[data-rs-row]');
    if (row) {
      this.selectedFull = row.dataset.rsRow;
      this.render();
    }
  }

  render({ preserveFocus = false } = {}) {
    if (!this.visible) return;
    const wl = this.getWatchlist?.() || { items: [], quotes: new Map() };
    const activeFull = this.getActiveSymbol?.() || '';
    const activeTf = this.getActiveTf?.() || '1H';
    const fg = this.getFearGreed?.() || null;
    const kpi = computeResearchKpis({
      items: wl.items,
      quotes: wl.quotes,
      activeFull,
      fearGreed: fg,
    });

    const selected = kpi.rows.find((r) => r.full === this.selectedFull) || kpi.activeRow || kpi.rows[0] || null;
    if (selected) this.selectedFull = selected.full;

    const q = this.filter.trim().toLowerCase();
    const filteredRows = q
      ? kpi.rows.filter((r) => `${r.ticker} ${r.name} ${r.exchange} ${r.type}`.toLowerCase().includes(q))
      : kpi.rows;

    const activeRow = kpi.activeRow;
    const activeTone = activeRow?.change > 0 ? 'up' : activeRow?.change < 0 ? 'down' : 'muted';
    const breadthTone = kpi.breadthPct == null ? 'muted' : kpi.breadthPct >= 55 ? 'up' : kpi.breadthPct <= 45 ? 'down' : 'warn';
    const moverTone = kpi.topMover?.change > 0 ? 'up' : kpi.topMover?.change < 0 ? 'down' : 'muted';

    const alerts = (this.getAlerts?.() || []).slice(0, 8);
    const movers = [...kpi.rows]
      .filter((r) => Number.isFinite(r.change))
      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
      .slice(0, 6);

    const focusedFilter = preserveFocus && document.activeElement?.matches('[data-rs-filter]');
    const selStart = focusedFilter ? document.activeElement.selectionStart : null;

    this.el.innerHTML = `
      <header class="rs-header">
        <div class="rs-crumb" aria-label="Breadcrumb">
          <span>Workspace</span>
          <span class="rs-sep" aria-hidden="true">/</span>
          <span>Research</span>
          ${selected ? `<span class="rs-sep" aria-hidden="true">/</span><strong>${esc(selected.ticker)}</strong>` : ''}
        </div>
        <div class="rs-actions">
          <button type="button" class="btn-ghost rs-act-btn" data-rs-act="screener">Screener</button>
          <button type="button" class="btn-ghost rs-act-btn" data-rs-act="ai" data-rs-sym="${esc(selected?.full || '')}">Ask AI</button>
          <button type="button" class="btn-primary rs-act-btn" data-rs-act="chart" data-rs-sym="${esc(selected?.full || '')}">Open Live Chart</button>
        </div>
      </header>

      <div class="rs-body">
        <section class="rs-kpis" aria-label="Market overview metrics">
          <article class="rs-card rs-kpi">
            <div class="rs-kpi-label">Active Instrument · ${esc(activeTf)}</div>
            <div class="rs-kpi-val rs-mono">${esc(activeRow ? fmtPrice(activeRow.price, activeRow.precision) : '—')}</div>
            <div class="rs-kpi-meta">
              <span>${esc(activeRow?.ticker || '—')}</span>
              <span aria-hidden="true">·</span>
              <span class="rs-mono ${activeTone}">${esc(activeRow ? fmtPct(activeRow.change) : '—')}</span>
            </div>
          </article>

          <article class="rs-card rs-kpi">
            <div class="rs-kpi-label">Watchlist Breadth</div>
            <div class="rs-kpi-val rs-mono ${breadthTone}">${kpi.breadthPct != null ? `${kpi.breadthPct.toFixed(0)}%` : '—'}</div>
            <div class="rs-kpi-meta">
              <span class="rs-mono up">${kpi.advancing} adv</span>
              <span aria-hidden="true">·</span>
              <span class="rs-mono down">${kpi.declining} dec</span>
              <span aria-hidden="true">·</span>
              <span>${kpi.totalCount} tracked</span>
            </div>
          </article>

          <article class="rs-card rs-kpi">
            <div class="rs-kpi-label">Session Top Mover</div>
            <div class="rs-kpi-val rs-mono ${moverTone}">${esc(kpi.topMover ? fmtPct(kpi.topMover.change) : '—')}</div>
            <div class="rs-kpi-meta">
              <span>${esc(kpi.topMover?.ticker || 'Waiting for quotes')}</span>
              ${kpi.topMover ? `<span aria-hidden="true">·</span><span class="rs-mono">${esc(fmtPrice(kpi.topMover.price, kpi.topMover.precision))}</span>` : ''}
            </div>
          </article>

          <article class="rs-card rs-kpi">
            <div class="rs-kpi-label">Market Sentiment</div>
            <div class="rs-kpi-val rs-mono ${kpi.sentiment.tone}">${kpi.sentiment.score != null ? `${kpi.sentiment.score} / 100` : (kpi.meanChange != null ? fmtPct(kpi.meanChange) : '—')}</div>
            <div class="rs-kpi-meta">
              <span>${esc(kpi.sentiment.rating ? kpi.sentiment.rating : 'Watchlist mean delta')}</span>
              ${kpi.sentiment.prev1w != null ? `<span aria-hidden="true">·</span><span class="rs-mono">1W ${Math.round(kpi.sentiment.prev1w)}</span>` : ''}
            </div>
          </article>
        </section>

        <section class="rs-grid-12" aria-label="Watchlist matrix and asset brief">
          <div class="rs-card rs-col-8">
            <div class="rs-card-head">
              <div>
                <h2>Watchlist Coverage</h2>
                <p class="rs-meta-line">${filteredRows.length} instruments · Live stream &amp; batch quotes</p>
              </div>
              <input type="search" class="rs-filter" data-rs-filter placeholder="Filter symbol or exchange..." value="${esc(this.filter)}" aria-label="Filter watchlist coverage">
            </div>
            <div class="rs-table-wrap">
              <table class="rs-table">
                <thead>
                  <tr>
                    <th>Instrument</th>
                    <th>Venue · Class</th>
                    <th class="num">Last</th>
                    <th class="num">Change %</th>
                    <th class="num">Volume</th>
                    <th class="num">Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${filteredRows.length ? filteredRows.map((r) => {
                    const cls = r.change > 0 ? 'up' : r.change < 0 ? 'down' : 'muted';
                    const isSel = selected && r.full === selected.full;
                    return `<tr data-rs-row="${esc(r.full)}" class="${isSel ? 'on' : ''}">
                      <td>
                        <div class="rs-sym-main">${esc(r.ticker)}</div>
                        <div class="rs-sym-sub">${esc(r.name)}</div>
                      </td>
                      <td class="rs-muted-cell">${esc(r.exchange)} · ${esc(r.type)}</td>
                      <td class="num rs-mono">${esc(fmtPrice(r.price, r.precision))}</td>
                      <td class="num rs-mono ${cls}">${esc(fmtPct(r.change))}</td>
                      <td class="num rs-mono rs-muted-cell">${esc(fmtVol(r.volume))}</td>
                      <td class="num">
                        <button type="button" class="rs-link-btn" data-rs-act="chart" data-rs-sym="${esc(r.full)}">Chart</button>
                      </td>
                    </tr>`;
                  }).join('') : `<tr><td colspan="6" class="rs-empty">No matching instruments in your watchlist.</td></tr>`}
                </tbody>
              </table>
            </div>
          </div>

          <aside class="rs-card rs-col-4">
            ${selected ? `
              <div class="rs-card-head">
                <div>
                  <h2>${esc(selected.ticker)}</h2>
                  <p class="rs-meta-line">${esc(selected.name)} · ${esc(selected.exchange)} · ${esc(selected.type)}</p>
                </div>
              </div>
              <div class="rs-detail-price">
                <span class="rs-detail-last rs-mono">${esc(fmtPrice(selected.price, selected.precision))}</span>
                <span class="rs-detail-chg rs-mono ${selected.change > 0 ? 'up' : selected.change < 0 ? 'down' : 'muted'}">${esc(fmtPct(selected.change))}</span>
              </div>
              <dl class="rs-specs">
                <div><dt>Feed Symbol</dt><dd class="rs-mono">${esc(selected.full)}</dd></div>
                <div><dt>Session Volume</dt><dd class="rs-mono">${esc(fmtVol(selected.volume))}</dd></div>
                <div><dt>Extended Hours</dt><dd class="rs-mono">${selected.extPrice != null ? `${fmtPrice(selected.extPrice, selected.precision)} (${fmtPct(selected.extChange)})` : 'Regular session'}</dd></div>
                <div><dt>Active Timeframe</dt><dd class="rs-mono">${esc(activeTf)}</dd></div>
              </dl>
              <div class="rs-detail-actions">
                <button type="button" class="btn-primary" data-rs-act="chart" data-rs-sym="${esc(selected.full)}">Open in Live Chart</button>
                <div class="rs-detail-row">
                  <button type="button" class="btn-ghost" data-rs-act="options" data-rs-sym="${esc(selected.full)}">Options Chain</button>
                  <button type="button" class="btn-ghost" data-rs-act="ai" data-rs-sym="${esc(selected.full)}">AI Brief</button>
                </div>
              </div>
            ` : `<div class="rs-empty">Add symbols to your watchlist to inspect live market briefs.</div>`}
          </aside>
        </section>

        <section class="rs-card rs-tier-4" aria-label="Session movers and active alerts">
          <div class="rs-card-head">
            <div>
              <h2>${alerts.length ? 'Active Price Alerts' : 'Largest Session Movers'}</h2>
              <p class="rs-meta-line">${alerts.length ? `${alerts.length} configured · Real-time evaluation` : `Ranked by absolute session delta · ${movers.length} active quotes`}</p>
            </div>
            <button type="button" class="btn-ghost rs-act-btn" data-rs-act="alerts">Manage Alerts</button>
          </div>
          <div class="rs-table-wrap">
            ${alerts.length ? `
              <table class="rs-table">
                <thead>
                  <tr><th>Symbol</th><th>Condition</th><th class="num">Target</th><th>Status</th><th class="num">Action</th></tr>
                </thead>
                <tbody>
                  ${alerts.map((al) => `<tr>
                    <td class="rs-sym-main">${esc(displayTicker(al.symbol || ''))}</td>
                    <td class="rs-muted-cell">${esc(al.condition || 'Price alert')}</td>
                    <td class="num rs-mono">${esc(Number.isFinite(al.price) ? fmtPrice(al.price) : '—')}</td>
                    <td class="${al.triggered ? 'warn' : 'up'}">${al.triggered ? 'Triggered' : 'Watching'}</td>
                    <td class="num"><button type="button" class="rs-link-btn" data-rs-act="chart" data-rs-sym="${esc(al.symbol || '')}">Chart</button></td>
                  </tr>`).join('')}
                </tbody>
              </table>
            ` : `
              <table class="rs-table">
                <thead>
                  <tr><th>Instrument</th><th>Venue · Class</th><th class="num">Last</th><th class="num">Delta %</th><th class="num">Action</th></tr>
                </thead>
                <tbody>
                  ${movers.length ? movers.map((m) => {
                    const cls = m.change > 0 ? 'up' : m.change < 0 ? 'down' : 'muted';
                    return `<tr data-rs-row="${esc(m.full)}">
                      <td class="rs-sym-main">${esc(m.ticker)}</td>
                      <td class="rs-muted-cell">${esc(m.exchange)} · ${esc(m.type)}</td>
                      <td class="num rs-mono">${esc(fmtPrice(m.price, m.precision))}</td>
                      <td class="num rs-mono ${cls}">${esc(fmtPct(m.change))}</td>
                      <td class="num"><button type="button" class="rs-link-btn" data-rs-act="chart" data-rs-sym="${esc(m.full)}">Chart</button></td>
                    </tr>`;
                  }).join('') : `<tr><td colspan="5" class="rs-empty">Quotes are loading from live feeds…</td></tr>`}
                </tbody>
              </table>
            `}
          </div>
        </section>
      </div>
    `;

    if (focusedFilter) {
      const inp = this.el.querySelector('[data-rs-filter]');
      if (inp) {
        inp.focus();
        if (selStart != null) inp.setSelectionRange(selStart, selStart);
      }
    }
  }
}
