// Saved layouts, indicator templates and drawing templates (#43). Run: node test/templates.test.mjs
import assert from 'node:assert/strict';
import {
  createTemplates, cleanName, cleanStyle, drawingStyleOf, stylePatch, indicatorTemplateOf, indicatorsFromTemplate,
  layoutSnapshot, KEEP_MAX, NAME_MAX,
} from '../public/js/templates.js';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
globalThis.window = new EventTarget();
const { DrawingLayer } = await import('../public/js/drawings.js');

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

/** A store like util.js's, over a plain object, so each test starts empty. */
const memStore = () => {
  const data = {};
  return { data, get: (k, f) => (k in data ? JSON.parse(data[k]) : f), set: (k, v) => { data[k] = JSON.stringify(v); } };
};

ok('names are one trimmed line of at most NAME_MAX characters', () => {
  assert.equal(cleanName('  My   swing\nsetup  '), 'My swing setup');
  assert.equal(cleanName('x'.repeat(200)).length, NAME_MAX);
  assert.equal(cleanName('   '), '');
  assert.equal(cleanName(null), '');
});

ok('save, list, find (ignoring case) and replace by name', () => {
  const tpl = createTemplates(memStore());
  assert.equal(tpl.save('layout', '  ', { a: 1 }), null, 'a blank name saves nothing');
  const a = tpl.save('layout', 'Morning', { v: 1 });
  tpl.save('layout', 'crypto', { v: 2 });
  assert.deepEqual(tpl.list('layout').map((e) => e.name), ['crypto', 'Morning']);
  const again = tpl.save('layout', 'MORNING', { v: 3 });
  assert.equal(again.id, a.id, 'same name keeps the entry');
  assert.equal(tpl.list('layout').length, 2);
  assert.deepEqual(tpl.find('layout', 'morning').data, { v: 3 });
  assert.equal(tpl.list('indicators').length, 0, 'kinds are separate');
});

ok('saved data is a copy, not a reference', () => {
  const tpl = createTemplates(memStore());
  const data = { charts: [{ symbol: 'A' }] };
  tpl.save('layout', 'x', data);
  data.charts[0].symbol = 'B';
  assert.equal(tpl.find('layout', 'x').data.charts[0].symbol, 'A');
});

ok('remove deletes one entry; the change listener hears saves and removes', () => {
  const tpl = createTemplates(memStore());
  const heard = [];
  tpl.onChange((k) => heard.push(k));
  const e = tpl.save('indicators', 'Trend', { indicators: [] });
  assert.equal(tpl.remove('indicators', 'nope'), false);
  assert.equal(tpl.remove('indicators', e.id), true);
  assert.equal(tpl.list('indicators').length, 0);
  assert.deepEqual(heard, ['indicators', 'indicators']);
});

ok('at most KEEP_MAX entries; the oldest goes first', () => {
  const st = memStore();
  const tpl = createTemplates(st);
  const now = Date.now;
  let clock = 1000;
  Date.now = () => clock++;
  try {
    for (let i = 0; i < KEEP_MAX + 3; i++) tpl.save('layout', `L${i}`, { i });
  } finally { Date.now = now; }
  const names = tpl.list('layout').map((e) => e.name);
  assert.equal(names.length, KEEP_MAX);
  assert.ok(!names.includes('L0') && !names.includes('L2') && names.includes('L3'));
});

ok('broken storage is ignored, not thrown on', () => {
  const st = memStore();
  st.set('savedLayouts', [null, 5, { id: 'a' }, { id: 'b', name: 'ok', data: {} }, { id: 'c', name: '  ', data: {} }]);
  st.set('drawingTemplates', 'nonsense');
  const tpl = createTemplates(st);
  assert.deepEqual(tpl.list('layout').map((e) => e.id), ['b']);
  assert.deepEqual(tpl.list('drawing'), []);
});

ok('drawing templates belong to one tool; the same name can exist per tool', () => {
  const tpl = createTemplates(memStore());
  tpl.save('drawing', 'Red', { color: '#f00' }, 'trend');
  tpl.save('drawing', 'Red', { color: '#e00' }, 'hline');
  assert.equal(tpl.list('drawing', 'trend').length, 1);
  assert.equal(tpl.list('drawing', 'hline')[0].data.color, '#e00');
  assert.equal(tpl.list('drawing').length, 2);
});

ok('a drawing\'s look keeps style fields only, checked', () => {
  const d = { id: 'x', type: 'trend', p1: { time: 1, price: 2 }, p2: { time: 3, price: 4 }, text: 'hi', locked: true,
    color: '#4FA3F7', style: 'dashed', width: 4, labels: false };
  assert.deepEqual(drawingStyleOf(d), { color: '#4FA3F7', style: 'dashed', width: 4, labels: false });
  assert.deepEqual(cleanStyle({ color: 'red;background:url(x)', style: 'wavy', width: 99, labels: true, fib: [1] }), { width: 20 });
  assert.deepEqual(cleanStyle(null), {});
  const fib = { levels: [{ value: 0.5, on: true, color: '#fff' }], fill: false };
  assert.deepEqual(drawingStyleOf({ type: 'fib', color: '#8E8A82', fib }).fib, fib);
});

