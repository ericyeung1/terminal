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
    el.innerHTML =
      '<div class="mob-sheet-backdrop"></div>' +
      '<div class="mob-sheet-panel" role="dialog">' +
        '<div class="mob-sheet-grab" aria-hidden="true"><span></span></div>' +
        '<div class="mob-sheet-head"><b></b><button type="button" class="mob-sheet-x" aria-label="Close">\u2715</button></div>' +
        '<div class="mob-sheet-body"></div>' +
      '</div>';
    $('b', el).textContent = title;
    $('.mob-sheet-body', el).appendChild(node);
    $('.mob-sheet-backdrop', el).onclick = function () { closeSheet(); };
    $('.mob-sheet-x', el).onclick = function () { closeSheet(); };

    /* Swipe down on grabber or sheet header to dismiss one-handed */
    var panel = $('.mob-sheet-panel', el);
    var startY = null;
    var onDown = function (e) {
      if (e.target.closest('button')) return;
      startY = e.clientY;
      panel.style.transition = 'none';
    };
    var onMove = function (e) {
      if (startY == null) return;
      var dy = Math.max(0, e.clientY - startY);
      panel.style.transform = dy ? ('translateY(' + dy + 'px)') : '';
    };
    var onUp = function (e) {
      if (startY == null) return;
      var dy = e.clientY - startY;
      startY = null;
      panel.style.transition = '';
      if (dy > 65) closeSheet();
      else panel.style.transform = '';
    };
    $('.mob-sheet-grab', el).addEventListener('pointerdown', onDown);
    $('.mob-sheet-head', el).addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);

    document.body.appendChild(el);
    sheet = el;
    history.pushState({ mobSheet: 1 }, '');
  }
  window.addEventListener('popstate', function () { if (sheet) closeSheet(true); });

  var STAR_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg>';
  var renderMobileFavs = null;

  function grid(items) {
    var g = document.createElement('div');
    g.className = 'mob-grid';
    items.forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'mob-chip' + (it.on ? ' on' : '') + (it.fav ? ' has-star' : '');
      b.innerHTML = it.html;
      b.onclick = function () { closeSheet(); setTimeout(it.run, 30); };
      if (!it.fav) {
        g.appendChild(b);
        return;
      }
      var wrap = document.createElement('div');
      wrap.className = 'mob-chip-wrap';
      var star = document.createElement('button');
      star.type = 'button';
      star.className = 'mob-chip-star' + (it.fav.on ? ' on' : '');
      star.innerHTML = STAR_SVG;
      var syncStar = function (on) {
        star.classList.toggle('on', on);
        star.setAttribute('aria-pressed', String(on));
        var lbl = (on ? 'Unpin ' : 'Pin ') + it.fav.label;
        star.setAttribute('aria-label', lbl);
        star.title = lbl;
      };
      syncStar(!!it.fav.on);
      star.onclick = function (e) {
        e.stopPropagation();
        var nowOn = !!it.fav.toggle();
        syncStar(nowOn);
        if (renderMobileFavs) renderMobileFavs(true);
      };
      wrap.appendChild(b);
      wrap.appendChild(star);
      g.appendChild(wrap);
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

  var GROUP_TITLES = {
    lines: 'Lines',
    levels: 'Levels & VWAP',
    shapes: 'Shapes & Text',
    fib: 'Fib & Measure',
    positions: 'Positions',
    symbols: 'Markers',
  };

  function drawSheet() {
    var wrap = document.createElement('div');
    var api = window.__wicklineDrawApi;
    var cur = api ? api.current() : { tool: 'cursor', magnet: 'off' };
    var actionItems = [];
    [['undo-btn', 'Undo'], ['redo-btn', 'Redo'], ['magnet-btn', 'Magnet' + (cur.magnet && cur.magnet !== 'off' ? ' · ' + cur.magnet : '')], ['clear-drawings', 'Clear all']].forEach(function (p) {
      var el = document.getElementById(p[0]);
      if (el && !el.disabled) {
        actionItems.push({
          html: el.innerHTML + '<span>' + esc(p[1]) + '</span>',
          on: p[0] === 'magnet-btn' && el.classList.contains('on'),
          run: function () { el.click(); },
        });
      }
    });

    if (api && api.groups) {
      var groups = api.groups();
      var cursorGroup = groups.filter(function (g) { return g.id === 'cursor'; })[0];
      var topRow = [];
      if (cursorGroup && cursorGroup.tools[0]) {
        var ct = cursorGroup.tools[0];
        topRow.push({ html: ct.icon + '<span>' + esc(ct.label) + '</span>', on: cur.tool === ct.id, run: function () { api.select(ct.id); } });
      }
      wrap.appendChild(grid(topRow.concat(actionItems)));
      groups.forEach(function (g) {
        if (g.id === 'cursor') return;
        wrap.appendChild(sub(GROUP_TITLES[g.id] || g.id));
        wrap.appendChild(grid(g.tools.map(function (tool) {
          return {
            html: tool.icon + '<span>' + esc(tool.label) + '</span>',
            on: cur.tool === tool.id,
            run: function () { api.select(tool.id); },
            fav: api.toggleFavorite ? {
              on: api.hasFavorite(tool.id),
              label: tool.label,
              toggle: function () { return api.toggleFavorite(tool.id); },
            } : null,
          };
        })));
      });
    } else {
      var items = [];
      [].slice.call(document.querySelectorAll('#toolbar button[data-tool]')).forEach(function (b) {
        items.push({ html: b.innerHTML + '<span>' + esc(labelOf(b, b.dataset.tool)) + '</span>', on: b.classList.contains('on'), run: function () { b.click(); } });
      });
      wrap.appendChild(grid(items.concat(actionItems)));
    }
    openSheet('Draw', wrap);
  }

  var MORE_ICONS = {
    'goto-btn': '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M12 14l2 2-2 2"/></svg>',
    'log-btn': '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19h16M4 19V5"/><path d="M6 17c1-7 5-10 13-11"/></svg>',
    'ext-btn': '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    'fg-btn': '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-5"/><circle cx="12" cy="17" r="1.5" fill="currentColor"/></svg>',
  };

  var MORE_GROUPS = [
    {
      title: 'Chart Actions',
      items: [['compare-btn', 'Compare'], ['alert-btn', 'Alert'], ['rp-btn', 'Replay'], ['rp-top-reports', 'Reports'],
        ['goto-btn', 'Go to'], ['log-btn', 'Log scale'], ['ext-btn', 'Ext hours'], ['layout-btn', 'Layout'], ['shot-btn', 'Screenshot']],
    },
    {
      title: 'Market Tools',
      items: [['tr-btn', 'Trade'], ['sc-btn', 'Screener'], ['sm-btn', 'Smart Money'], ['nw-btn', 'News'], ['op-btn', 'Options'],
        ['hm-btn', 'Heatmap'], ['st-btn', 'Strategy'], ['ed-btn', 'Script editor'], ['fg-btn', 'Fear & Greed'], ['risk-btn', 'Risk calc']],
    },
    {
      title: 'Display & Settings',
      items: [['settings-btn', 'Settings']],
    },
  ];

  var MORE_LABEL_MAP = {};
  MORE_GROUPS.forEach(function (grp) {
    grp.items.forEach(function (p) { MORE_LABEL_MAP[p[0]] = p[1]; });
  });

  function actionIconHtml(id, el) {
    if (MORE_ICONS[id]) return MORE_ICONS[id];
    var svg = el && el.querySelector('svg');
    return svg ? svg.outerHTML : '';
  }

  function moreSheet() {
    var wrap = document.createElement('div');
    var favAct = window.__wicklineFavActions;
    MORE_GROUPS.forEach(function (grp, idx) {
      var items = [];
      grp.items.forEach(function (p) {
        var el = document.getElementById(p[0]);
        if (!el || el.hidden) return;
        var svg = actionIconHtml(p[0], el);
        items.push({
          html: svg + '<span>' + esc(p[1]) + '</span>',
          on: el.classList.contains('on'),
          run: function () { el.click(); },
          fav: favAct ? {
            on: favAct.has(p[0]),
            label: p[1],
            toggle: function () { return favAct.toggle(p[0]); },
          } : null,
        });
      });
      if (!items.length) return;
      var h = sub(grp.title);
      if (idx === 0) h.style.marginTop = '4px';
      wrap.appendChild(h);
      wrap.appendChild(grid(items));
    });
    openSheet('More', wrap);
  }

  function build() {
    /* Slim read-only top status strip on Chart view (no reaching required) */
    var top = document.createElement('header');
    top.className = 'mob-top';
    top.setAttribute('aria-label', 'Active symbol quote');
    top.innerHTML =
      '<div class="mob-top-left">' +
        '<button type="button" class="mob-drawer-btn" id="mob-drawer-btn" aria-label="Open navigation menu"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg></button>' +
        '<b id="mob-top-sym">Symbol</b>' +
        '<span class="mob-top-tf" id="mob-top-tf">1H</span>' +
      '</div>' +
      '<div class="mob-quote" id="mob-quote" aria-live="off">' +
        '<span class="mob-q-price" id="mob-q-price"></span>' +
        '<span class="mob-q-chg" id="mob-q-chg"></span>' +
      '</div>';
    document.body.appendChild(top);
    var mobDrawerBtn = $('#mob-drawer-btn', top);
    if (mobDrawerBtn) mobDrawerBtn.onclick = function () { if (window.__wicklineToggleDrawer) window.__wicklineToggleDrawer(true); };

    /* One-handed Bottom Chart Dock: all chart controls directly above the bottom nav */
    var dock = document.createElement('div');
    dock.className = 'mob-dock';
    dock.setAttribute('role', 'toolbar');
    dock.setAttribute('aria-label', 'Chart controls');
    dock.innerHTML =
      '<div class="mob-dock-left">' +
        '<button type="button" class="mob-sym-btn" data-a="sym" aria-label="Change symbol"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16 16l4.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><b id="mob-sym">Symbol</b></button>' +
        '<button type="button" class="mob-tf-btn" id="mob-tf-btn" data-a="tf" aria-haspopup="true" aria-expanded="false" aria-label="Change timeframe"><span id="mob-tf">1H</span><svg viewBox="0 0 10 6" width="8" height="5" aria-hidden="true"><path d="M1 4.5l4-3.5 4 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '</div>' +
      '<div class="mob-fav-strip" id="mob-fav-strip" role="group" aria-label="Pinned favorites" hidden></div>' +
      '<div class="mob-dock-right">' +
        '<button type="button" class="mob-icon-btn" data-a="ind" title="Indicators" aria-label="Indicators"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3 17l5-6 4 4 8-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
        '<button type="button" class="mob-icon-btn" data-a="draw" title="Draw" aria-label="Drawing tools"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 20l4-1L19 8l-3-3L5 16z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg></button>' +
        '<button type="button" class="mob-icon-btn" data-a="more" title="More" aria-label="More tools"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg></button>' +
      '</div>';
    document.body.appendChild(dock);

    var favStrip = $('#mob-fav-strip', dock);
    var lastFavSig = '';
    var hookedToolFavs = false;
    var hookedActFavs = false;

    function syncFavStripStates() {
      if (!favStrip || favStrip.hidden) return;
      var curTool = (window.__wicklineDrawApi && window.__wicklineDrawApi.current().tool) || 'cursor';
      [].slice.call(favStrip.querySelectorAll('[data-fav-tool]')).forEach(function (b) {
        b.classList.toggle('on', b.dataset.favTool === curTool);
      });
      [].slice.call(favStrip.querySelectorAll('[data-fav-act]')).forEach(function (b) {
        var el = document.getElementById(b.dataset.favAct);
        b.hidden = !el || el.hidden;
        if (el) b.classList.toggle('on', el.classList.contains('on'));
      });
    }

    function renderFavStrip(force) {
      if (!favStrip) return;
      var api = window.__wicklineDrawApi;
      var favAct = window.__wicklineFavActions;
      if (!hookedToolFavs && api && api.onFavoritesChange) {
        hookedToolFavs = true;
        api.onFavoritesChange(function () { renderFavStrip(true); });
      }
      if (!hookedActFavs && favAct && favAct.onChange) {
        hookedActFavs = true;
        favAct.onChange(function () { renderFavStrip(true); });
      }
      var tools = (api && api.favorites) ? api.favorites() : [];
      var acts = (favAct && favAct.list) ? favAct.list() : [];
      var sig = tools.join(',') + '|' + acts.join(',');
      if (!force && sig === lastFavSig) {
        syncFavStripStates();
        return;
      }
      lastFavSig = sig;
      var frag = document.createDocumentFragment();
      var count = 0;
      tools.forEach(function (id) {
        var meta = api && api.toolMeta ? api.toolMeta(id) : null;
        if (!meta) return;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mob-fav-btn';
        btn.dataset.favTool = id;
        btn.title = meta.label;
        btn.setAttribute('aria-label', meta.label);
        btn.innerHTML = meta.icon;
        frag.appendChild(btn);
        count++;
      });
      acts.forEach(function (id) {
        if (!MORE_LABEL_MAP[id]) return;
        var el = document.getElementById(id);
        if (!el) return;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mob-fav-btn';
        btn.dataset.favAct = id;
        btn.title = MORE_LABEL_MAP[id];
        btn.setAttribute('aria-label', MORE_LABEL_MAP[id]);
        btn.innerHTML = actionIconHtml(id, el);
        btn.hidden = el.hidden;
        frag.appendChild(btn);
        count++;
      });
      favStrip.replaceChildren(frag);
      favStrip.hidden = count === 0;
      dock.classList.toggle('has-favs', count > 0);
      syncFavStripStates();
    }
    renderMobileFavs = renderFavStrip;

    favStrip.addEventListener('click', function (e) {
      var btn = e.target.closest('button');
      if (!btn) return;
      closeTfPop();
      if (btn.dataset.favTool && window.__wicklineDrawApi) {
        window.__wicklineDrawApi.select(btn.dataset.favTool);
      } else if (btn.dataset.favAct) {
        var el = document.getElementById(btn.dataset.favAct);
        if (el) el.click();
        setTimeout(syncFavStripStates, 40);
      }
    });

    /* Thumb-level inline timeframe picker popover anchored right above the Chart Dock */
    var tfPop = document.createElement('div');
    tfPop.id = 'mob-tf-pop';
    tfPop.className = 'mob-tf-pop';
    tfPop.hidden = true;
    tfPop.setAttribute('role', 'dialog');
    tfPop.setAttribute('aria-label', 'Select timeframe');
    document.body.appendChild(tfPop);

    function closeTfPop() {
      if (tfPop.hidden) return;
      tfPop.hidden = true;
      var btn = $('#mob-tf-btn');
      if (btn) { btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
    }

    function renderTfPop() {
      var btns = [].slice.call(document.querySelectorAll('#tf-group button'));
      if (!btns.length) return;
      tfPop.innerHTML = '';
      btns.forEach(function (b) {
        var txt = (b.textContent || '').trim();
        var isMore = !txt || b.classList.contains('tf-more') || /more/i.test(b.getAttribute('aria-label') || '');
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mob-tf-chip' + (b.classList.contains('on') ? ' on' : '') + (isMore ? ' more' : '');
        chip.textContent = isMore ? 'Type ▾' : txt;
        chip.setAttribute('aria-label', isMore ? 'More timeframes and chart type' : ('Timeframe ' + txt));
        chip.onclick = function () {
          closeTfPop();
          if (isMore) tfSheet();
          else { b.click(); setTimeout(syncQuote, 40); }
        };
        tfPop.appendChild(chip);
      });
    }

    function toggleTfPop() {
      if (!tfPop.hidden) { closeTfPop(); return; }
      renderTfPop();
      tfPop.hidden = false;
      var btn = $('#mob-tf-btn');
      if (btn) { btn.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); }
    }

    document.addEventListener('pointerdown', function (e) {
      if (tfPop.hidden) return;
      if (e.target.closest('#mob-tf-pop, #mob-tf-btn')) return;
      closeTfPop();
    }, true);

    dock.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-a]');
      if (!b) return;
      var a = b.dataset.a;
      if (a !== 'tf') closeTfPop();
      if (a === 'sym') { var s = $('#symbol-btn'); if (s) s.click(); }
      else if (a === 'ind') { var i = $('#ind-btn'); if (i) i.click(); }
      else if (a === 'tf') toggleTfPop();
      else if (a === 'draw') drawSheet();
      else if (a === 'more') moreSheet();
    });

    /* Active drawing bar swaps cleanly in-place over .mob-dock (keeps strictly 2 bars at bottom) */
    var pill = document.createElement('div');
    pill.id = 'mob-draw-pill';
    pill.className = 'mob-draw-pill';
    pill.hidden = true;
    pill.innerHTML =
      '<span class="mob-draw-dot" aria-hidden="true"></span>' +
      '<span class="mob-draw-msg"></span>' +
      '<button type="button" class="mob-draw-act" data-da="undo" aria-label="Undo drawing">Undo</button>' +
      '<button type="button" class="mob-draw-cancel" data-da="cancel" aria-label="Cancel drawing">Done</button>';
    pill.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-da]');
      if (!btn) return;
      if (btn.dataset.da === 'undo') {
        var u = document.getElementById('undo-btn');
        if (u && !u.disabled) u.click();
      } else if (btn.dataset.da === 'cancel') {
        if (window.__wicklineDrawApi) window.__wicklineDrawApi.cancel();
        else { var c = document.querySelector('#toolbar button[data-tool="cursor"]'); if (c) c.click(); }
      }
    });
    document.body.appendChild(pill);

    function syncDrawPill(detail) {
      var info = detail || (window.__wicklineDrawApi && window.__wicklineDrawApi.current()) || { tool: 'cursor' };
      var active = !!info.tool && info.tool !== 'cursor';
      var drawBtn = dock.querySelector('.mob-icon-btn[data-a="draw"]');
      if (drawBtn) drawBtn.classList.toggle('on', active);
      pill.hidden = !active;
      dock.classList.toggle('draw-active', active);
      if (active) closeTfPop();
      if (!active) return;
      var hint = info.points === 1
        ? 'Tap chart to place'
        : info.pending
          ? (info.step === 2 ? 'Tap 3rd point' : 'Tap 2nd point')
          : 'Tap or drag on chart';
      pill.querySelector('.mob-draw-msg').textContent = (info.label || info.tool) + ' · ' + hint;
      var undoBtn = document.getElementById('undo-btn');
      pill.querySelector('[data-da="undo"]').hidden = !undoBtn || undoBtn.disabled;
    }
    window.addEventListener('wickline:tool', function (e) { syncDrawPill(e.detail); syncFavStripStates(); });

    /* Keep OHLC and indicator values readable on mobile: expand the chart legend once per
       page load (a collapsed state may have been saved), instead of hiding the values. */
    var legendHandled = false;
    function ensureLegendExpanded() {
      if (legendHandled || innerWidth > 640) return;
      var collapsed = document.querySelector('.cell .lg-toggle[aria-expanded="false"]');
      if (collapsed && !collapsed.hidden) {
        legendHandled = true;
        collapsed.click();
      } else if (document.querySelector('.cell .lg-toggle[aria-expanded="true"]')) {
        legendHandled = true;
      }
    }

    function syncQuote() {
      var t = $('#symbol-ticker'), s = $('#mob-sym'), ts = $('#mob-top-sym');
      var symTxt = t && t.textContent.trim() ? t.textContent.trim().slice(0, 12) : '';
      if (symTxt) {
        if (s) s.textContent = symTxt;
        if (ts) ts.textContent = symTxt;
      }
      var onTf = $('#tf-group .on'), tfTxt = onTf && onTf.textContent.trim() ? onTf.textContent.trim() : '';
      if (tfTxt) {
        var m = $('#mob-tf'), tm = $('#mob-top-tf');
        if (m) m.textContent = tfTxt;
        if (tm) tm.textContent = tfTxt;
      }
      var pEl = $('#mob-q-price'), cEl = $('#mob-q-chg');
      if (!pEl || !cEl) return;
      var activeRow = document.querySelector('#wl-rows .wl-row.active, #wl-rows .wl-row.on');
      var priceTxt = '', chgTxt = '', dir = '';
      if (activeRow) {
        var pe = activeRow.querySelector('.wl-price .wl-val') || activeRow.querySelector('.wl-price');
        var ceWrap = activeRow.querySelector('.wl-chg');
        var ce = activeRow.querySelector('.wl-chg .wl-val') || ceWrap;
        priceTxt = pe ? (pe.textContent || '').trim() : '';
        chgTxt = ce ? (ce.textContent || '').trim() : '';
        if (ceWrap) dir = ceWrap.classList.contains('up') ? 'up' : ceWrap.classList.contains('down') ? 'down' : '';
      }
      if (!priceTxt || priceTxt === '—') {
        var m2 = (document.title || '').match(/\s([\d,]+(?:\.\d+)?)\s([▲▼])([\d.]+%)/);
        if (m2) {
          priceTxt = m2[1];
          dir = m2[2] === '▲' ? 'up' : 'down';
          chgTxt = (dir === 'up' ? '+' : '-') + m2[3];
        }
      }
      pEl.textContent = priceTxt && priceTxt !== '—' ? priceTxt : '';
      cEl.textContent = chgTxt && chgTxt !== '—' ? chgTxt : '';
      cEl.className = 'mob-q-chg' + (dir ? ' ' + dir : '');
    }

    if (innerWidth <= 640) renderFavStrip(true);
    setInterval(function () {
      if (innerWidth > 640 || document.hidden) return;
      syncQuote();
      renderFavStrip(false);
      ensureLegendExpanded();
    }, 500);
  }
  if (document.body) build(); else document.addEventListener('DOMContentLoaded', build);

  /* mob-follow-symbol + mob-recent-search: observe #symbol-ticker changes instead of polling every 300ms/600ms */
  (function () {
    var KEY = 'wl.recent', MAX = 8;
    function load() { try { var a = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
    function save(a) { try { localStorage.setItem(KEY, JSON.stringify(a.slice(0, MAX))); } catch (e) {} }
    function push(sym) {
      if (!sym || sym === '\u2014') return;
      var a = load().filter(function (x) { return x.toUpperCase() !== sym.toUpperCase(); });
      a.unshift(sym);
      save(a);
    }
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
    var last = '';
    function onTickerChange() {
      var t = document.getElementById('symbol-ticker');
      var v = t ? t.textContent.trim() : '';
      if (!v || v === last) return;
      if (last) toChart();
      last = v;
      push(v);
    }
    function attachTickerObserver() {
      var t = document.getElementById('symbol-ticker');
      if (!t) return;
      onTickerChange();
      if (window.MutationObserver) {
        new MutationObserver(onTickerChange).observe(t, { childList: true, characterData: true, subtree: true });
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachTickerObserver);
    else attachTickerObserver();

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

    var modal = document.getElementById('search-modal');
    var input = document.getElementById('search-input');
    if (!modal || !input) return;
    new MutationObserver(function () {
      if (!modal.hidden && innerWidth <= 640) setTimeout(function () { input.focus(); }, 80);
    }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
  })();
})();

// Mobile primary navigation: reuses the existing desktop controls rather than duplicating business logic.
(() => {
  const nav = document.getElementById('mobile-bottom-nav');
  if (!nav) return;

  const actions = {
    search: () => document.getElementById('symbol-btn')?.click(),
    tools: () => document.getElementById('tools-btn')?.click(),
    replay: () => document.getElementById('rp-btn')?.click(),
    trade: () => document.getElementById('tr-btn')?.click(),
    risk: () => document.getElementById('risk-btn')?.click(),
    focus: (button) => {
      const enabled = document.body.classList.toggle('mobile-focus');
      button.setAttribute('aria-pressed', String(enabled));
    }
  };

  nav.addEventListener('click', (event) => {
    const button = event.target.closest('.mobile-nav-btn');
    if (!button) return;
    actions[button.dataset.mobileAction]?.(button);
  });
})();
