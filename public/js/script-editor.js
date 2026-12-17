// The script editor panel: write, save and add your own JavaScript indicators.

import { scriptStore, TEMPLATES, engine } from './scripts.js';
import { openPublish } from './community.js';
import { $, esc, store } from './util.js';
import { t, locale } from './i18n.js';
import { askConfirm } from './confirm-dialog.js';
import { isStrategyCode, detectScriptFormat, convertSpecFormat } from './strategy-spec.js';

const KEYWORDS = new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'of', 'in', 'new',
  'true', 'false', 'null', 'undefined', 'NaN', 'break', 'continue', 'typeof', 'switch', 'case', 'default', 'do',
  'try', 'catch', 'finally', 'throw', 'Infinity']);
const API = new Set(['strategy', 'indicator', 'input', 'plot', 'hline', 'fill', 'marker', 'log', 'ta', 'open', 'high', 'low', 'close',
  'volume', 'time', 'time_utc', 'hl2', 'hlc3', 'ohlc4', 'bar_index', 'n', 'na', 'nz', 'add', 'sub', 'mul', 'div', 'max', 'min',
  'iff', 'rgba', 'timeframe', 'symbol', 'Math']);

function highlight(code) {
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g;
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index));
    const [tok, comment, str, num, ident] = m;
    if (comment) out += `<span class="t-com">${esc(tok)}</span>`;
    else if (str) out += `<span class="t-str">${esc(tok)}</span>`;
    else if (num) out += `<span class="t-num">${tok}</span>`;
    else if (KEYWORDS.has(ident)) out += `<span class="t-kw">${tok}</span>`;
    else if (API.has(ident)) out += `<span class="t-api">${tok}</span>`;
    else out += esc(tok);
    last = re.lastIndex;
  }
  return out + esc(code.slice(last)) + '\n';
}

/** A random walk, so scripts can be checked even before a chart has data. */
function sampleBars(n = 300) {
  const bars = [];
  let p = 100, t = Math.floor(Date.now() / 1000) - n * 3600;
  for (let i = 0; i < n; i++, t += 3600) {
    const o = p, c = Math.max(1, o * (1 + (Math.random() - 0.5) * 0.02));
    bars.push({ time: t, open: o, high: Math.max(o, c) * 1.004, low: Math.min(o, c) * 0.996, close: c, volume: 1000 + Math.random() * 1000 });
    p = c;
  }
  return bars;
}

// The API reference panel. Headings and prose are translated (one key per paragraph); the names of
// functions, the code samples and their comments stay as they are.
const codeHtml = (s) => `<code>${s}</code>`;
export const API_DOCS = `
<h4>${t('ed.doc.structure')}</h4>
<pre>indicator('Name', { overlay: true })   // overlay: on the price chart; false: own pane
const len = input('Length', 14, { min: 1, max: 200 })
plot(ta.rsi(close, len), { title: 'RSI', color: '#7E57C2' })</pre>
<h4>${t('ed.doc.data')}</h4>
<p>${t('ed.doc.dataText', { series: codeHtml('open high low close volume time time_utc hl2 hlc3 ohlc4 bar_index') })}</p>
<h4>${t('ed.doc.inputs')}</h4>
<p>${t('ed.doc.inputsText')}</p>
<h4>${t('ed.doc.output')}</h4>
<p>${t('ed.doc.plot')}</p>
<p>${t('ed.doc.levels')}</p>
<pre>marker(bar_index.map((i) => i === n - 1), {
  position: 'below', text: 'Last bar', size: 0 // Text only; size defaults to 1, range 0-4
})</pre>
<h4>${t('ed.doc.ta')}</h4>
<p>${t('ed.doc.taSeries', { list: codeHtml(`sma ema wma rma hma dema tema alma kama zlema t3 mcginley vidya trima vwma(src, vol, len) linreg linregSlope
stdev sum cum highest lowest change mom roc shift(src, k) rsi cci ppo kst stc zscore percentrank streak
laguerreRsi connorsRsi rvi er vhf pfe ulcer stderrBands`) })}</p>
<p>${t('ed.doc.taMulti')}</p>
<p>${t('ed.doc.taBars', {
  list: codeHtml(`atr(14) tr() mfi(14) obv() wpr(14) vwap() atrp eom nvi pvi qstick imi
