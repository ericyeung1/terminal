import { searchCrypto, searchYahoo, warmSymbolLists } from './datafeed.js';
import { isServerMode } from './env.js';
import { CRYPTOCAP_IDS, cryptocapRow, searchCryptocap } from './cryptocap.js';
import { $, esc } from './util.js';
import { t, lang } from './i18n.js';
import {
  normalizeMoomooItem,
  sourceKeyOf,
  categoryOfRow,
  matchesSourceFilter,
  buildMetaParts,
} from './search-normalize.js';

const p = (full, ticker, name, exchange, type, category) => ({ full, ticker, name, exchange, type, category });
const POPULAR = [
  p('BINANCE:BTCUSDT', 'BTCUSDT', 'BTC / USDT', 'Binance', 'Crypto', 'crypto'),
  p('BINANCE:ETHUSDT', 'ETHUSDT', 'ETH / USDT', 'Binance', 'Crypto', 'crypto'),
  p('BINANCEF:BTCUSDT', 'BTCUSDT.P', t('feed.perpName', { base: 'BTC', quote: 'USDT' }), 'Binance Futures', 'Crypto perpetual', 'crypto'),
  p('COINBASE:BTC-USD', 'BTC-USD', 'BTC / USD', 'Coinbase', 'Crypto', 'crypto'),
  p('YAHOO:AAPL', 'AAPL', 'Apple Inc.', 'NASDAQ', 'Stock', 'stocks'),
  p('YAHOO:NVDA', 'NVDA', 'NVIDIA Corporation', 'NASDAQ', 'Stock', 'stocks'),
  p('YAHOO:TSLA', 'TSLA', 'Tesla, Inc.', 'NASDAQ', 'Stock', 'stocks'),
  p('YAHOO:SPY', 'SPY', 'SPDR S&P 500 ETF', 'NYSE Arca', 'ETF', 'funds'),
  p('YAHOO:QQQ', 'QQQ', 'Invesco QQQ (Nasdaq 100)', 'NASDAQ', 'ETF', 'funds'),
  p('YAHOO:^GSPC', '^GSPC', 'S&P 500', 'Index', 'Index', 'indices'),
  p('YAHOO:^IXIC', '^IXIC', 'NASDAQ Composite', 'Index', 'Index', 'indices'),
  p('YAHOO:^GDAXI', '^GDAXI', 'DAX', 'Index', 'Index', 'indices'),
  p('YAHOO:EURUSD=X', 'EURUSD=X', 'EUR / USD', 'Forex', 'Currency', 'forex'),
  p('YAHOO:USDJPY=X', 'USDJPY=X', 'USD / JPY', 'Forex', 'Currency', 'forex'),
  p('YAHOO:GC=F', 'GC=F', 'Gold Futures', 'COMEX', 'Futures', 'futures'),
  p('YAHOO:CL=F', 'CL=F', 'Crude Oil Futures', 'NYMEX', 'Futures', 'futures'),
  p('YAHOO:ES=F', 'ES=F', 'S&P 500 E-mini Futures', 'CME', 'Futures', 'futures'),
];

const TITLES = {
  open: t('search.title.open'), add: t('search.title.add'), compare: t('search.title.compare'), alert: t('search.title.alert'),
};

// Instrument types (and the words Index / Forex / Crypto in the exchange column) in the UI language.
// Display only: rows keep the English type, and English shows it as the source gives it.
const TYPE_KEYS = {
  stock: 'stock', equity: 'stock', 'common stock': 'stock', index: 'index', currency: 'currency',
  'physical currency': 'currency', forex: 'forex', futures: 'futures', future: 'futures', crypto: 'crypto',
  cryptocurrency: 'crypto', 'digital currency': 'crypto', 'crypto perpetual': 'cryptoPerp', fund: 'fund',
  'mutual fund': 'mutualFund', mutualfund: 'mutualFund', 'depositary receipt': 'depositary',
  'preferred stock': 'preferred', bond: 'bond', warrant: 'warrant',
};
function typeLabel(word) {
  const key = lang !== 'en' && TYPE_KEYS[String(word || '').toLowerCase()];
  return key ? t(`search.type.${key}`) : word;
}

/** Where a result's data comes from, shown uniformly across all exchanges. */
function sourceOf(r) {
  return sourceKeyOf(r.full, isServerMode());
}

