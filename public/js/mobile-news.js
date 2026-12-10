// Phone tool panels: marks <body> with .tool-open while any panel is open (the chart dock hides then),
// and drives the News | Calendar switch. Only the panels' own hidden attribute is watched, so page
// updates such as live quotes never trigger any work here.
(function () {
  var panels = [].slice.call(document.querySelectorAll('.editor'));
  function sync() {
    var open = panels.some(function (p) { return !p.hidden; });
    document.body.classList.toggle('tool-open', open);
  }
  if (window.MutationObserver) {
    var obs = new MutationObserver(sync);
    panels.forEach(function (p) { obs.observe(p, { attributes: true, attributeFilter: ['hidden'] }); });
  }
  sync();
})();

// Phone layout of the News panel: a News | Calendar switch, so each gets the whole screen.
(function () {
  var news = document.getElementById('news');
  if (!news) return;
  news.addEventListener('click', function (e) {
    if (e.target.closest('[data-nwclose]')) {
      var close = document.getElementById('nw-close');
      if (close) close.click();
      return;
    }
    var b = e.target.closest('[data-nwpane]');
    if (!b || !news.contains(b)) return;
    news.classList.toggle('nw-show-cal', b.dataset.nwpane === 'cal');
    [].slice.call(news.querySelectorAll('[data-nwpane]')).forEach(function (x) {
      x.classList.toggle('on', x === b);
      x.setAttribute('aria-selected', String(x === b));
    });
  });
})();
