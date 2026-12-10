import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SpecError,
  convertSpecFormat,
  detectScriptFormat,
  isStrategyCode,
  parseSpecDocument,
  parseYaml,
  stringifyYaml,
} from '../public/js/strategy-spec.js';

// Load real script-worker.js with minimal worker stand-in to test end-to-end execution.
let reply = null;
globalThis.self = { postMessage: (m) => { reply = m; } };
await import('../public/js/script-worker.js');

function runWorker(code, { n = 400, inputs = {}, ctx = {} } = {}) {
  const data = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + Math.sin(i / 8) * 0.015 + (i % 9 === 0 ? -0.005 : 0.002));
    data.time.push(1700000000 + i * 3600);
    data.open.push(o);
    data.close.push(c);
    data.high.push(Math.max(o, c) * 1.004);
    data.low.push(Math.min(o, c) * 0.996);
    data.volume.push(i % 20 === 0 ? 5000 : 1000);
    p = c;
  }
  const packed = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Float64Array.from(v)]));
  self.onmessage({ data: { id: 1, code, data: packed, inputs, ctx: { tfSec: 3600, ...ctx } } });
  return reply;
}

test('detectScriptFormat and isStrategyCode distinguish JS, YAML, and JSON accurately', () => {
  assert.equal(detectScriptFormat(`strategy('A'); plot(close);`), 'js');
  assert.equal(detectScriptFormat(`// comment\nindicator('B');`), 'js');
  assert.equal(detectScriptFormat(`{"name": "S", "entries": []}`), 'json');
  assert.equal(detectScriptFormat(`# YAML strategy\nname: Test\nentries:\n  - id: L\n    side: long\n    when: close > open`), 'yaml');
  assert.equal(detectScriptFormat(`---\nname: Doc\nstrategy:\n  capital: 5000`), 'yaml');

  assert.equal(isStrategyCode(`strategy('JS');`), true);
  assert.equal(isStrategyCode(`indicator('JS Ind');`), false);
  assert.equal(isStrategyCode(`name: S\nentries:\n  - side: long\n    when: close > open`), true);
  assert.equal(isStrategyCode(`type: indicator\nname: OnlyInd\nplots:\n  - series: close`), false);
  assert.equal(isStrategyCode(`{"name": "J", "strategy": {"capital": 5000}, "entries": []}`), true);
});

test('parseYaml handles nested mappings, sequences, flow collections, quoted hex colors, comments, and line errors', () => {
  const doc = parseYaml(`
# Leading comment
name: EMA Cross # inline comment
overlay: true
strategy:
  capital: 25000
  size: { percent: 50 }
  commission: 0.1
plots:
  - series: fast
    color: "#00BCD4"
    width: 2
  - { series: slow, color: '#FF9800' }
tags: [trend, "quoted, comma", 42, false, null]
`);
  assert.equal(doc.name, 'EMA Cross');
  assert.equal(doc.overlay, true);
  assert.equal(doc.strategy.capital, 25000);
  assert.deepEqual(doc.strategy.size, { percent: 50 });
  assert.equal(doc.plots[0].color, '#00BCD4');
  assert.equal(doc.plots[1].color, '#FF9800');
  assert.deepEqual(doc.tags, ['trend', 'quoted, comma', 42, false, null]);

  assert.throws(
    () => parseYaml(`name: Bad\n\tcapital: 100`),
    (err) => err instanceof SpecError && err.line === 2,
  );
});

test('convertSpecFormat round-trips YAML <-> JSON without losing strategy data', () => {
  const yaml = `
name: Round Trip
overlay: true
strategy:
  capital: 15000
  size:
    percent: 100
  commission: 0.05
inputs:
  fast:
    title: Fast
    default: 9
    min: 1
entries:
  - id: Long
    side: long
    when: crossover(close, ema(close, fast))
exits:
  - stopLoss: 2.5
    takeProfit: 5
`;
  const asJson = convertSpecFormat(yaml, 'json');
  assert.equal(detectScriptFormat(asJson), 'json');
  const backToYaml = convertSpecFormat(asJson, 'yaml');
  assert.equal(detectScriptFormat(backToYaml), 'yaml');
  assert.deepEqual(parseSpecDocument(backToYaml, 'yaml'), parseSpecDocument(yaml, 'yaml'));
  assert.ok(stringifyYaml({ a: [1, 2] }).includes('- 1'));
});

