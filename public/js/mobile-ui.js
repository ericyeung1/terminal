(function () {
  if (window.__mobUi) return;
  window.__mobUi = true;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var sheet = null;
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function closeSheet(fromPop) {
    if (!sheet) return;
    sheet.remove(); sheet = null;
    if (!fromPop && history.state && history.state.mobSheet) history.back();
  }
  function openSheet(title, node) {
    closeSheet();
    var el = document.createElement('div');
    el.className = 'mob-sheet';
    el.innerHTML = '<div class="mob-sheet-backdrop"></div><div class="mob-sheet-panel" role="dialog"><div class="mob-sheet-head"><b></b><button type="button" class="mob-sheet-x" aria-label="Close">\u2715</button></div><div class="mob-sheet-body"></div></div>';
    $('b', el).textContent = title;
    $('.mob-sheet-body', el).appendChild(node);
    $('.mob-sheet-backdrop', el).onclick = function () { closeSheet(); };
    $('.mob-sheet-x', el).onclick = function () { closeSheet(); };
    document.body.appendChild(el);
    sheet = el;
    history.pushState({ mobSheet: 1 }, '');
  }
  window.addEventListener('popstate', function () { if (sheet) closeSheet(true); });

  function grid(items) {
    var g = document.createElement('div');
    g.className = 'mob-grid';
    items.forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'mob-chip' + (it.on ? ' on' : '');
      b.innerHTML = it.html;
      b.onclick = function () { closeSheet(); setTimeout(it.run, 30); };
      g.appendChild(b);
    });
    return g;
  }
  function sub(text) { var h = document.createElement('div'); h.className = 'mob-sub'; h.textContent = text; return h; }
  function labelOf(el, fb) { return (el.getAttribute('title') || el.getAttribute('aria-label') || fb || '').split(' (')[0].split(':')[0]; }

  function tfSheet() {
    var wrap = document.createElement('div');
    var btns = [].slice.call(document.querySelectorAll('#tf-group button'));
    wrap.appendChild(grid(btns.map(function (b) {
      return { html: esc((b.textContent || '').trim() || '\u25BE More'), on: b.classList.contains('on'), run: function () { b.click(); } };
    })));
    var sel = $('#chart-type');
    if (sel) {
      wrap.appendChild(sub('Chart type'));
      wrap.appendChild(grid([].slice.call(sel.options).map(function (o) {
        return { html: esc(o.textContent), on: o.selected, run: function () { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); } };
      })));
    }
    openSheet('Timeframe', wrap);
  }

  function drawSheet() {
    var items = [];
    [].slice.call(document.querySelectorAll('#toolbar button[data-tool]')).forEach(function (b) {
      items.push({ html: b.innerHTML + '<span>' + esc(labelOf(b, b.dataset.tool)) + '</span>', run: function () { b.click(); } });
    });
    [['undo-btn', 'Undo'], ['redo-btn', 'Redo'], ['magnet-btn', 'Magnet'], ['clear-drawings', 'Clear all']].forEach(function (p) {
      var el = document.getElementById(p[0]);
      if (el && !el.disabled) items.push({ html: el.innerHTML + '<span>' + p[1] + '</span>', run: function () { el.click(); } });
    });
    var wrap = document.createElement('div');
    wrap.appendChild(grid(items));
    openSheet('Draw', wrap);
  }

  var MORE = [['compare-btn', 'Compare'], ['alert-btn', 'Alert'], ['rp-btn', 'Replay'], ['rp-top-reports', 'Reports'], ['tr-btn', 'Trade'],
    ['sc-btn', 'Screener'], ['nw-btn', 'News'], ['op-btn', 'Options'], ['hm-btn', 'Heatmap'], ['st-btn', 'Strategy'], ['ed-btn', 'Script editor'],
    ['layout-btn', 'Layout'], ['goto-btn', 'Go to'], ['ext-btn', 'Ext hours'], ['log-btn', 'Log scale'], ['fg-btn', 'Fear & Greed'],
    ['settings-btn', 'Settings'], ['appearance-btn', 'Colors'], ['theme-btn', 'Light/Dark'], ['shot-btn', 'Screenshot']];
  function moreSheet() {
    var items = [];
    MORE.forEach(function (p) {
      var el = document.getElementById(p[0]);
      if (!el || el.hidden) return;
      var svg = el.querySelector('svg');
      items.push({ html: (svg ? svg.outerHTML : '<b>' + esc(p[1].slice(0, 2)) + '</b>') + '<span>' + esc(p[1]) + '</span>', run: function () { el.click(); } });
    });
    var wrap = document.createElement('div');
    wrap.appendChild(grid(items));
    openSheet('More', wrap);
  }

  function build() {
    var bar = document.createElement('div');
    bar.className = 'mob-actions';
    bar.innerHTML =
      '<button type="button" data-a="sym"><svg viewBox="0 0 24 24" width="20" height="20"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16 16l4.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span id="mob-sym">Symbol</span></button>' +
      '<button type="button" data-a="tf"><b id="mob-tf">1D</b><span>Interval</span></button>' +
      '<button type="button" data-a="ind"><svg viewBox="0 0 24 24" width="20" height="20"><path d="M3 17l5-6 4 4 8-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Indicators</span></button>' +
      '<button type="button" data-a="draw"><svg viewBox="0 0 24 24" width="20" height="20"><path d="M4 20l4-1L19 8l-3-3L5 16z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg><span>Draw</span></button>' +
      '<button type="button" data-a="more"><svg viewBox="0 0 24 24" width="20" height="20"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg><span>More</span></button>';
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-a]');
      if (!b) return;
      var a = b.dataset.a;
      if (a === 'sym') { var s = $('#symbol-btn'); if (s) s.click(); }
      else if (a === 'ind') { var i = $('#ind-btn'); if (i) i.click(); }
      else if (a === 'tf') tfSheet();
      else if (a === 'draw') drawSheet();
      else if (a === 'more') moreSheet();
    });
    document.body.appendChild(bar);
    setInterval(function () {
      var t = $('#symbol-ticker'), s = $('#mob-sym');
      if (t && s && t.textContent.trim()) s.textContent = t.textContent.trim().slice(0, 10);
      var on = $('#tf-group .on'), m = $('#mob-tf');
      if (on && m && on.textContent.trim()) m.textContent = on.textContent.trim();
    }, 800);
  }
  if (document.body) build(); else document.addEventListener('DOMContentLoaded', build);

  /* mob-follow-symbol: after a search pick, leave the Watchlist overlay and show the chart */
  (function () {
    var last = '';
    function toChart() {
      if (innerWidth > 640 || !document.body.classList.contains('wl-open')) return;
      var btns = [].slice.call(document.querySelectorAll('.mob-nav button'));
      var chartBtn = btns.filter(function (b) { return /chart/i.test(b.textContent); })[0];
      if (chartBtn) chartBtn.click();
      setTimeout(function () {
        document.body.classList.remove('wl-open');
        btns.forEach(function (b) { b.classList.toggle('on', b === chartBtn); });
        window.dispatchEvent(new Event('resize'));
      }, 60);
    }
    setInterval(function () {
      var t = document.getElementById('symbol-ticker');
      var v = t ? t.textContent.trim() : '';
      if (v && last && v !== last) toChart();
      if (v) last = v;
    }, 300);
  })();

  /* mob-search-to-chart: the Search tab leaves the Watchlist view first, so a picked symbol is visible */
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.mob-nav button[data-mob="search"]');
    if (!b) return;
    document.body.classList.remove('wl-open');
    var w = document.getElementById('wl-btn');
    if (w) w.classList.remove('on');
    if (window.__wlMobNavSync) window.__wlMobNavSync();
    window.dispatchEvent(new Event('resize'));
  }, true);

  /* mob-no-contextmenu: no right-click / long-press menu on the chart for touch screens */
  document.addEventListener('contextmenu', function (e) {
    var touch = (window.matchMedia && matchMedia('(pointer: coarse)').matches) || innerWidth <= 640;
    if (!touch) return;
    var t = e.target;
    if (t && t.closest && t.closest('#charts, .charts')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  /* mob-recent-search: recent symbols above the search results, phones only */
  (function () {
    var KEY = 'wl.recent', MAX = 8;
    function load() { try { var a = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
    function save(a) { try { localStorage.setItem(KEY, JSON.stringify(a.slice(0, MAX))); } catch (e) {} }
    function push(sym) {
      if (!sym || sym === '\u2014') return;
      var a = load().filter(function (x) { return x !== sym; });
      a.unshift(sym);
      save(a);
    }
    var last = '';
    setInterval(function () {
      var t = document.getElementById('symbol-ticker');
      var v = t ? t.textContent.trim() : '';
      if (v && v !== last) { last = v; push(v); }
    }, 600);

    var modal = document.getElementById('search-modal');
    var input = document.getElementById('search-input');
    var res = document.getElementById('search-results');
    if (!modal || !input || !res || !res.parentNode) return;
    var box = document.createElement('div');
    box.id = 'mob-recent';
    box.hidden = true;
    res.parentNode.insertBefore(box, res);

    function render() {
      var list = load();
      var show = innerWidth <= 640 && !input.value.trim() && list.length > 0;
      box.hidden = !show;
      if (!show) return;
      box.innerHTML = '<div class="mob-recent-head"><span>Recent</span><button type="button" data-clear="1">Clear</button></div><div class="mob-recent-list"></div>';
      var wrap = box.querySelector('.mob-recent-list');
      list.forEach(function (s) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'mob-recent-chip';
        b.textContent = s;
        b.dataset.s = s;
        wrap.appendChild(b);
      });
    }
    box.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.clear) { save([]); render(); return; }
      input.value = b.dataset.s;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    input.addEventListener('input', render);
    new MutationObserver(function () {
      if (!modal.hidden) { render(); setTimeout(function () { if (innerWidth <= 640) input.focus(); }, 80); }
    }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
  })();
})();
