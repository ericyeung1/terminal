// Price-line appearance is independent of alert evaluation, identity, drawing history and storage keys.
import assert from 'node:assert/strict';
import { AlertManager } from '../public/js/alerts.js';
import { ALERT_LINE_DEFAULT, ALERT_LINE_STYLES, alertLineStyle } from '../public/js/alert-line-style.js';

const saved = new Map(), listeners = new Map();
const originalWindow = globalThis.window, originalStorage = globalThis.localStorage;
globalThis.window = { addEventListener(type, fn) {
  const list = listeners.get(type) || [];
  list.push(fn); listeners.set(type, list);
} };
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, String(value)),
};
// Import the real ChartView, not a reimplementation of its line filtering/mapping.
const { ChartView } = await import('../public/js/chart-view.js');
let count = 0;
const ok = (name, fn) => {
  saved.clear(); listeners.clear();
  fn(); count++;
  console.log(`  ok ${name}`);
};
const legacy = () => ({ id: 'legacy', symbol: 'YAHOO:AAPL', condition: 'cross', price: 100,
  message: 'keep', active: true, created: 1234 });
const model = (options = {}) => new AlertManager({ evaluate: false, ...options });
const add = (m, extra = {}) => m.add({ symbol: 'YAHOO:AAPL', condition: 'cross', price: 100, message: 'keep', ...extra });
const persisted = () => JSON.parse(saved.get('wickline.alerts') || '[]');
function chart(items) {
  const created = [], removed = [];
  const view = {
    alertList: items, alertLines: [], state: { symbol: 'YAHOO:AAPL' },
    main: {
      createPriceLine(options) { const line = { options: () => options }; created.push(line); return line; },
      removePriceLine(line) { removed.push(line); },
    },
    applyAlertLines: ChartView.prototype.applyAlertLines,
  };
  return { view, created, removed, draw: () => view.applyAlertLines() };
}

