// Two charts on one symbol share its drawings (B1), and a click that barely moves doesn't edit (B2).
// Run: node test/drawings-sync.test.mjs
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
globalThis.window = new EventTarget(); // what a page gives: events between the charts of one page
const { DrawingLayer } = await import('../public/js/drawings.js');

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

function makeLayer(key = 'SYM') {
  const chart = { timeScale: () => ({ coordinateToLogical: (x) => x / 10, logicalToCoordinate: (l) => l * 10, width: () => 800 }) };
  const series = { coordinateToPrice: (y) => 100 - y / 10, priceToCoordinate: (p) => (100 - p) * 10 };
  const layer = new DrawingLayer({ formatPrice: String });
  layer.attached({ chart, series, requestUpdate() {} });
  layer.setBars(Array.from({ length: 100 }, (_, i) => ({ time: 1000 * i, open: 50, high: 60, low: 40, close: 55 })));
  layer.setContext(key, 1000);
  return layer;
}
const hline = (l, y) => { l.setTool('hline'); l.handleClick({ point: { x: 100, y } }); };

ok('A draws, B draws, Ctrl+Z in A keeps both charts\' drawings consistent (no wipe)', () => {
  const a = makeLayer(), b = makeLayer();
  hline(a, 300);
  assert.equal(b.items.length, 1, 'B picked up A\'s line at once');
  hline(b, 500);
  assert.equal(a.items.length, 2, 'A picked up B\'s line');
  assert.equal(a.undo(), false, 'A\'s old history no longer applies');
  assert.equal(JSON.parse(mem.get('wickline.drawings.SYM')).length, 2, 'nothing was wiped');
  assert.equal(b.items.length, 2);
});

ok('a stale layer that missed the event reloads before undo instead of saving its old snapshot', () => {
  mem.clear();
  const a = makeLayer('K2'), b = makeLayer('K2');
  hline(a, 300);
  hline(a, 400);
  b.items = []; b._history().last = '[]';
  b._history().undo.push('[]'); // pretend B has an old undo step
  assert.equal(b.undo(), false, 'reloads and drops its history');
  assert.equal(b.items.length, 2);
  assert.equal(JSON.parse(mem.get('wickline.drawings.K2')).length, 2);
});

ok('a storage event (a pop-out window) reloads the layer too', () => {
  mem.clear();
  const a = makeLayer('K3');
  mem.set('wickline.drawings.K3', JSON.stringify([{ id: 'x', type: 'hline', p1: { time: 1, price: 50 }, p2: { time: 1, price: 50 }, color: '#fff' }]));
  const e = new Event('storage'); e.key = 'wickline.drawings.K3';
  window.dispatchEvent(e);
  assert.equal(a.items.length, 1);
});

ok('a sub-pixel drag (a click to select) keeps the drawing and the redo history', () => {
  mem.clear();
  const l = makeLayer('K4');
  hline(l, 500);
  hline(l, 300);
  assert.ok(l.undo());
  assert.ok(l.canRedo);
  const before = JSON.stringify(l.items);
  assert.ok(l.beginDrag(100, 500));
  l.dragMove(100, 500.5);
  l.endDrag();
  assert.equal(JSON.stringify(l.items), before, 'not moved');
  assert.ok(l.canRedo, 'redo survives the click');
});

ok('a real drag moves the drawing and makes an undo step', () => {
  mem.clear();
  const l = makeLayer('K5');
  hline(l, 500);
  assert.ok(l.beginDrag(100, 500));
  l.dragMove(100, 520);
  l.endDrag();
  assert.notEqual(l.items[0].p1.price, 50);
  assert.ok(l.undo());
  assert.equal(l.items[0].p1.price, 50);
});

console.log(`drawings-sync: ${n} checks passed`);