// Short names traders know, for the long ones Yahoo returns.
const EXCHANGE_SHORT = {
  'Chicago Mercantile Exchange': 'CME', 'Chicago Board of Trade': 'CBOT', 'New York Commodity Exchange': 'COMEX',
  'New York Mercantile Exchange': 'NYMEX', 'BATS Trading': 'Cboe BZX', 'Zurich Stock Exchange': 'SIX',
  'Chicago Board Options Exchange': 'Cboe', 'Nasdaq GIDS': 'Nasdaq', 'NYSEArca': 'NYSE Arca', CCC: 'Crypto', CCY: 'Forex',
};
const shortExchange = (e) => EXCHANGE_SHORT[e] || e;

const norm = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** How well a result matches the query (higher first). */
function score(r, Q, lower) {
  const t = norm(String(r.ticker).replace(/\.P$/, '')); // BTCUSDT.P (perpetual) -> BTCUSDT
  const base = r.category === 'crypto' ? norm(String(r.name).split('/')[0]) : '';
  const name = String(r.name || '').toLowerCase();
  if (t === Q || r.alias) return 100;
  if (base && base === Q) return 92;
  // The query plus an exchange or type suffix: SAP.DE, BTC-USD, GC=F, 00700.HK.
  const root = norm(String(r.ticker).split(/[.=^-]/).filter(Boolean)[0]);
  if (r.category !== 'crypto' && root === Q) return 90;
  if (t.startsWith(Q)) return 75;
  if (name.startsWith(lower)) return 60;
  if (base && base.startsWith(Q)) return 55;
  if (name.includes(lower)) return 40;
  return 20;
}

/** One list from every source, best matches first; ties keep each source's own order. */
function mergeResults(lists, q) {
  const Q = norm(q), lower = q.toLowerCase();
  const all = lists.flatMap((list) => list.map((r, i) => ({ r, i, s: score(r, Q, lower) })));
  // Ties keep each source's own order, except prefix matches, where the shorter ticker wins.
  all.sort((a, b) => b.s - a.s || (a.s === 75 ? a.r.ticker.length - b.r.ticker.length : 0) || a.i - b.i);
  const seen = new Set();
  return all.map((x) => x.r).filter((r) => !seen.has(r.full) && seen.add(r.full)).slice(0, 60);
}

const RECENT_KEY = 'wl.recent';
const RECENT_MAX = 8;
const CAT_ORDER = ['all', 'stocks', 'crypto', 'funds', 'indices', 'forex', 'futures'];

function loadRecent() {
  try {
    const a = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch { return []; }
}

function saveRecent(list) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); } catch {}
}

function pushRecent(ticker) {
  const clean = String(ticker || '').trim();
  if (!clean || clean === '—') return;
  const next = loadRecent().filter((x) => x.toUpperCase() !== clean.toUpperCase());
  next.unshift(clean);
  saveRecent(next);
}

export const categoryOf = categoryOfRow;

/** Escape text and wrap case-insensitive query match in <mark class="sr-hl">. */
export function highlightText(text, query) {
  const str = String(text || '');
  const q = String(query || '').trim();
  if (!q) return esc(str);
  const idx = str.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return esc(str);
  return esc(str.slice(0, idx))
    + '<mark class="sr-hl">' + esc(str.slice(idx, idx + q.length)) + '</mark>'
    + esc(str.slice(idx + q.length));
}