test('YAML strategy backtest matches identical JS strategy trades, equity, inputs, and plots', () => {
  const jsCode = `
    strategy('EMA Cross', { capital: 10000, size: { percent: 100 }, commission: 0.1 });
    const fastLen = input('Fast EMA', 9, { min: 1 });
    const slowLen = input('Slow EMA', 21, { min: 2 });
    const fast = ta.ema(close, fastLen);
    const slow = ta.ema(close, slowLen);
    plot(fast, { title: 'Fast', color: '#00BCD4' });
    plot(slow, { title: 'Slow', color: '#FF9800' });
    strategy.entry('Long', 'long', ta.crossover(fast, slow));
    strategy.entry('Short', 'short', ta.crossunder(fast, slow));
    strategy.exit({ stopLoss: 3, takeProfit: 6 });
  `;
  const yamlCode = `
name: EMA Cross
overlay: true
strategy:
  capital: 10000
  size:
    percent: 100
  commission: 0.1
inputs:
  fastLen:
    title: Fast EMA
    default: 9
    min: 1
  slowLen:
    title: Slow EMA
    default: 21
    min: 2
indicators:
  fast:
    fn: ema
    source: close
    length: $fastLen
  slow:
    fn: ema
    source: close
    length: $slowLen
plots:
  - series: fast
    title: Fast
    color: "#00BCD4"
  - series: slow
    title: Slow
    color: "#FF9800"
entries:
  - id: Long
    side: long
    when: crossover(fast, slow)
  - id: Short
    side: short
    when: crossunder(fast, slow)
exits:
  - stopLoss: 3
    takeProfit: 6
`;
  const jsRes = runWorker(jsCode);
  const yamlRes = runWorker(yamlCode);

  assert.equal(jsRes.ok, true, jsRes.error);
  assert.equal(yamlRes.ok, true, yamlRes.error);
  assert.equal(yamlRes.result.meta.strategy, true);
  assert.equal(yamlRes.result.plots.length, 2);
  assert.equal(yamlRes.result.inputs.length, 2);
  assert.equal(yamlRes.result.strategy.trades.length, jsRes.result.strategy.trades.length);
  assert.ok(yamlRes.result.strategy.trades.length > 3);
  assert.ok(Math.abs(yamlRes.result.strategy.summary.netProfit - jsRes.result.strategy.summary.netProfit) < 1e-6);

  // Input override dynamically changes backtest results
  const tuned = runWorker(yamlCode, { inputs: { in0: 5, in1: 13 } });
  assert.equal(tuned.ok, true, tuned.error);
  assert.notEqual(tuned.result.strategy.summary.netProfit, yamlRes.result.strategy.summary.netProfit);

  // Date range mode (noPlots) preserves identical backtest while omitting plots
  const ranged = runWorker(yamlCode, { ctx: { noPlots: true } });
  assert.equal(ranged.ok, true, ranged.error);
  assert.equal(ranged.result.plots.length, 0);
  assert.equal(ranged.result.strategy.trades.length, yamlRes.result.strategy.trades.length);
});

test('JSON strategy backtest supports structured condition objects, Pine lookback [1], multi-output indicators, and maxBars', () => {
  const jsonCode = JSON.stringify({
    name: 'Structured JSON Strategy',
    overlay: true,
    strategy: { capital: 5000, commission: 0.05, fillOn: 'close' },
    inputs: {
      fast: { title: 'MACD Fast', default: 12 },
      slow: { title: 'MACD Slow', default: 26 },
      sig: { title: 'MACD Signal', default: 9 },
    },
    indicators: {
      m: { fn: 'macd', source: 'close', fast: '$fast', slow: '$slow', signal: '$sig' },
      ma: 'ta.sma(close, 20)',
    },
    plots: [
      { series: 'ma', title: 'SMA 20', color: '#2563EB' },
    ],
    entries: [
      {
        id: 'Long',
        side: 'long',
        when: {
          all: [
            { crossover: ['m.macd', 'm.signal'] },
            'close > close[1]',
          ],
        },
      },
      {
        id: 'Short',
        side: 'short',
        when: {
          all: [
            { op: 'crossunder', left: 'm.macd', right: 'm.signal' },
            { op: '<', left: 'close', right: 'ma' },
          ],
        },
      },
    ],
    exits: [
      { stopLoss: 4, maxBars: 12 },
    ],
  }, null, 2);

  const res = runWorker(jsonCode);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.meta.name, 'Structured JSON Strategy');
  assert.equal(res.result.strategy.props.initialCapital, 5000);
  assert.equal(res.result.strategy.props.fillOn, 'close');
  assert.ok(res.result.strategy.trades.length > 0);
  assert.ok(res.result.strategy.trades.every((tr) => tr.bars <= 13));
});

test('worker reports actionable errors with line numbers for invalid YAML or JSON strategies', () => {
  const badJson = runWorker(`{\n  "name": "Broken",\n  "entries": [}\n}`);
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /JSON syntax error/);

  const badYaml = runWorker(`name: Bad\nindicators:\n  x:\n    fn: nonexistent_ta_fn\nentries:\n  - side: long\n    when: close > open`);
  assert.equal(badYaml.ok, false);
  assert.match(badYaml.error, /Unknown indicator function/);
});
