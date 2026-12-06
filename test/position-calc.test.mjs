import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POSITION_SETTINGS,
  POSITION_DEFAULTS_KEY,
  calcPositionMetrics,
  calcTargetPrice,
  calcTargetPriceByRr,
  formatMoney,
  formatPositionLabels,
  formatQty,
  formatRr,
  loadPositionDefaults,
  sanitizePositionSettings,
  savePositionDefaults,
} from '../public/js/position-calc.js';
import { DrawingLayer } from '../public/js/drawings.js';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

test('sanitizePositionSettings clamps invalid and out-of-range values safely', () => {
  assert.deepEqual(sanitizePositionSettings(null), DEFAULT_POSITION_SETTINGS);
  assert.deepEqual(sanitizePositionSettings({ accountSize: -50, riskPct: 250, tpMode: 'bogus', tpRr: -3, tpPct: 'abc' }), {
    accountSize: 0,
    riskPct: 100,
    tpMode: 'rr',
    tpRr: 0,
    tpPct: DEFAULT_POSITION_SETTINGS.tpPct,
  });
  assert.deepEqual(sanitizePositionSettings({ accountSize: 25000, riskPct: 1.5, tpMode: 'pct', tpRr: 3, tpPct: 4.5 }), {
    accountSize: 25000,
    riskPct: 1.5,
    tpMode: 'pct',
    tpRr: 3,
    tpPct: 4.5,
  });
});

test('loadPositionDefaults and savePositionDefaults round-trip via storage', () => {
  const st = makeMemoryStorage();
  assert.deepEqual(loadPositionDefaults(st), DEFAULT_POSITION_SETTINGS);
  const saved = savePositionDefaults({ accountSize: 50000, riskPct: 2, tpMode: 'rr', tpRr: 2.5, tpPct: 6 }, st);
  assert.deepEqual(saved, { accountSize: 50000, riskPct: 2, tpMode: 'rr', tpRr: 2.5, tpPct: 6 });
  assert.ok(st.getItem(POSITION_DEFAULTS_KEY));
  assert.deepEqual(loadPositionDefaults(st), { accountSize: 50000, riskPct: 2, tpMode: 'rr', tpRr: 2.5, tpPct: 6 });
});

test('calcTargetPrice computes Long and Short take profit targets and guards edge cases', () => {
  assert.equal(calcTargetPrice(100, 4, 'long'), 104);
  assert.equal(calcTargetPrice(100, 4, 'short'), 96);
  assert.equal(calcTargetPrice(0, 4, 'long'), null);
  assert.equal(calcTargetPrice(100, 0, 'long'), null);
  assert.equal(calcTargetPrice(100, 100, 'short'), null);
});

test('calcTargetPriceByRr computes Long and Short take profit targets from R:R multiple', () => {
  assert.equal(calcTargetPriceByRr(100, 98, 2.5, 'long'), 105);
  assert.equal(calcTargetPriceByRr(100, 102, 3, 'short'), 94);
  assert.equal(calcTargetPriceByRr(100, 100, 2, 'long'), null);
  assert.equal(calcTargetPriceByRr(100, 98, 0, 'long'), null);
  assert.equal(calcTargetPriceByRr(10, 15, 2, 'short'), null); // 10 - 5*2 = 0 (invalid <= 0)
});

test('calcPositionMetrics calculates Long position size, TP profit, SL loss, and R:R', () => {
  // Account $10,000, Risk 1% = $100 max risk. Entry $100, Stop $98 ($2 stop distance) => Qty = 50.
  // Target $106 ($6 target distance) => TP Profit = +$300, SL Loss = -$100, R:R = 3.0.
  const m = calcPositionMetrics({
    side: 'long',
    entry: 100,
    target: 106,
    stop: 98,
    accountSize: 10000,
    riskPct: 1,
  });
  assert.equal(m.valid, true);
  assert.equal(m.riskAmount, 100);
  assert.equal(m.qty, 50);
  assert.equal(m.positionValue, 5000);
  assert.equal(m.tpProfit, 300);
  assert.equal(m.slLoss, -100);
  assert.equal(m.rr, 3);
  assert.equal(m.signedRr, 3);
  assert.equal(m.tpPct, 6);
  assert.equal(m.slPct, -2);
});

test('calcPositionMetrics calculates Short position size and TP profit for high-priced crypto', () => {
  // Account $25,000, Risk 2% = $500 risk. Entry $50,000, Stop $51,000 ($1,000 dist) => Qty = 0.5 BTC.
  // Target $47,500 (-5%, $2,500 dist) => TP Profit = +$1,250, SL Loss = -$500, R:R = 2.5.
  const m = calcPositionMetrics({
    side: 'short',
    entry: 50000,
    target: 47500,
    stop: 51000,
    accountSize: 25000,
    riskPct: 2,
  });
  assert.equal(m.valid, true);
  assert.equal(m.qty, 0.5);
  assert.equal(m.positionValue, 25000);
  assert.equal(m.tpProfit, 1250);
  assert.equal(m.slLoss, -500);
  assert.equal(m.rr, 2.5);
  assert.equal(m.signedRr, 2.5);
  assert.equal(m.tpPct, 5);
  assert.equal(m.slPct, -2);
});