export class SymbolSearch {
  constructor({ onSelect }) {
    this.onSelect = onSelect;
    this.el = $('#search-modal');
    this.input = $('#search-input');
    this.list = $('#search-results');
    this.clearBtn = $('#search-clear');
    this.spinEl = $('#search-spin');
    this.catsEl = $('#search-cats');
    this.srcTabsEl = $('#moomoo-src-tabs');
    this.recentEl = $('#search-recent');
    this.mode = 'open';
    this.category = 'all';
    this.source = 'all';
    this.crypto = [];
    this.yahoo = [];
    this.moomoo = [];
    this.moomooConnected = false;
    this.rows = [];
    this.active = 0;
    this.seq = 0;
    this.pendingCount = 0;
    this.yahooTimer = null;
    this.moomooTimer = null;

    this.input.addEventListener('input', () => this.query());
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    if (this.clearBtn) {
      this.clearBtn.addEventListener('click', () => {
        this.input.value = '';
        this.input.focus();
        this.query();
      });
    }
    if (this.catsEl) {
      this.catsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-cat]');
        if (!btn) return;
        this.setCategory(btn.dataset.cat);
        this.input.focus();
      });
    }
    if (this.srcTabsEl) {
      this.srcTabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-src]');
        if (!btn) return;
        this.setSource(btn.dataset.src);
        this.input.focus();
      });
    }
    if (this.recentEl) {
      this.recentEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        if (btn.dataset.clear) {
          saveRecent([]);
          this.renderRecent();
          this.input.focus();
          return;
        }
        const sym = btn.dataset.sym;
        if (!sym) return;
        this.input.value = sym;
        this.setCategory('all');
        this.query();
        this.input.focus();
      });
    }
    this.el.addEventListener('mousedown', (e) => { if (e.target === this.el) this.close(); });
    this.el.querySelector('.close').addEventListener('click', () => this.close());
    this.list.addEventListener('click', (e) => {
      const row = e.target.closest('[data-i]');
      if (!row) return;
      const idx = Number(row.dataset.i);
      if (this.mode !== 'open' && window.__wicklineToggleWatchlist && this.rows[idx]) {
        const symKey = this.rows[idx].full || this.rows[idx].symbol;
        const added = window.__wicklineToggleWatchlist(symKey);
        const b = row.querySelector('.wl-add-btn');
        if (b) {
          b.classList.toggle('added', added);
          b.setAttribute('aria-pressed', String(added));
          b.setAttribute('title', added ? 'Remove from watchlist' : 'Add to watchlist');
          b.innerHTML = added
            ? '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.5l2.5 2.5L10 3"/></svg>'
            : '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 2.5v7M2.5 6h7"/></svg>';
        }
        return;
      }
      this.pick(idx);
    });

    window.__wicklineSearchRefresh = () => { if (this.isOpen) this.query(); };
  }

  get isOpen() { return !this.el.hidden; }

  setCategory(cat) {
    this.category = CAT_ORDER.includes(cat) ? cat : 'all';
    if (this.catsEl) {
      this.catsEl.querySelectorAll('button[data-cat]').forEach((b) => {
        const on = b.dataset.cat === this.category;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', String(on));
      });
    }
    this.render(this.input.value.trim());
  }

  setSource(src) {
    this.source = String(src || 'all').toLowerCase();
    if (this.srcTabsEl) {
      this.srcTabsEl.querySelectorAll('button[data-src]').forEach((b) => {
        const on = b.dataset.src === this.source;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      });
    }
    this.render(this.input.value.trim());
  }

  setLoading(loading) {
    if (this.spinEl) this.spinEl.hidden = !loading;
  }

  renderRecent() {
    if (!this.recentEl) return;
    const q = this.input.value.trim();
    const list = loadRecent();
    const show = !q && list.length > 0;
    this.recentEl.hidden = !show;
    if (!show) return;
    this.recentEl.innerHTML =
      '<span class="sr-rec-label">Recent</span>' +
      '<div class="sr-rec-list">' +
        list.map((s) => `<button type="button" class="sr-rec-btn" data-sym="${esc(s)}">${esc(s)}</button>`).join('') +
      '</div>' +
      '<button type="button" class="sr-rec-clear" data-clear="1">Clear</button>';
  }

  open(mode = 'open', text = '') {
    this.mode = mode;
    this.el.hidden = false;
    this.el.querySelector('.search-title').textContent = TITLES[mode] || TITLES.open;
    this.input.value = text;
    if (text) this.setCategory('all');
    else this.setCategory(this.category);
    this.renderRecent();
    this.input.focus();
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
    this.query();
    warmSymbolLists();
  }

  query() {
    const q = this.input.value.trim();
    const seq = ++this.seq;
    clearTimeout(this.yahooTimer);
    clearTimeout(this.moomooTimer);
    if (this.clearBtn) this.clearBtn.hidden = !q;
    this.renderRecent();
    // Drop results for the previous text right away, so Enter never picks a stale row.
    this.crypto = [];
    this.yahoo = [];
    this.moomoo = [];
    this.pendingCount = 0;
    this.setLoading(false);
    this.render(q);

    const moomooProvider = typeof window.__wicklineMoomooSearch === 'function' ? window.__wicklineMoomooSearch : null;

    if (!q) {
      if (moomooProvider) {
        moomooProvider('')
          .then((res) => {
            if (seq !== this.seq) return;
            this.moomooConnected = Boolean(res?.connected);
            this.moomoo = Array.isArray(res?.items) ? res.items.map(normalizeMoomooItem) : [];
            this.render(q);
          })
          .catch(() => {
            if (seq !== this.seq) return;
            this.moomoo = [];
            this.render(q);
          });
      }
      return;
    }

    this.pendingCount = moomooProvider ? 3 : 2;
    this.setLoading(true);
    const doneOne = () => {
      if (seq !== this.seq) return;
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      if (this.pendingCount === 0) this.setLoading(false);
    };

    searchCrypto(q)
      .then((rows) => { if (seq === this.seq) { this.crypto = rows; this.render(q); } })
      .catch(() => { if (seq === this.seq) { this.crypto = []; this.render(q); } })
      .finally(doneOne);

    this.yahooTimer = setTimeout(() => {
      searchYahoo(q)
        .then((rows) => { if (seq === this.seq) { this.yahoo = rows; this.render(q); } })
        .catch(() => { if (seq === this.seq) { this.yahoo = []; this.render(q); } })
        .finally(doneOne);
    }, 200);

    if (moomooProvider) {
      this.moomooTimer = setTimeout(() => {
        moomooProvider(q)
          .then((res) => {
            if (seq !== this.seq) return;
            this.moomooConnected = Boolean(res?.connected);
            this.moomoo = Array.isArray(res?.items) ? res.items.slice(0, 12).map(normalizeMoomooItem) : [];
            this.render(q);
          })
          .catch(() => { if (seq === this.seq) { this.moomoo = []; this.render(q); } })
          .finally(doneOne);
      }, 200);
    }
  }

  render(q) {
    const cat = this.category;
    const srcFilter = this.source;
    const filterRow = (r) => {
      if (cat !== 'all' && categoryOfRow(r) !== cat) return false;
      if (!matchesSourceFilter(sourceOf(r).key, srcFilter)) return false;
      return true;
    };

    let rows = [];
    const sections = [];

    if (q) {
      rows = mergeResults([this.moomoo, this.yahoo, this.crypto, searchCryptocap(q)], q).filter(filterRow);
    } else {
      const moomooPop = this.moomoo.filter(filterRow);
      const basePop = POPULAR.filter(filterRow);
      const capPop = CRYPTOCAP_IDS.map(cryptocapRow).filter(filterRow);
      if (moomooPop.length) {
        sections.push({ index: rows.length, title: 'Moomoo' });
        rows.push(...moomooPop);
      }
      if (basePop.length) {
        sections.push({ index: rows.length, title: t('search.popular') });
        rows.push(...basePop);
      }
      if (capPop.length) {
        sections.push({ index: rows.length, title: t('search.cryptocap') });
        rows.push(...capPop);
      }
    }

    this.rows = rows;
    const wlSet = this.mode !== 'open' ? new Set(window.__wicklineWatchlist?.() || []) : null;
    const sectionAt = new Map(sections.map((s) => [s.index, s.title]));
    let html = '';

    rows.forEach((r, i) => {
      if (sectionAt.has(i)) html += `<div class="sr-section">${esc(sectionAt.get(i))}</div>`;
      const src = sourceOf(r);
      const exch = ['binance', 'coinbase', 'bybit', 'okx', 'cmc'].includes(src.key) ? '' : shortExchange(r.exchange);
      const typeTxt = typeLabel(r.type);
      const exchTxt = exch ? typeLabel(exch) : '';
      const metaParts = buildMetaParts({ typeTxt, exchTxt, sourceKey: src.key, sourceLabel: src.label }).map((part) => {
        if (part.kind === 'type') return `<span class="sr-type">${esc(part.text)}</span>`;
        if (part.kind === 'exch') return `<span class="sr-exch">${esc(part.text)}</span>`;
        return `<span class="sr-src-label" data-src="${part.key}" title="${esc(t('search.dataFrom', { source: part.text }))}">${esc(part.text)}</span>`;
      });

      let addBtnHtml = '';
      if (wlSet) {
        const symKey = r.full || r.symbol;
        const added = wlSet.has(symKey);
        const icon = added
          ? '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.5l2.5 2.5L10 3"/></svg>'
          : '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 2.5v7M2.5 6h7"/></svg>';
        addBtnHtml = `<button type="button" class="wl-add-btn${added ? ' added' : ''}" data-add-i="${i}" aria-pressed="${added}" title="${added ? 'Remove from watchlist' : 'Add to watchlist'}">${icon}</button>`;
      }

      html += `<div class="sr-row" role="option" data-i="${i}" data-src="${src.key}" data-cat="${categoryOfRow(r)}">
          <span class="sr-ticker">${highlightText(r.ticker, q)}</span>
          <span class="sr-name">${highlightText(r.name, q)}</span>
          <span class="sr-meta">${metaParts.join('<span class="sr-sep" aria-hidden="true">·</span>')}${addBtnHtml}</span>
        </div>`;
    });

    if (!rows.length) {
      let msg;
      if (srcFilter === 'moomoo' && !this.moomooConnected) {
        msg = 'Connect Moomoo in Settings → Data sources to browse Moomoo symbols';
      } else if (q) {
        msg = this.pendingCount > 0 ? t('search.searching') : `No symbols matching “${esc(q)}”${cat !== 'all' || srcFilter !== 'all' ? ' with current filters' : ''}`;
      } else {
        msg = (cat !== 'all' || srcFilter !== 'all') ? 'No popular symbols in this filter — type to search' : t('search.typeToSearch');
      }
      html = `<div class="sr-empty">${msg}</div>`;
    }
    this.list.innerHTML = html;
    this.active = this.firstVisibleIndex();
    this.highlight();
    // Enter was pressed before results arrived: take the best match now.
    if (this.pendingEnter && this.rows.length) { this.pendingEnter = false; this.pick(this.active); }
  }

  visibleIndices() {
    const out = [];
    this.list.querySelectorAll('.sr-row[data-i]').forEach((el) => {
      if (!el.hidden) out.push(Number(el.dataset.i));
    });
    return out;
  }

  firstVisibleIndex() {
    const vis = this.visibleIndices();
    return vis.length ? vis[0] : 0;
  }

  highlight() {
    this.list.querySelectorAll('.sr-row[data-i]').forEach((el) => {
      const on = !el.hidden && Number(el.dataset.i) === this.active;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', String(on));
      if (on) el.scrollIntoView({ block: 'nearest' });
    });
  }

  onKey(e) {
    if (e.key === 'Tab') {
      e.preventDefault();
      const idx = CAT_ORDER.indexOf(this.category);
      const next = CAT_ORDER[(idx + (e.shiftKey ? CAT_ORDER.length - 1 : 1)) % CAT_ORDER.length];
      this.setCategory(next);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const vis = this.visibleIndices();
      if (!vis.length) return;
      const pos = vis.indexOf(this.active);
      const nextPos = e.key === 'ArrowDown'
        ? Math.min((pos < 0 ? -1 : pos) + 1, vis.length - 1)
        : Math.max((pos < 0 ? 1 : pos) - 1, 0);
      this.active = vis[nextPos];
      this.highlight();
      e.preventDefault();
    } else if (e.key === 'Enter') {
      if (this.rows.length) this.pick(this.active);
      else if (this.input.value.trim()) {
        // Results may still be loading: wait briefly for them, then fall back to the raw text.
        this.pendingEnter = true;
        const text = this.input.value.trim();
        setTimeout(() => { if (this.pendingEnter && this.isOpen) { this.pendingEnter = false; this.pickRaw(text); } }, 2500);
      }
    } else if (e.key === 'Escape') { this.close(); e.stopPropagation(); }
  }

  pick(i) {
    const r = this.rows[i];
    if (!r) return;
    pushRecent(r.ticker);
    this.close();
    this.onSelect(r.full, this.mode);
  }

  pickRaw(text) {
    this.close();
    const clean = text.toUpperCase().replace(/\s+/g, '');
    pushRecent(clean.includes(':') ? clean.split(':').pop() : clean);
    const looksCrypto = /^[A-Z0-9]{2,12}(USDT|USDC|FDUSD|BTC|ETH|BNB)$/.test(clean);
    const full = clean.includes(':') ? clean : looksCrypto ? `BINANCE:${clean}` : `YAHOO:${clean}`;
    this.onSelect(full, this.mode);
  }

  close() {
    this.el.hidden = true;
    this.pendingEnter = false;
    this.setLoading(false);
    clearTimeout(this.yahooTimer);
    clearTimeout(this.moomooTimer);
  }
}
