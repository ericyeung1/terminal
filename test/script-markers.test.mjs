import assert from 'node:assert/strict';
import { markerSize, sanitizeResult } from '../public/js/script-sanitize.js';

let reply;
globalThis.self = { postMessage: result => { reply = result; } };
await import('../public/js/script-worker.js');
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok   ${name}`);
}
function run(source, n = 4) {
  const prices = Array(n).fill(100);
  const data = { time: Array.from({length:n}, (_,i) => 1700000000 + i * 300), open: prices,
    high: prices, low: prices, close: prices, volume: prices };
  reply = null;
  self.onmessage({ data: { id: 1, code: source, data, ctx: {tfSec:300}, inputs: {} } });
  assert.ok(reply?.ok, reply?.error);
  return { raw: reply.result, clean: sanitizeResult(reply.result, {bars:n}) };
}

test('omitting size preserves the existing marker size', () => {
  const {raw, clean} = run("indicator('Default'); marker(true, {shape:'up', text:'Buy'});");
  assert.equal(raw.markers.length, 4);
  assert.ok(raw.markers.every(marker => marker.size === 1 && marker.shape === 'arrowUp'));
  assert.deepEqual(clean.markers, raw.markers);
});
test('size zero survives the worker and sanitizer without removing text', () => {
  const {raw, clean} = run("indicator('Text', {overlay:true}); marker(true, {size:0, text:'2', color:'#000000', position:'below'});");
  for (const result of [raw, clean]) {
    assert.ok(result.markers.every(marker => marker.size === 0 && marker.text === '2'
      && marker.color === '#000000' && marker.position === 'belowBar'));
  }
});
test('explicit size one matches the old default', () => {
  assert.deepEqual(run("marker(true, {size:1, text:'Buy'});").clean.markers,
    run("marker(true, {text:'Buy'});").clean.markers);
});
test('fractional sizes are preserved', () => assert.ok(run("marker(true, {size:0.5, text:'Half'});").clean.markers.every(marker => marker.size === 0.5)));
test('sizes above the bound are clamped', () => assert.ok(run("marker(true, {size:100});").clean.markers.every(marker => marker.size === 4)));
test('negative sizes are clamped to zero', () => assert.ok(run("marker(true, {size:-10});").clean.markers.every(marker => marker.size === 0)));
test('nonfinite sizes fall back to one', () => {
  for (const value of ['NaN', 'Infinity', '-Infinity']) assert.ok(run(`marker(true, {size:${value}});`).clean.markers.every(marker => marker.size === 1));
});
test('missing, null and invalid sizes fall back to one', () => {
  for (const value of [undefined, null, '', 'bad', [], {}, '0'.repeat(65)]) assert.equal(markerSize(value), 1);
});
test('numeric string zero is preserved', () => assert.equal(markerSize('0'), 0));
test('sanitizer applies the same bounds to raw worker results', () => {
  const values = [undefined, 0, 0.5, 1, 4, 99, -1, NaN, Infinity, null, '0', 'bad'];
  const markers = values.map((size, i) => ({i, size, text:'Label', shape:'circle', color:'#000000', position:'belowBar'}));
  const r = sanitizeResult({markers}, {bars:values.length});
  assert.deepEqual(r.markers.map(marker => marker.size), [1, 0, 0.5, 1, 4, 4, 0, 1, 1, 1, 0, 1]);
});
test('sanitizer does not execute conversion methods on marker size objects', () => {
  let touched = false;
  const value = { valueOf() {touched=true; throw new Error('must not execute');}, toString() {touched=true; return '0';} };
  const r = sanitizeResult({markers:[{i:0, size:value, text:'Text'}]}, {bars:1});
  assert.equal(touched, false);
  assert.equal(r.markers[0].size, 1);
});
test('malformed HTML, shape, position and color are still sanitized', () => {
  const r = sanitizeResult({markers:[{i:0, size:0, text:'1234567890123456789012345', shape:'<img>', position:'<svg>', color:'red;bad'}]}, {bars:1});
  assert.deepEqual(r.markers[0], {i:0, size:0, text:'12345678901234567890', shape:'circle', position:'aboveBar', color:'#4FA3F7'});
});
test('text-only labels still follow marker conditions', () => {
  const {clean} = run("marker(bar_index.map(i => i % 2 === 1), {size:0, text:'Even'});", 6);
  assert.deepEqual(clean.markers.map(marker => marker.i), [1, 3, 5]);
});
test('text-only labels are sorted and out-of-range markers are dropped', () => {
  const r = sanitizeResult({markers:[{i:3,size:0,text:'4'}, {i:-1,size:0}, {i:1,size:0,text:'2'}, {i:4,size:0}]}, {bars:4});
  assert.deepEqual(r.markers.map(marker => [marker.i, marker.size, marker.text]), [[1,0,'2'], [3,0,'4']]);
});
test('all existing shapes and positions can also carry text-only labels', () => {
  for (const shape of ['up', 'down', 'circle', 'square']) {
    for (const position of ['above', 'below', 'inside']) {
      const {clean} = run(`marker(true, {shape:'${shape}', position:'${position}', text:'Label', size:0});`);
      assert.ok(clean.markers.every(marker => marker.size === 0 && marker.text === 'Label'));
    }
  }
});
test('zero-sized markers without text do not throw', () => assert.equal(run('marker(true, {size:0});').clean.markers.length, 4));
test('marker count and output-size limits still apply', () => assert.equal(run("marker(true, {size:0, text:'Label'});", 6000).clean.markers.length, 5000));
test('empty data produces no markers', () => assert.equal(run("marker(true, {size:0, text:'Label'});", 0).clean.markers.length, 0));
console.log(`${passed} script-marker checks passed`);
