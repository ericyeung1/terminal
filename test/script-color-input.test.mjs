// Explicit color settings through the actual worker and the page's sanitizer/coercion path.
// Run: node test/script-color-input.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS, normalizeColorInput, sanitizeResult, coerceParam, coerceParams } from '../public/js/script-sanitize.js';

let reply;
globalThis.self = { postMessage: (m) => { reply = structuredClone(m); } };
await import('../public/js/script-worker.js');

const run = (code, inputs = {}, bars = 0) => {
  const data = Object.fromEntries(['time', 'open', 'high', 'low', 'close', 'volume'].map((k) => [k,
    Float64Array.from({ length: bars }, (_, i) => k === 'time' ? 1700000000 + i * 60 : 100 + i),
  ]));
  reply = null;
  self.onmessage({ data: { id: 7, code, data, inputs, ctx: { tfSec: 60 } } });
  assert.equal(reply?.id, 7);
  return reply;
};
const success = (code, inputs = {}, bars = 0) => {
  const r = run(code, inputs, bars);
  assert.equal(r.ok, true, r.error);
  return { raw: r.result, clean: sanitizeResult(r.result, { bars }) };
};
const script = (def = "'#123456'") => `indicator('Color test', { overlay: true });
const color = input('Label color', ${def}, { type: 'color' });
log(typeof color, color);
plot(close, { color });
marker(true, { color, text: 'Count' });`;
const assertColor = (r, value, bars = 0) => {
  for (const out of [r.raw, r.clean]) {
    assert.equal(out.inputs[0].key, 'in0');
    assert.equal(out.inputs[0].type, 'color');
    assert.equal(out.logs[0], `string ${value}`);
    assert.equal(out.plots[0].color, value);
    assert.equal(out.plots[0].values.length, bars);
    assert.equal(out.markers.length, bars);
    assert.ok(out.markers.every((m) => m.color === value));
  }
};
const EVIL = '\"><img src=x onerror=alert(1)>';
const NO_CONVERSION = { toString() { throw new Error('must not stringify'); }, valueOf() { throw new Error('must not coerce'); } };

test('zero bars still declares color metadata and returns the default as text', () => {
  const r = success(script("'#000000'"));
  assertColor(r, '#000000');
  assert.equal(r.clean.inputs[0].def, '#000000');
  assert.equal(r.clean.inputs[0].options, undefined);
});

test('nonzero plots and markers receive the selected color', () => {
  assertColor(success(script(), { in0: '#abcdef' }, 3), '#abcdef', 3);
});

for (const value of ['#abcdef', '#ABCDEF', ' \t#Ab12Ef\r\n', '#000000', '#FFFFFF']) {
  test(`persisted valid color remains selected: ${JSON.stringify(value)}`, () => {
    const { clean: initial } = success(script());
    const params = coerceParams({ in0: value, obsolete: 'ignored' }, initial.inputs);
    const expected = value.trim().toLowerCase();
    assert.deepEqual(params, { in0: expected });
    assert.equal(coerceParam(value, initial.inputs[0]), expected);
    assertColor(success(script(), { in0: value }, 2), expected, 2);
    const rerun = success(script(), params, 2);
    assertColor(rerun, expected, 2);
    assert.equal(rerun.clean.inputs[0].def, '#123456');
    // Persistence is idempotent across repeated sanitize/coerce/run cycles.
    assert.deepEqual(coerceParams(params, rerun.clean.inputs), params);
  });
}

test('changing the declared default does not overwrite a valid saved color', () => {
  const r = success(script("'#FEDCBA'"), { in0: '#ABCDEF' });
  assertColor(r, '#abcdef');
  assert.equal(r.raw.inputs[0].def, '#fedcba');
  assert.deepEqual(coerceParams({ in0: '#ABCDEF' }, r.clean.inputs), { in0: '#abcdef' });
});

const invalidSaved = [
  ['missing', undefined], ['null', null], ['legacy Dark', 'Dark'], ['legacy Light', 'Light'],
  ['HTML', EVIL], ['CSS', '#123456; background:red'], ['short hex', '#abc'], ['alpha hex', '#123456ff'],
  ['bad hex', '#gggggg'], ['named color', 'red'], ['RGB function', 'rgb(0, 0, 0)'], ['empty', ''],
  ['whitespace', '  '], ['numeric-looking text', '0'], ['number', 123456], ['zero', 0], ['boolean', true],
  ['array', ['#abcdef']], ['object', { color: '#abcdef' }], ['no primitive conversion', NO_CONVERSION],
  ['huge shared array', new Array(100_000).fill(NO_CONVERSION)],
  ['oversized text', '#123456' + ' '.repeat(100_000)],
  ['over the pre-trim bound', ' '.repeat(58) + '#123456'],
];
for (const [name, value] of invalidSaved) {
  test(`invalid saved ${name} falls back without coercion or a worker error`, () => {
    const r = success(script("' #Ab12Ef '"), { in0: value }, 1);
    assertColor(r, '#ab12ef', 1);
    assert.equal(coerceParam(value, r.clean.inputs[0]), '#ab12ef');
    assert.deepEqual(coerceParams({ in0: value }, r.clean.inputs), { in0: '#ab12ef' });
  });
}