test('calcPositionMetrics guards zero stop distance or zero risk gracefully', () => {
  const zeroStop = calcPositionMetrics({
    side: 'long', entry: 100, target: 105, stop: 100, accountSize: 10000, riskPct: 1,
  });
  assert.equal(zeroStop.valid, false);
  assert.equal(zeroStop.qty, 0);
  assert.equal(zeroStop.tpProfit, 0);

  const zeroRisk = calcPositionMetrics({
    side: 'long', entry: 100, target: 105, stop: 95, accountSize: 10000, riskPct: 0,
  });
  assert.equal(zeroRisk.valid, false);
  assert.equal(zeroRisk.qty, 0);
});

test('formatQty, formatMoney, and formatRr adapt precision cleanly across scales', () => {
  assert.equal(formatQty(0), '—');
  assert.equal(formatQty(1500.4), '1,500');
  assert.equal(formatQty(66.6667), '66.67');
  assert.equal(formatQty(0.02567), '0.0257');
  assert.equal(formatMoney(300, { signed: true }), '+$300.00');
  assert.equal(formatMoney(-100, { signed: true }), '-$100.00');
  assert.equal(formatMoney(12500, { signed: true }), '+$12,500');
  assert.equal(formatRr(2.5), '2.50R');
  assert.equal(formatRr(NaN), '0.00R');
});

test('formatPositionLabels displays TP as R:R along with price, profit, Qty, and Risk', () => {
  const res = formatPositionLabels({
    side: 'long',
    entry: 100,
    target: 104,
    stop: 98,
    formatPrice: (v) => v.toFixed(2),
    pos: { accountSize: 10000, riskPct: 1, tpMode: 'rr', tpRr: 2 },
  });
  assert.equal(res.targetText, 'TP 2.00R · 104.00 (+4.00%) · +$200.00');
  assert.equal(res.centerText, 'Long · Qty 50 · $5,000.00');
  assert.equal(res.stopText, 'Stop 98.00 (-2.00%) · -$100.00 (1%)');
});

test('DrawingLayer applies saved R:R position defaults on click-click and renders TP R:R on canvas', () => {
  const st = makeMemoryStorage();
  globalThis.localStorage = st;
  try {
    savePositionDefaults({ accountSize: 20000, riskPct: 2, tpMode: 'rr', tpRr: 2.5, tpPct: 5 }, st);

    const chart = {
      timeScale: () => ({
        coordinateToLogical: (x) => x / 10,
        logicalToCoordinate: (l) => l * 10,
        width: () => 800,
      }),
    };
    const series = {
      coordinateToPrice: (y) => 200 - y / 10,
      priceToCoordinate: (p) => (200 - p) * 10,
    };
    const layer = new DrawingLayer({ formatPrice: (v) => v.toFixed(2) });
    layer.attached({ chart, series, requestUpdate() {} });
    layer.setBars(Array.from({ length: 100 }, (_, i) => ({ time: 1000 * i, open: 100, high: 110, low: 90, close: 100 })));
    layer.setContext('POS_TEST', 1000);

    // Click-click placement at entry = 100 (y = 1000): default pane height 400 -> dy = 28px -> stop 97.2 (dist 2.8),
    // and saved 2.5R default TP sets target = 100 + 2.8 * 2.5 = 107.
    layer.setTool('long');
    layer.handleClick({ point: { x: 200, y: 1000 } });
    layer.handleClick({ point: { x: 201, y: 1000 } });
    const d = layer.items.at(-1);
    assert.deepEqual(d.pos, { accountSize: 20000, riskPct: 2, tpMode: 'rr', tpRr: 2.5, tpPct: 5 });
    assert.equal(d.p1.price, 100);
    assert.ok(Math.abs(d.p3.price - 97.2) < 1e-9);
    assert.ok(Math.abs(d.p2.price - 107) < 1e-9);

    const texts = [];
    const ctx = new Proxy({}, {
      get: (_, k) => (k === 'measureText' ? (s) => ({ width: String(s).length * 7 })
        : k === 'fillText' ? (txt) => texts.push(txt)
        : () => {}),
      set: () => true,
    });
    layer._drawItem(ctx, d, { width: 800, height: 1200 }, true);
    // Risk = $400 (2% of $20,000), stopDist = $2.8 => Qty = 142.86, TP Profit = +$1,000.00 (2.50R).
    assert.ok(texts.some((s) => s.includes('TP 2.50R') && s.includes('+$1,000.00')), `expected TP R:R label, got ${JSON.stringify(texts)}`);
    assert.ok(texts.some((s) => s.includes('Qty 142.86')), `expected Qty label, got ${JSON.stringify(texts)}`);
    assert.ok(texts.some((s) => s.includes('-$400.00 (2%)')), `expected Risk label, got ${JSON.stringify(texts)}`);
  } finally {
    delete globalThis.localStorage;
  }
});