massIndex chaikinVolatility`),
  multi: codeHtml(`alligator chandelier chandeKroll ssl rwi
elderRay smi rvgi squeeze klinger vwmacd starc vwapBands`),
})}</p>
<h4>Strategies (YAML &amp; JSON by default)</h4>
<p>All strategies use declarative <b>YAML</b> or <b>JSON</b> format (start from <b>New ▾ &rarr; Strategies</b> or toggle formats with <b>To JSON / To YAML</b>).</p>
<pre>name: EMA Cross (YAML)
overlay: true
strategy:
  capital: 10000
  size: { percent: 100 }
  commission: 0.1
  fillOn: open
inputs:
  fastLen: { title: Fast EMA, default: 12, min: 1 }
  slowLen: { title: Slow EMA, default: 26, min: 2 }
indicators:
  fast: { fn: ema, source: close, length: $fastLen }
  slow: { fn: ema, source: close, length: $slowLen }
plots:
  - { series: fast, title: Fast, color: "#00BCD4" }
  - { series: slow, title: Slow, color: "#FF9800" }
entries:
  - { id: Long, side: long, when: "crossover(fast, slow)" }
  - { id: Short, side: short, when: "crossunder(fast, slow)" }
exits:
  - { stopLoss: 3, takeProfit: 6 }</pre>
<p class="ed-note">${t('ed.doc.fills')}</p>
<p>Smart Money derivatives series (auto-loaded point-in-time on crypto charts &amp; Strategy Tester with zero lookahead): <code>funding_rate funding_apr perp_basis open_interest oi_change_pct top_trader_ratio smart_money_bias smart_money_available</code> (or <code>smart_money.*</code>) plus <code>nz(x, fallback)</code>, <code>isfinite(x)</code>, <code>isnan(x)</code>.</p>
<h4>ApexSwing 6-Section YAML / JSON Format</h4>
<p>Start from <b>New ▾ &rarr; ApexSwing Trend Swing (YAML)</b> or <b>ApexSwing Crypto Momentum (JSON)</b>. Six sections: <code>metadata</code> (<code>strategy_id name thesis direction universe timeframe data_start data_end</code>), <code>entry</code>/<code>exit</code> (<code>require_all</code>, <code>any_of</code>), <code>risk</code>, <code>costs</code>, and <code>validation</code>.</p>
<p>Condition primitives: <code>close_above_sma close_below_sma close_above_ema close_below_ema ema_fast_above_slow rsi_below rsi_above rsi2_below rsi2_above stoch_k_crosses_above stoch_k_crosses_below stoch_k_above stoch_k_below adx_above macd_above_signal macd_histogram_turns_negative macd_histogram_turns_positive price_breaks_donchian_high price_breaks_donchian_low close_below_bb_lower close_above_bb_upper volume_above_sma_mult prior_momentum_min_pct volatility_contraction_max_ratio market_above_sma market_ema_uptrend min_rs_rating time_stop_days require_min_profit_pct</code>.</p>
<p>Risk &amp; sizing: <code>position_sizing</code> (<code>fixed_dollar_risk</code>, <code>percent_equity_risk</code>, <code>fixed_dollar_notional</code>, <code>fixed_shares</code>, <code>volatility_atr</code>), <code>risk_per_trade max_position_pct_equity max_open_positions daily_loss_limit_pct stop_loss_pct take_profit_pct trailing_stop_pct scale_out_pct scale_out_at_r scale_out_after_days move_stop_to_breakeven_at_r intrabar_fill_order</code> (<code>stop_first</code> | <code>target_first</code>).</p>
<p>Costs &amp; validation: <code>commission_per_share commission_bps slippage_bps borrow_fee_annual_pct</code>, plus <code>validation.walk_forward</code> (<code>train_window test_window step mode purge_bars embargo_bars</code>) and <code>validation.holdout.last_pct</code>. Equities annualize on 252 trading days; crypto on 365 days.</p>
<h4>Schema V2 JSON (pandas-ta &amp; VectorBT Parity)</h4>
<p>Set <code>"schema_version": "2.0"</code> (validated against <code>strategy.schema.json</code>). Lowercase <code>indicators[].kind</code> (<code>ema sma rsi macd bbands atr vwap adx stoch supertrend donchian obv cci mfi roc</code>) auto-register deterministic aliases (<code>EMA_9</code>, <code>RSI_14</code>, <code>ATR_14</code>, <code>VWAP_D</code>, <code>MACD_12_26_9</code>, <code>BBL_20_2.0</code>, <code>ADX_14</code>, <code>STOCHk_14_3_3</code>, <code>SUPERTd_10_3.0</code>, <code>DCU_20_20</code>, <code>OBV</code>, <code>CCI_14</code>, <code>MFI_14</code>, <code>ROC_10</code>).</p>
<p>Rule trees support <code>and</code>, <code>or</code>, <code>not</code>, <code>at_least</code> (<code>{ count, of }</code>), comparisons (<code>&gt; &lt; &gt;= &lt;= == != cross_above cross_below between not_between</code>), shifted/scaled operands (<code>{ ref, offset, mult, add }</code>), and vectorized condition primitives: <code>rising</code>, <code>falling</code>, <code>consecutive</code>, <code>within_bars</code>, <code>breakout_high</code>, <code>breakout_low</code>, <code>volume_spike</code>, <code>volatility_contraction</code>, <code>pct_change</code>, <code>pct_diff</code>, <code>bullish_candle</code>, <code>bearish_candle</code>, <code>gap_up</code>, <code>gap_down</code>, <code>inside_bar</code>, <code>outside_bar</code>, <code>time_between</code>.</p>
<p>Execution &amp; risk match VectorBT: <code>freq</code>, <code>session</code> (<code>rth</code> | <code>extended</code> | <code>24x7</code>), <code>fill_timing</code> (<code>next_open</code> | <code>same_close</code>), <code>sl_stop</code>/<code>tp_stop</code>/<code>ts_stop</code> (decimal fractions, e.g. <code>0.02</code> = 2%), <code>fees_pct</code>/<code>slippage_pct</code>, plus optional <code>backtest_meta</code>.</p>
<p><button type="button" class="tb-btn" data-download-schema>Download strategy.schema.json validator</button> <span class="muted">Feed this file to an external AI or Colab <code>jsonschema</code> to generate valid strategies.</span></p>
<h4>${t('ed.doc.helpers')}</h4>
<p>${t('ed.doc.helpersText')}</p>
<p class="ed-note">${t('ed.doc.sandbox')}</p>`;