ok('applying a look resets what it doesn\'t set, but keeps the color', () => {
  const patch = stylePatch({ style: 'dotted' });
  assert.equal(patch.style, 'dotted');
  assert.ok('width' in patch && patch.width === undefined, 'width back to the tool default');
  assert.ok(!('color' in patch), 'color stays');
  const d = { color: '#111', width: 7, style: 'dashed' };
  Object.assign(d, stylePatch({ color: '#222222', width: 3 }));
  assert.equal(d.color, '#222222');
  assert.equal(d.width, 3);
  assert.equal(d.style, undefined);
});

ok('default look per tool: set, read back checked, and reset', () => {
  const tpl = createTemplates(memStore());
  assert.equal(tpl.defaultStyle('trend'), null);
  tpl.setDefaultStyle('trend', { color: '#abcdef', width: 3, style: 'dashed', p1: { time: 1 } });
  assert.deepEqual(tpl.defaultStyle('trend'), { color: '#abcdef', width: 3, style: 'dashed' });
  assert.equal(tpl.defaultStyle('hline'), null);
  tpl.setDefaultStyle('trend', null);
  assert.equal(tpl.defaultStyle('trend'), null);
});

ok('indicator template: no ids saved; applying gives fresh ids and keeps the strategy on the chart', () => {
  const state = {
    indicators: [
      { id: 'a', type: 'ema', params: { length: 50 }, colors: { ma: '#f00' } },
      { id: 's', type: 'script', scriptId: 'sc1', params: { in0: 2 } },
      { id: 'b', type: 'rsi', params: { length: 7 }, hidden: true },
    ],
    activeStrategy: 's',
  };
  const tpl = indicatorTemplateOf(state);
  assert.ok(tpl.indicators.every((i) => !('id' in i)));
  assert.equal(tpl.activeStrategy, 1);
  state.indicators[0].params.length = 1;
  assert.equal(tpl.indicators[0].params.length, 50, 'a copy');
  let k = 0;
  const out = indicatorsFromTemplate(tpl, () => `n${k++}`);
  assert.deepEqual(out.indicators.map((i) => i.id), ['n0', 'n1', 'n2']);
  assert.equal(out.activeStrategy, 'n1');
  assert.equal(out.indicators[2].hidden, true);
  assert.equal(indicatorsFromTemplate({ indicators: [{ type: 'ema' }], activeStrategy: 5 }).activeStrategy, null);
  assert.deepEqual(indicatorsFromTemplate(null).indicators, []);
  assert.equal(indicatorTemplateOf({ indicators: [], activeStrategy: null }).activeStrategy, null);
});

ok('layout snapshot is a deep copy of grid, sync, charts and sizes', () => {
  const ws = { layout: '2v', active: 1, sync: { symbol: true }, charts: [{ symbol: 'A' }, { symbol: 'B' }] };
  const sizes = { shape: 'h(p,p)', sizes: [[0.7, 0.3]] };
  const snap = layoutSnapshot(ws, sizes);
  ws.charts[0].symbol = 'Z';
  sizes.sizes[0][0] = 0.1;
  assert.deepEqual(snap, { layout: '2v', active: 1, sync: { symbol: true }, charts: [{ symbol: 'A' }, { symbol: 'B' }], sizes: { shape: 'h(p,p)', sizes: [[0.7, 0.3]] } });
});

// --- New drawings start with the tool's saved default look (DrawingLayer.styleFor) -------------

function makeLayer(styleFor) {
  const chart = { timeScale: () => ({ coordinateToLogical: (x) => x / 10, logicalToCoordinate: (l) => l * 10, width: () => 800 }) };
  const series = { coordinateToPrice: (y) => 100 - y / 10, priceToCoordinate: (p) => (100 - p) * 10 };
  const layer = new DrawingLayer({ formatPrice: String, styleFor });
  layer.attached({ chart, series, requestUpdate() {} });
  layer.setBars(Array.from({ length: 100 }, (_, i) => ({ time: 1000 * i, open: 50, high: 60, low: 40, close: 55 })));
  layer.setContext(`K${Math.random()}`, 1000);
  return layer;
}

ok('a new one-click drawing takes the saved default look', () => {
  const layer = makeLayer((tool) => (tool === 'hline' ? { color: '#123456', width: 5, style: 'dotted' } : null));
  layer.setTool('hline');
  layer.handleClick({ point: { x: 100, y: 300 } });
  const d = layer.items[0];
  assert.equal(d.color, '#123456');
  assert.equal(d.width, 5);
  assert.equal(d.style, 'dotted');
});

ok('a new two-click drawing takes it too; tools without a default keep their own color', () => {
  const layer = makeLayer((tool) => (tool === 'trend' ? { color: '#654321', width: 3 } : null));
  layer.setTool('trend');
  layer.handleClick({ point: { x: 100, y: 300 } });
  layer.handleClick({ point: { x: 300, y: 200 } });
  assert.equal(layer.items[0].color, '#654321');
  assert.equal(layer.items[0].width, 3);
  layer.setTool('rect');
  layer.handleClick({ point: { x: 100, y: 300 } });
  layer.handleClick({ point: { x: 300, y: 200 } });
  assert.equal(layer.items[1].color, '#9C27B0');
  assert.equal(layer.items[1].width, undefined);
});

ok('a failing default lookup never stops drawing', () => {
  const layer = makeLayer(() => { throw new Error('storage gone'); });
  layer.setTool('hline');
  layer.handleClick({ point: { x: 100, y: 300 } });
  assert.equal(layer.items.length, 1);
});

console.log(`templates: ${n} checks passed`);