try {
  ok('old missing/null settings retain the original visible orange dashed line', () => {
    for (const value of [undefined, null, {}, []]) assert.deepEqual(alertLineStyle(value), ALERT_LINE_DEFAULT);
    assert.deepEqual(ALERT_LINE_DEFAULT, { visible: true, color: '#FF9800', style: 'dashed' });
  });
  ok('only explicit false hides a line', () => {
    assert.equal(alertLineStyle({ visible: false }).visible, false);
    for (const visible of [undefined, null, 0, '', 'false', true]) assert.equal(alertLineStyle({ visible }).visible, true);
  });
  ok('supported line styles are stable serializable ids', () => {
    assert.deepEqual(ALERT_LINE_STYLES, ['solid', 'dashed', 'dotted']);
    for (const style of ALERT_LINE_STYLES) assert.equal(alertLineStyle({ style }).style, style);
  });
  ok('unsupported styles cannot leak invalid chart options', () => {
    for (const style of [null, 0, 1, 'DASHED', 'dashdot', {}, '__proto__']) {
      assert.equal(alertLineStyle({ style }).style, 'dashed');
    }
  });
  ok('six-digit native-picker colors are normalized without changing their value', () => {
    assert.equal(alertLineStyle({ color: '#12aBcD' }).color, '#12ABCD');
    assert.equal(alertLineStyle({ color: '#000000' }).color, '#000000');
    assert.equal(alertLineStyle({ color: '#ffffff' }).color, '#FFFFFF');
  });
  ok('malformed colors fall back safely instead of becoming CSS', () => {
    for (const color of ['', '#abc', '#12345678', 'red', 'url(x)', '#12345G', '" onfocus="x', 123, null, {}]) {
      assert.equal(alertLineStyle({ color }).color, '#FF9800');
    }
  });
  ok('normalization does not mutate legacy settings or share mutable defaults', () => {
    const input = { visible: false, color: '#aabbcc', style: 'solid', extra: 'ignored' };
    const before = JSON.stringify(input), a = alertLineStyle(input), b = alertLineStyle();
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual(Object.keys(a), ['visible', 'color', 'style']);
    a.color = '#000000'; b.visible = false;
    assert.deepEqual(alertLineStyle(), ALERT_LINE_DEFAULT);
    assert.equal(Object.isFrozen(ALERT_LINE_DEFAULT), true);
    assert.equal(Object.isFrozen(ALERT_LINE_STYLES), true);
  });
  ok('new alerts save the compatible default appearance', () => {
    const m = model(), a = add(m);
    assert.deepEqual(a.line, ALERT_LINE_DEFAULT);
    assert.deepEqual(persisted()[0].line, ALERT_LINE_DEFAULT);
    assert.equal(m.activeCount, 1);
  });
  ok('custom hidden appearance is saved independently for each alert', () => {
    const m = model(), a = add(m, { line: { visible: false, color: '#123abc', style: 'dotted' } }), b = add(m);
    assert.deepEqual(a.line, { visible: false, color: '#123ABC', style: 'dotted' });
    assert.deepEqual(b.line, ALERT_LINE_DEFAULT);
    assert.equal(persisted().find((x) => x.id === a.id).line.visible, false);
    assert.equal(m.activeCount, 2);
  });
  ok('line editing preserves all alert condition/trigger metadata and observed price', () => {
    const m = model(), a = add(m);
    Object.assign(a, { active: false, triggeredAt: 2222, triggerPrice: 101 });
    m.last.set(a.symbol, 101);
    const { line: _line, ...before } = a;
    assert.equal(m.updateLine(a.id, { visible: false, color: '#456def', style: 'solid' }), true);
    const { line, ...after } = a;
    assert.deepEqual(after, before);
    assert.deepEqual(line, { visible: false, color: '#456DEF', style: 'solid' });
    assert.equal(m.last.get(a.symbol), 101);
    assert.equal(m.activeCount, 0);
  });
  ok('partial appearance edits retain the hidden flag and selected style', () => {
    const m = model(), a = add(m, { line: { visible: false, style: 'dotted', color: '#123456' } });
    m.updateLine(a.id, { color: '#abcdef' });
    assert.deepEqual(a.line, { visible: false, color: '#ABCDEF', style: 'dotted' });
    m.updateLine(a.id, { visible: true });
    assert.deepEqual(a.line, { visible: true, color: '#ABCDEF', style: 'dotted' });
  });
  ok('a removed/stale alert cannot be resurrected by saving its old appearance dialog', () => {
    const m = model(), a = add(m);
    m.remove(a.id);
    const before = saved.get('wickline.alerts');
    assert.equal(m.updateLine(a.id, { visible: true }), false);
    assert.equal(saved.get('wickline.alerts'), before);
    assert.equal(m.items.length, 0);
  });
  ok('reading old alerts does not rewrite or require a migration', () => {
    const a = legacy(), raw = JSON.stringify([a]);
    saved.set('wickline.alerts', raw);
    const m = model();
    assert.deepEqual(m.items, [a]);
    assert.equal(saved.get('wickline.alerts'), raw);
    assert.equal(Object.hasOwn(m.items[0], 'line'), false);
  });
  ok('editing one old alert adds only its own settings and leaves other alerts alone', () => {
    const a = legacy(), b = { ...legacy(), id: 'untouched', price: 200 };
    saved.set('wickline.alerts', JSON.stringify([a, b]));
    const m = model();
    m.updateLine('legacy', { style: 'solid' });
    assert.deepEqual(persisted()[1], b);
    assert.deepEqual(persisted()[0], { ...a, line: { ...ALERT_LINE_DEFAULT, style: 'solid' } });
  });
  ok('a fresh manager restores saved display settings from the original alerts key', () => {
    const m = model(), a = add(m, { line: { visible: false, color: '#12abcd', style: 'dotted' } });
    const restored = model();
    assert.deepEqual(restored.items, m.items);
    assert.equal(restored.items[0].id, a.id);
    assert.equal(restored.items[0].line.visible, false);
  });
  ok('cross-window storage refresh loads settings without rewriting alert metadata', () => {
    const m = model(), a = add(m), b = { ...a, line: { visible: false, color: '#ABCDEF', style: 'solid' } };
    saved.set('wickline.alerts', JSON.stringify([b]));
    for (const fn of listeners.get('storage') || []) fn({ key: 'wickline.alerts' });
    assert.deepEqual(m.items, [b]);
    assert.equal(m.activeCount, 1);
  });
  ok('hidden alerts stay subscribed to quotes and stay in the active count/list', () => {
    const m = model();
    add(m, { line: { visible: false } });
    add(m, { symbol: 'YAHOO:MSFT', line: { visible: false } });
    let symbols;
    m.stream = { setSymbols: (value) => { symbols = value; } };
    m.sync();
    assert.deepEqual(symbols, ['YAHOO:MSFT', 'YAHOO:AAPL']);
    assert.equal(m.activeCount, 2);
    assert.equal(m.items.length, 2);
  });
  for (const condition of ['cross', 'up', 'down']) {
    ok(`hidden ${condition} alerts still trigger through the unchanged crossing evaluator`, () => {
      const fired = [], m = model({ onTrigger: (a) => fired.push(a) });
      const a = add(m, { condition, line: { visible: false, color: '#ABCDEF', style: 'dotted' } });
      m.check(a.symbol, condition === 'down' ? 101 : 99);
      m.check(a.symbol, 100);
      assert.equal(fired.length, 1);
      assert.equal(fired[0].id, a.id);
      assert.equal(a.active, false);
      assert.equal(a.triggerPrice, 100);
      assert.deepEqual(a.line, { visible: false, color: '#ABCDEF', style: 'dotted' });
      assert.equal(persisted()[0].active, false);
    });
  }
  ok('display edits do not swallow the next crossing or alter the previous observed price', () => {
    const fired = [], m = model({ onTrigger: (a) => fired.push(a) }), a = add(m);
    m.check(a.symbol, 99);
    m.updateLine(a.id, { visible: false, style: 'solid' });
    m.check(a.symbol, 101);
    assert.equal(fired.length, 1);
  });
  ok('re-arming preserves the user appearance rather than making hidden lines visible', () => {
    const m = model(), a = add(m, { line: { visible: false, color: '#123456', style: 'solid' } });
    m.check(a.symbol, 99); m.check(a.symbol, 101); m.rearm(a.id);
    assert.equal(a.active, true);
    assert.deepEqual(a.line, { visible: false, color: '#123456', style: 'solid' });
  });
  ok('hidden and visible alerts at the same level both fire', () => {
    const fired = [], m = model({ onTrigger: (a) => fired.push(a) });
    add(m); add(m, { line: { visible: false } });
    m.check('YAHOO:AAPL', 99); m.check('YAHOO:AAPL', 101);
    assert.equal(fired.length, 2);
    assert.equal(m.activeCount, 0);
  });

  ok('real ChartView renders legacy alerts with their original price/color/style', () => {
    const c = chart([legacy()]); c.draw();
    const options = c.created[0].options();
    assert.equal(options.price, 100);
    assert.equal(options.color, '#FF9800');
    assert.equal(options.lineStyle, 2); // LWC.Dashed
    assert.equal(options.axisLabelVisible, true);
    assert.equal(options.lineWidth, 1);
  });
  for (const [style, code] of [['solid', 0], ['dashed', 2], ['dotted', 4]]) {
    ok(`real ChartView maps ${style} to its native line style and selected color`, () => {
      const c = chart([{ ...legacy(), line: { visible: true, color: '#12abcd', style } }]); c.draw();
      assert.equal(c.created.length, 1);
      assert.equal(c.created[0].options().lineStyle, code);
      assert.equal(c.created[0].options().lineWidth, style === 'dotted' ? 2 : 1);
      assert.equal(c.created[0].options().color, '#12ABCD');
      assert.equal(c.created[0].options().price, 100);
    });
  }
  ok('real ChartView excludes hidden, inactive and other-symbol lines only', () => {
    const c = chart([legacy(), { ...legacy(), id: 'hidden', line: { visible: false } },
      { ...legacy(), id: 'done', active: false }, { ...legacy(), id: 'other', symbol: 'YAHOO:MSFT' }]);
    c.draw(); assert.equal(c.created.length, 1);
    assert.equal(c.view.alertList.length, 4, 'render filtering must never remove alerts from the model');
  });
  ok('changing visibility removes the previous price line instead of leaving a stale one', () => {
    const a = legacy(), c = chart([a]); c.draw();
    const old = c.view.alertLines[0];
    a.line = { visible: false, color: '#ABCDEF', style: 'dotted' }; c.draw();
    assert.equal(c.view.alertLines.length, 0);
    assert.deepEqual(c.removed, [old]);
    a.line.visible = true; c.draw();
    assert.equal(c.view.alertLines[0].options().lineStyle, 4);
    assert.equal(c.view.alertLines[0].options().lineWidth, 2);
    assert.equal(c.view.alertLines[0].options().color, '#ABCDEF');
  });
  ok('real chart appearance updates tolerate already-removed series lines', () => {
    const c = chart([legacy()]); c.draw();
    c.view.main.removePriceLine = () => { throw Error('gone'); };
    assert.doesNotThrow(() => c.draw());
    assert.equal(c.view.alertLines.length, 1);
  });
  ok('malformed stored appearance safely renders the compatible default', () => {
    const c = chart([{ ...legacy(), line: { visible: 'false', color: 'url(x)', style: 'unknown' } }]); c.draw();
    assert.equal(c.view.alertLines[0].options().color, '#FF9800');
    assert.equal(c.view.alertLines[0].options().lineStyle, 2);
  });
  ok('setAlerts updates display while preserving extended-price refresh and drawing history', () => {
    const c = chart([]), drawings = { items: ['keep'], history: ['keep-history'] };
    c.view.drawings = drawings;
    let refreshed = 0;
    c.view.applyExtLine = () => { refreshed++; };
    ChartView.prototype.setAlerts.call(c.view, [{ ...legacy(), line: { visible: false } }]);
    assert.equal(c.view.alertLines.length, 0);
    assert.equal(refreshed, 1);
    assert.deepEqual(drawings, { items: ['keep'], history: ['keep-history'] });
  });
} finally {
  if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  if (originalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = originalStorage;
}
console.log(`alert line style: ${count} checks passed`);