/** Downloads the canonical strategy.schema.json Draft-07 validator file for AI or Colab use. */
export async function downloadStrategySchema(toast) {
  try {
    const res = await fetch('./strategy.schema.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const blob = new Blob([text], { type: 'application/schema+json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'strategy.schema.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast?.('Downloaded strategy.schema.json validator');
  } catch (err) {
    toast?.(`Failed to download strategy.schema.json: ${err?.message || err}`);
  }
}

export class ScriptEditor {
  constructor({ getView, toast }) {
    this.getView = getView;
    this.toast = toast;
    this.el = $('#editor');
    this.text = $('#ed-text');
    this.hl = this.el.querySelector('.ed-hl');
    this.gutter = this.el.querySelector('.ed-gutter');
    this.consoleEl = $('#ed-console');
    this.select = $('#ed-scripts');
    this.nameInput = $('#ed-name');
    this.fmtBadge = $('#ed-fmt');
    this.convertBtn = $('#ed-convert');
    this.current = null;
    this.dirty = false;
    $('#ed-docs-panel').innerHTML = API_DOCS;

    this.text.addEventListener('input', () => { this.dirty = true; this.refresh(); });
    this.text.addEventListener('scroll', () => this.syncScroll());
    this.text.addEventListener('keydown', (e) => this.onKey(e));
    this.nameInput.addEventListener('input', () => { this.dirty = true; });
    this.select.addEventListener('change', async () => {
      const id = this.select.value;
      if (id && await this.confirmDiscard()) this.loadScript(id);
      else this.select.value = this.current || '';
    });
    this.convertBtn?.addEventListener('click', () => this.convertFormat());
    $('#ed-save').addEventListener('click', () => this.save());
    $('#ed-add').addEventListener('click', () => this.addToChart());
    $('#ed-delete').addEventListener('click', () => this.remove());
    $('#ed-publish').addEventListener('click', () => this.publish());
    $('#ed-schema')?.addEventListener('click', () => downloadStrategySchema(this.toast));
    $('#ed-docs-panel')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-download-schema]')) downloadStrategySchema(this.toast);
    });
    $('#ed-close').addEventListener('click', () => this.close());
    $('#ed-docs').addEventListener('click', () => {
      const p = $('#ed-docs-panel');
      p.hidden = !p.hidden;
      $('#ed-docs').classList.toggle('on', !p.hidden);
    });
    this.consoleEl.addEventListener('click', (e) => {
      const l = e.target.closest('[data-line]');
      if (l) this.gotoLine(Number(l.dataset.line));
    });

    // New script menu (strategies are exclusively YAML & JSON by default)
    const menu = $('#ed-new-menu');
    const isStrategy = (tpl) => isStrategyCode(tpl.code);
    const isDeclarativeStrategy = (tpl) => isStrategy(tpl) && ['yaml', 'json'].includes(detectScriptFormat(tpl.code));
    const item = (tpl) => `<button class="layout-opt" data-tpl="${TEMPLATES.indexOf(tpl)}">${esc(tpl.label)}</button>`;
    const group = (title, note, list) => `<div class="menu-title">${esc(title)}<small>${esc(note)}</small></div>${list.map(item).join('')}`;
    menu.innerHTML = group(t('ed.new.indicators'), t('ed.new.indicatorsNote'), TEMPLATES.filter((tpl) => !isStrategy(tpl)))
      + group(`${t('ed.new.strategies')} (YAML / JSON)`, t('ed.new.strategiesNote'), TEMPLATES.filter(isDeclarativeStrategy));
    $('#ed-new').addEventListener('click', () => {
      menu.hidden = !menu.hidden;
      if (menu.hidden) return;
      // Open on the side with more room and scroll within it, never covering the New button.
      const r = $('#ed-new').getBoundingClientRect();
      const above = r.top - 12, below = window.innerHeight - r.bottom - 12;
      menu.style.left = `${r.left}px`;
      menu.style.maxHeight = `${Math.max(120, Math.max(above, below))}px`;
      menu.style.overflowY = 'auto';
      menu.style.top = above >= below ? `${Math.max(8, r.top - menu.offsetHeight - 4)}px` : `${r.bottom + 4}px`;
    });
    menu.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-tpl]');
      if (!b) return;
      menu.hidden = true;
      if (await this.confirmDiscard()) this.loadTemplate(TEMPLATES[Number(b.dataset.tpl)]);
    });
    document.addEventListener('mousedown', (e) => {
      if (!menu.hidden && !menu.contains(e.target) && !e.target.closest('#ed-new')) menu.hidden = true;
    });

    // Resize by dragging the top edge
    const handle = this.el.querySelector('.ed-resize');
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const move = (ev) => this.setHeight(window.innerHeight - ev.clientY - 28);
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    this.setHeight(store.get('editorHeight', 300), false);

    scriptStore.onChange(() => this.renderList());
    this.renderList();
    const last = store.get('editorScript', null);
    if (last && scriptStore.get(last)) this.loadScript(last);
    else this.loadTemplate(TEMPLATES[1]);
  }

  get isOpen() { return !this.el.hidden; }

  open() {
    this.el.hidden = false;
    document.body.classList.add('editor-open');
    this.refresh();
    this.text.focus();
    window.dispatchEvent(new Event('resize'));
  }

  close() {
    this.el.hidden = true;
    document.body.classList.remove('editor-open');
    window.dispatchEvent(new Event('resize'));
  }

  toggle() { if (this.isOpen) this.close(); else this.open(); }

  /** Opens the editor with the default YAML strategy template (from Strategy Tester → YAML / JSON). */
  async openYamlStrategy() {
    const defaultStrat = TEMPLATES.find((tpl) => isStrategyCode(tpl.code) && detectScriptFormat(tpl.code) === 'yaml');
    if (defaultStrat && await this.confirmDiscard()) {
      this.loadTemplate(defaultStrat);
    }
    this.open();
  }

  updateFormatUi() {
    const fmt = detectScriptFormat(this.text.value);
    if (this.fmtBadge) {
      this.fmtBadge.textContent = fmt === 'yaml' ? 'YAML' : fmt === 'json' ? 'JSON' : 'JS';
      this.fmtBadge.title = fmt === 'js'
        ? 'JavaScript (indicators only — strategies use YAML or JSON)'
        : `Declarative ${fmt.toUpperCase()} strategy`;
    }
    if (this.convertBtn) {
      const canConvert = fmt === 'yaml' || fmt === 'json';
      this.convertBtn.hidden = !canConvert;
      if (canConvert) {
        this.convertBtn.textContent = fmt === 'yaml' ? 'To JSON' : 'To YAML';
      }
    }
  }

  convertFormat() {
    const fmt = detectScriptFormat(this.text.value);
    if (fmt !== 'yaml' && fmt !== 'json') return;
    const target = fmt === 'yaml' ? 'json' : 'yaml';
    try {
      this.text.value = convertSpecFormat(this.text.value, target);
      this.dirty = true;
      this.refresh();
      this.print('info', `Converted strategy to ${target.toUpperCase()}.`);
    } catch (err) {
      this.print('error', err.message, err.line || null);
      if (err.line) this.gotoLine(err.line);
    }
  }

  setHeight(h, save = true) {
    const height = Math.round(Math.max(160, Math.min(window.innerHeight * 0.75, h)));
    this.el.style.height = `${height}px`;
    if (save) store.set('editorHeight', height);
  }

  /** Resolves true when there are no unsaved changes, or the user chose to discard them. */
  async confirmDiscard() {
    return !this.dirty || askConfirm(t('ed.confirmDiscard'), { ok: t('ed.discard') });
  }

  renderList() {
    const list = scriptStore.list().sort((a, b) => a.name.localeCompare(b.name));
    this.select.innerHTML = `<option value="">${esc(list.length ? t('ed.myScripts') : t('ed.noScripts'))}</option>`
      + list.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    this.select.value = this.current && list.some((s) => s.id === this.current) ? this.current : '';
    $('#ed-delete').disabled = !this.current;
  }

  loadScript(id) {
    const s = scriptStore.get(id);
    if (!s) return;
    this.current = s.id;
    this.text.value = s.code;
    this.nameInput.value = s.name;
    this.dirty = false;
    store.set('editorScript', s.id);
    this.renderList();
    this.refresh();
    this.clearConsole();
  }

  /** Opens a script for editing (e.g. from the Indicators dialog). */
  async edit(id) {
    if (id !== this.current && !await this.confirmDiscard()) return;
    if (id !== this.current) this.loadScript(id);
    this.open();
  }

  loadTemplate(tpl) {
    this.current = null;
    this.text.value = tpl.code;
    this.nameInput.value = '';
    this.dirty = false;
    this.renderList();
    this.refresh();
    this.clearConsole();
    this.print('info', t('ed.newFrom', { name: tpl.name }));
  }

  refresh() {
    this.hl.innerHTML = highlight(this.text.value);
    const lines = this.text.value.split('\n').length;
    if (this.gutter.childElementCount !== lines) {
      this.gutter.innerHTML = Array.from({ length: lines }, (_, i) => `<div>${i + 1}</div>`).join('');
    }
    this.updateFormatUi();
    this.syncScroll();
  }

  syncScroll() {
    this.hl.style.transform = `translate(${-this.text.scrollLeft}px, ${-this.text.scrollTop}px)`;
    this.gutter.style.transform = `translateY(${-this.text.scrollTop}px)`;
  }

  onKey(e) {
    const t = this.text;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); this.save(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); this.addToChart(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      document.execCommand?.('insertText', false, '  ') || t.setRangeText('  ', t.selectionStart, t.selectionEnd, 'end');
      this.refresh();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // keep the current line's indentation (and indent after an opening bracket)
      const before = t.value.slice(0, t.selectionStart);
      const line = before.slice(before.lastIndexOf('\n') + 1);
      let indent = /^\s*/.exec(line)[0];
      if (/[{([]\s*$/.test(line)) indent += '  ';
      e.preventDefault();
      document.execCommand?.('insertText', false, `\n${indent}`) || t.setRangeText(`\n${indent}`, t.selectionStart, t.selectionEnd, 'end');
      this.refresh();
    }
    e.stopPropagation(); // typing here must not trigger chart shortcuts
  }

  gotoLine(line) {
    const lines = this.text.value.split('\n');
    const start = lines.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0);
    this.text.focus();
    this.text.setSelectionRange(start, start + (lines[line - 1]?.length || 0));
    const lh = parseFloat(getComputedStyle(this.text).lineHeight) || 19;
    this.text.scrollTop = Math.max(0, (line - 4) * lh);
    this.syncScroll();
  }

  clearConsole() { this.consoleEl.innerHTML = ''; }

  print(kind, msg, line = null) {
    const row = document.createElement('div');
    row.className = `ed-msg ${kind}`;
    const ts = new Date().toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    row.innerHTML = `<span class="ed-ts">${ts}</span>${line ? `<a data-line="${line}">${esc(t('ed.line', { n: line }))}</a> ` : ''}${esc(msg)}`;
    this.consoleEl.append(row);
    while (this.consoleEl.childElementCount > 200) this.consoleEl.firstChild.remove();
    this.consoleEl.scrollTop = this.consoleEl.scrollHeight;
  }

  /** Runs the code once on the active chart's data. Returns the result, or null on error. */
  async compile() {
    const fmt = detectScriptFormat(this.text.value);
    if (fmt === 'js' && isStrategyCode(this.text.value)) {
      this.print('error', 'Strategies use YAML or JSON format by default. Choose New ▾ → Strategies for a YAML/JSON template (JavaScript is for indicators).');
      return null;
    }
    const view = this.getView();
    const bars = view?.bars?.length ? view.bars : sampleBars();
    try {
      const res = await engine().run(this.text.value, bars, {}, { tfSec: view?.tf?.sec || 3600, symbol: view?.state?.symbol || '', tzOffset: view?.bars?.length ? view.meta?.tzOffset : 0 }, this.current);
      for (const l of res.logs || []) this.print('log', l);
      const parts = [t('ed.plots', { n: res.plots.length })];
      if (res.markers.length) parts.push(t('ed.markers', { n: res.markers.length }));
      if (res.inputs.length) parts.push(t('ed.inputs', { n: res.inputs.length }));
      this.print('ok', t('ed.compiled', { name: res.meta.name, parts: parts.join(t('ed.listSep')), ms: res.ms, n: bars.length }));
      return res;
    } catch (err) {
      for (const l of err.logs || []) this.print('log', l);
      this.print('error', err.message, err.line);
      if (err.line) this.gotoLine(err.line);
      return null;
    }
  }

  async save() {
    const res = await this.compile();
    const name = this.nameInput.value.trim() || res?.meta.name || t('ed.defaultName');
    this.nameInput.value = name;
    this.current = scriptStore.save({ id: this.current, name, code: this.text.value });
    this.dirty = false;
    store.set('editorScript', this.current);
    this.renderList();
    this.print(res ? 'ok' : 'warn', t(res ? 'ed.saved' : 'ed.savedWithErrors', { name }));
    return res;
  }

  async addToChart() {
    const res = await this.save();
    if (!res) return;
    const view = this.getView();
    if (!view) return;
    if (view.hasScript(this.current)) {
      this.toast(t('ed.updatedOnChart', { name: this.nameInput.value }));
    } else {
      view.addScript(this.current);
      this.toast(t('ed.addedToChart', { name: this.nameInput.value }));
    }
  }

  /** Checks the script compiles, then opens the Publish dialog (it continues on GitHub). */
  async publish() {
    const res = await this.compile();
    if (!res) { this.print('error', t('ed.fixBeforePublish')); return; }
    const mine = this.current && scriptStore.get(this.current);
    if (mine?.community && mine.community.author !== undefined) {
      this.print('info', t('ed.communityCopy', { name: mine.name, author: mine.community.author }));
    }
    // The comment header a published script starts with isn't part of what the author wrote.
    const code = this.text.value.replace(/^(?:\/\/|#) .*\n(?:\/\/|#) Wickline community (?:script|strategy) by .*\n(?:(?:\/\/|#) Discussion, updates and likes: .*\n)?\n/, '');
    openPublish({ name: this.nameInput.value.trim() || res.meta.name, code }, { toast: this.toast });
  }

  async remove() {
    if (!this.current) return;
    const id = this.current;
    const s = scriptStore.get(id);
    if (!s || !await askConfirm(t('ed.confirmDelete', { name: s.name }))) return;
    if (this.current !== id) return; // another script was opened meanwhile
    scriptStore.remove(this.current);
    this.current = null;
    this.dirty = false;
    this.loadTemplate(TEMPLATES[0]);
    this.print('info', t('ed.deleted', { name: s.name }));
  }
}