test('64-character valid colors normalize but longer input is rejected before trim', () => {
  const bounded = ' '.repeat(57) + '#ABCDEF';
  assert.equal(bounded.length, 64);
  assert.equal(normalizeColorInput(bounded), '#abcdef');
  assert.equal(normalizeColorInput(' ' + bounded), null);
  assertColor(success(script(JSON.stringify(bounded))), '#abcdef');
});

const invalidDefaults = [
  ['missing', 'undefined'], ['null', 'null'], ['number', '123456'], ['boolean', 'true'],
  ['short hex', "'#abc'"], ['alpha hex', "'#12345678'"], ['bad hex', "'#ghijkl'"],
  ['missing hash', "'abcdef'"], ['named color', "'black'"], ['RGB function', "'rgb(0, 0, 0)'"],
  ['empty', "''"], ['HTML', JSON.stringify(EVIL)], ['CSS', "'#123456; color:red'"],
  ['array', "['#abcdef']"], ['huge object', "new Array(100000).fill('#abcdef')"],
  ['no string conversion', "({ toString() { throw new Error('do not convert'); } })"],
  ['over the pre-trim bound', "' '.repeat(58) + '#123456'"],
  ['oversized text', "'#123456' + ' '.repeat(100000)"],
];
for (const [name, source] of invalidDefaults) {
  test(`invalid explicit default (${name}) reports the color format and input name`, () => {
    // A valid saved value cannot make an invalid declaration acceptable.
    const r = run(script(source), { in0: '#abcdef' });
    assert.equal(r.ok, false);
    assert.match(r.error, /input\("Label color"\): color default must be a #RRGGBB string/);
    assert.equal(r.line, 2);
  });
}

test('explicit color takes priority over options and ignores numeric constraints without inspecting them', () => {
  const r = success(`const color = input('Label color', '#ABCDEF', { type: 'color',
    get options() { throw new Error('options must be ignored'); },
    get min() { throw new Error('min must be ignored'); },
    get max() { throw new Error('max must be ignored'); },
    get step() { throw new Error('step must be ignored'); },
  }); log(color);`);
  for (const out of [r.raw, r.clean]) {
    assert.equal(out.inputs[0].type, 'color');
    assert.equal(out.inputs[0].def, '#abcdef');
    for (const k of ['options', 'min', 'max', 'step']) assert.equal(out.inputs[0][k], undefined);
    assert.equal(out.logs[0], '#abcdef');
  }
  const normalOptions = success(`input('Color', '#123456', { type: 'color', options: ['Dark', 'Light'] });`);
  assert.equal(normalOptions.raw.inputs[0].type, 'color');
  assert.equal(normalOptions.raw.inputs[0].options, undefined);
});

const mixedScript = `
const text = input('Hex-looking text', '#ABCDEF');
const select = input('Mode', 'Dark', { options: ['Dark', 'Light'] });
const number = input('Count', 14, { min: 1, max: 100, step: 1 });
const color = input('Label color', '#123456', { type: 'color' });
const bool = input('Enabled', true);
const hexSelect = input('Hex select', '#ABCDEF', { options: ['#ABCDEF', '#123456'] });
log(JSON.stringify([text, select, number, color, bool, hexSelect]));
`;
test('ordinary text, selects, numbers and bools preserve inference, values and ordinal keys', () => {
  const saved = { in0: '#FedCbA', in1: 'Light', in2: '21', in3: '#AbCdEf', in4: false, in5: '#123456' };
  const r = success(mixedScript, saved);
  for (const out of [r.raw, r.clean]) {
    assert.deepEqual(out.inputs.map((p) => p.type), ['text', 'select', 'number', 'color', 'bool', 'select']);
    assert.deepEqual(out.inputs.map((p) => p.key), ['in0', 'in1', 'in2', 'in3', 'in4', 'in5']);
    assert.deepEqual(JSON.parse(out.logs[0]), ['#FedCbA', 'Light', 21, '#abcdef', false, '#123456']);
    assert.deepEqual(out.inputs[1].options, ['Dark', 'Light']);
    assert.deepEqual(out.inputs[5].options, ['#ABCDEF', '#123456']);
  }
  const params = coerceParams(saved, r.clean.inputs);
  assert.deepEqual(params, { ...saved, in2: 21, in3: '#abcdef' });
  assert.deepEqual(success(mixedScript, params).clean.inputs, r.clean.inputs);
});

test('an eleven-input script retains its in7 color slot and all other saved parameters', () => {
  const code = `for (let i = 0; i < 11; i++) {
    if (i === 7) log(input('Label color', '#000000', { type: 'color' }));
    else input('Setting ' + i, i, { min: 0, max: 100 });
  }`;
  const saved = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`in${i}`, i === 7 ? '#AbCdEf' : i + 1]));
  const r = success(code, saved);
  assert.equal(r.clean.inputs.length, 11);
  assert.equal(r.clean.inputs[7].key, 'in7');
  assert.equal(r.clean.inputs[7].type, 'color');
  assert.equal(r.clean.inputs[7].def, '#000000');
  assert.deepEqual(coerceParams(saved, r.clean.inputs), { ...saved, in7: '#abcdef' });
  assert.equal(r.clean.logs[0], '#abcdef');
});

