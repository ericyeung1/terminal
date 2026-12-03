// Alert line clicks use real ChartView geometry without touching saved alert/drawing state.
import assert from 'node:assert/strict';
import { alertAtCoordinate } from '../public/js/alert-line-style.js';
const originalWindow = globalThis.window;
globalThis.window = { addEventListener() {} };
const { ChartView } = await import('../public/js/chart-view.js');
const alert = (id = 'a', price = 100, extra = {}) => ({ id, price, symbol: 'YAHOO:AAPL', active: true, ...extra });
let count = 0;
const ok = (name, fn) => { fn(); count++; console.log(`  ok ${name}`); };
const coordinate = (price) => 300 - price;
const event = (x = 400, y = 250, extra = {}) => ({ clientX: x, clientY: y, button: 0, ...extra });
function fixture() {
  const overlays = { '.overlay.loading': { hidden: true }, '.overlay.error': { hidden: true } };
  const v = {
    hooks: { onEditAlertLine() {} }, bars: [{ time: 1 }], main: { priceToCoordinate: coordinate },
    alertList: [alert()], state: { symbol: 'YAHOO:AAPL' },
    drawings: { key: 'YAHOO:AAPL', tool: 'cursor', hitTest: () => null },
    shiftMeasure: { session: null }, paperHit: () => null, q: (s) => overlays[s],
    chartEl: { getBoundingClientRect: () => ({ left: 100, top: 50 }) },
    chart: {
      panes: () => [{ getHTMLElement: () => ({ getBoundingClientRect: () => ({ top: 50 }) }), getHeight: () => 400 }],
      priceScale: (side) => ({ width: () => side === 'left' ? 40 : 80 }),
      timeScale: () => ({ width: () => 720 }), options: () => ({ layout: { fontSize: 12 } }),
    },
  };
  return { v, overlays, hit: (e = event()) => ChartView.prototype.alertLineHit.call(v, e) };
}
try {
  ok('coordinate helper returns the nearest visible active matching-symbol alert', () => {
    const a = alert(), b = alert('b', 120);
    assert.equal(alertAtCoordinate([a, b], a.symbol, 181, coordinate), b);
  });
  ok('hidden, triggered and other-symbol alerts are not targets', () => {
    const list = [alert('hidden', 100, { line: { visible: false } }), alert('done', 100, { active: false }),
      alert('other', 100, { symbol: 'YAHOO:MSFT' })];
    assert.equal(alertAtCoordinate(list, 'YAHOO:AAPL', 200, coordinate), null);
  });
  ok('old alerts without appearance fields are still clickable', () => {
    const a = alert(); assert.equal(alertAtCoordinate([a], a.symbol, 200, coordinate), a);
  });
  ok('native hovered id resolves overlapping candidates but cannot select a hidden or distant alert', () => {
    const a = alert(), b = alert('b', 102), hidden = alert('hidden', 101, { line: { visible: false } });
    assert.equal(alertAtCoordinate([a, b], a.symbol, 199, coordinate, 6, a.id), a);
    assert.equal(alertAtCoordinate([a, b], a.symbol, 199, coordinate, 6, b.id), b);
    assert.notEqual(alertAtCoordinate([a, b, hidden], a.symbol, 199, coordinate, 6, hidden.id), hidden);
    assert.equal(alertAtCoordinate([a, b], a.symbol, 180, coordinate, 6, a.id), null);
  });
  ok('ties without a native id match the last-rendered topmost line', () => {
    const a = alert(), b = alert('b', 100);
    assert.equal(alertAtCoordinate([a, b], a.symbol, 200, coordinate), b);
  });
  ok('unavailable/non-finite coordinates and invalid tolerance do not produce hits', () => {
    for (const value of [null, undefined, NaN, Infinity]) assert.equal(alertAtCoordinate([alert()], 'YAHOO:AAPL', 200, () => value), null);
    for (const tolerance of [-1, NaN, Infinity]) assert.equal(alertAtCoordinate([alert()], 'YAHOO:AAPL', 200, coordinate, tolerance), null);
    assert.equal(alertAtCoordinate([alert()], 'YAHOO:AAPL', NaN, coordinate), null);
  });
  ok('hit testing never mutates alert records', () => {
    const list = [alert(), alert('b', 102, { line: { visible: true, color: '#12abcd', style: 'dotted' } })];
    const before = JSON.stringify(list); alertAtCoordinate(list, 'YAHOO:AAPL', 200, coordinate);
    assert.equal(JSON.stringify(list), before);
  });
  ok('real ChartView detects the line body in CSS pane coordinates', () => {
    const f = fixture(); assert.deepEqual(f.hit(), { id: 'a', label: false });
    assert.deepEqual(f.hit(event(400, 256)), { id: 'a', label: false });
    assert.equal(f.hit(event(400, 257)), null);
  });
  ok('title and right-axis labels get their own hit area and leave the left scale alone', () => {
    const f = fixture();
    assert.deepEqual(f.hit(event(830, 250)), { id: 'a', label: true });
    assert.deepEqual(f.hit(event(900, 262)), { id: 'a', label: true });
    assert.equal(f.hit(event(900, 263)), null);
    assert.equal(f.hit(event(130, 250)), null);
  });
  ok('left scale width is subtracted before checking a manual drawing body', () => {
    const f = fixture(); let point;
    f.v.drawings.hitTest = (x, y) => { point = { x, y }; return 'drawing'; };
    assert.equal(f.hit(), null); assert.deepEqual(point, { x: 260, y: 200 });
  });
  ok('ordinary drawing bodies retain selection/drag priority; alert labels remain accessible', () => {
    const f = fixture(); f.v.drawings.hitTest = () => 'drawing';
    assert.equal(f.hit(event(400, 250)), null);
    assert.deepEqual(f.hit(event(830, 250)), { id: 'a', label: true });
    assert.deepEqual(f.hit(event(900, 250)), { id: 'a', label: true });
  });
  ok('paper trading plot drags retain priority, while an alert axis label can still be clicked', () => {
    const f = fixture(); f.v.paperHit = () => ({ id: 'paper' });
    assert.equal(f.hit(), null); assert.equal(f.hit(event(830, 250)), null);
    assert.deepEqual(f.hit(event(900, 250)), { id: 'a', label: true });
  });
  for (const flag of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey']) {
    ok(`${flag} preserves modified chart gestures`, () => assert.equal(fixture().hit(event(400, 250, { [flag]: true })), null));
  }
  for (const button of [1, 2]) ok(`button ${button} never opens alert settings`, () => assert.equal(fixture().hit(event(400, 250, { button })), null));
  for (const flag of ['destroyed', 'rebuilding', 'replayPick', 'drag']) {
    ok(`${flag} suppresses stale alert hits`, () => { const f = fixture(); f.v[flag] = true; assert.equal(f.hit(), null); });
  }
  for (const flag of ['pending', 'drag', 'measuring', 'erasing']) {
    ok(`drawing ${flag} retains its gesture`, () => { const f = fixture(); f.v.drawings[flag] = {}; assert.equal(f.hit(), null); });
  }
  ok('unfinished measurement sessions and non-cursor tools cannot open an alert', () => {
    const a = fixture(); a.v.shiftMeasure.session = {}; assert.equal(a.hit(), null);
    const b = fixture(); b.v.drawings.tool = 'trend'; assert.equal(b.hit(), null);
  });
  ok('loading/error, missing bars/main/pane and mismatched drawing context are excluded', () => {
    for (const mode of ['loading', 'error', 'bars', 'main', 'pane', 'context', 'hook']) {
      const f = fixture();
      if (mode === 'loading' || mode === 'error') f.overlays[`.overlay.${mode}`].hidden = false;
      if (mode === 'bars') f.v.bars = [];
      if (mode === 'main') f.v.main = null;
      if (mode === 'pane') f.v.chart.panes = () => [];
      if (mode === 'context') f.v.drawings.key = 'YAHOO:MSFT';
      if (mode === 'hook') f.v.hooks = {};
      assert.equal(f.hit(), null, mode);
    }
  });
  ok('subpanes, time axis and points outside the chart do not hit', () => {
    const f = fixture();
    for (const [x, y] of [[400, 49], [400, 450], [400, 700], [99, 250], [941, 250]]) assert.equal(f.hit(event(x, y)), null);
  });
  ok('real hit testing uses the native preferred id, including on log or inverted scales', () => {
    const f = fixture(); f.v.alertList = [alert(), alert('b', 102)]; f.v.hoveredAlertId = 'a';
    assert.deepEqual(f.hit(event(400, 249)), { id: 'a', label: false });
    f.v.main.priceToCoordinate = (price) => Math.log(price) * 30;
    assert.deepEqual(f.hit(event(400, 50 + Math.log(100) * 30)), { id: 'a', label: false });
    f.v.main.priceToCoordinate = (price) => price;
    assert.deepEqual(f.hit(event(400, 150)), { id: 'a', label: false });
  });
} finally {
  if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
}
console.log(`alert line hit: ${count} checks passed`);
