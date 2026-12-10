// Runs before the page is drawn (a plain script in <head>, not a module): the saved light/dark
// theme, interface style (obsidian vs classic fallback), and user colors so first paint matches.
// A file of its own because the page's Content-Security-Policy allows no inline scripts.
try {
  const q = new URLSearchParams(location.search);
  const qMode = q.get('mode');
  const qStyle = q.get('style') || q.get('theme');
  const savedMode = JSON.parse(localStorage.getItem('wickline.theme') || 'null');
  const mode = (qMode === 'light' || qMode === 'dark') ? qMode : (savedMode === 'light' ? 'light' : 'dark');
  const savedStyle = JSON.parse(localStorage.getItem('wickline.uiStyle') || 'null');
  const style = (qStyle === 'classic' || qStyle === 'obsidian') ? qStyle : (savedStyle === 'classic' ? 'classic' : 'obsidian');
  document.documentElement.dataset.theme = mode;
  document.documentElement.dataset.uiStyle = style;
  const p = JSON.parse(localStorage.getItem('wickline.paint') || 'null');
  if (p && p.mode === mode && (!p.uiStyle || p.uiStyle === style)) {
    for (const k in p.vars) document.documentElement.style.setProperty(k, p.vars[k]);
  }
} catch {}