test('legacy coercion still clamps numbers, bounds text, checks selects and accepts only boolean bools', () => {
  const specs = success(mixedScript).clean.inputs;
  const result = coerceParams({ in0: 'x'.repeat(5000), in1: EVIL, in2: 200, in3: 'Dark', in4: 'false', in5: EVIL, in99: 'stale' }, specs);
  assert.deepEqual(result, { in0: 'x'.repeat(LIMITS.text), in1: 'Dark', in2: 100, in3: '#123456', in4: true, in5: '#ABCDEF' });
  assert.equal(coerceParam(-2, specs[2]), 1);
  assert.equal(coerceParam(NO_CONVERSION, specs[2]), 14);
});

test('a hex-looking string is never inferred as color, including with unrelated explicit types', () => {
  const r = success(`input('Ordinary', '#abc123');
    input('Text', '#abc123', { type: 'text' });
    input('Select', '#abc123', { options: ['#abc123', 'Dark'] });
    input('Select type ignored as before', '#abc123', { type: 'select' });`);
  assert.deepEqual(r.raw.inputs.map((p) => p.type), ['text', 'text', 'select', 'text']);
});

test('sanitizer allowlists color, rebuilds keys and strips hostile or nested metadata', () => {
  const big = new Array(100_000).fill(NO_CONVERSION);
  const inputs = [
    { key: EVIL, type: 'color', def: ' \t#AaBbCc ', options: big, min: big, max: big, step: big, extra: big },
    { key: '__proto__', type: 'color', def: EVIL },
    { type: 'color', def: big },
    { type: 'color', def: NO_CONVERSION },
    { type: 'color', def: '#123456' + ' '.repeat(100_000) },
    { type: 'color', def: '#abc' },
    { type: EVIL, def: 3 },
  ];
  const clean = sanitizeResult({ inputs }, { bars: 0 });
  assert.deepEqual(clean.inputs.map((p) => p.key), ['in0', 'in1', 'in2', 'in3', 'in4', 'in5', 'in6']);
  assert.deepEqual(clean.inputs.map((p) => p.def), ['#aabbcc', '#000000', '#000000', '#000000', '#000000', '#000000', 3]);
  assert.deepEqual(clean.inputs.map((p) => p.type), ['color', 'color', 'color', 'color', 'color', 'color', 'number']);
  for (const p of clean.inputs) {
    assert.equal(p.options, undefined);
    assert.equal(p.min, undefined);
    assert.equal(p.max, undefined);
    assert.equal(p.step, undefined);
    assert.equal('extra' in p, false);
    assert.equal(Object.getPrototypeOf(p), Object.prototype);
  }
  assert.equal(coerceParam('Dark', clean.inputs[1]), '#000000');
  assert.equal(coerceParam('#ABCDEF', clean.inputs[1]), '#abcdef');
});

test('coerceParam is safe even with malformed unsanitized color defaults', () => {
  for (const def of [undefined, null, 3, EVIL, '#abc', NO_CONVERSION, ['#abcdef'], ' '.repeat(100_000) + '#123456']) {
    assert.equal(coerceParam('Dark', { type: 'color', def }), '#000000');
    assert.equal(coerceParam('#ABCDEF', { type: 'color', def }), '#abcdef');
  }
  assert.equal(coerceParam(undefined, { type: 'color', def: ' #AbCdEf ' }), '#abcdef');
});

test('color inputs retain the existing worker and sanitizer count budgets', () => {
  const code = (count) => `for (let i = 0; i < ${count}; i++) input('Color ' + i, '#ABCDEF', { type: 'color' });`;
  const r = success(code(LIMITS.inputs));
  assert.equal(r.clean.inputs.length, LIMITS.inputs);
  assert.equal(r.clean.inputs.at(-1).key, `in${LIMITS.inputs - 1}`);
  const tooMany = run(code(LIMITS.inputs + 1));
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /at most 100 inputs/);
  const clean = sanitizeResult({ inputs: new Array(1000).fill({ type: 'color', def: '#ABCDEF' }) }, { bars: 0 });
  assert.equal(clean.inputs.length, LIMITS.inputs);
  assert.ok(clean.inputs.every((p, k) => p.type === 'color' && p.def === '#abcdef' && p.key === `in${k}`));
});
