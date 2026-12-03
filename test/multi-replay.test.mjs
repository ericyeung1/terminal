import assert from 'node:assert/strict';
import { tfById } from '../public/js/timeframes.js';
import {
  barEndUtc, barUtcBounds, sliceForClock, findCrosshairIndex, clampReplayPosition, MultiReplayController,
} from '../public/js/multi-replay.js';

const DAY = 86400;
const m5 = tfById('5m');
const h1 = tfById('1h');
const h4 = tfById('4h');
const d1 = tfById('1D');
const w1 = tfById('1W');
const mo1 = tfById('1M');
const tz = -18000; // EST

const oct12 = Date.UTC(2026, 9, 12, 0, 0, 0) / 1000;
const oct15 = Date.UTC(2026, 9, 15, 0, 0, 0) / 1000;
const oct16 = Date.UTC(2026, 9, 16, 0, 0, 0) / 1000;
const oct19 = Date.UTC(2026, 9, 19, 0, 0, 0) / 1000;

// --- 1. Crosshair alignment between 1D/1W and 4H (fixes Oct 19 -> Oct 16 bug) ---
const nvda4h = [
  { time: oct15 + 19 * 3600, utcTime: oct15 + 23 * 3600, open: 217, high: 218, low: 216, close: 217, volume: 0 },
  { time: oct16 + 3 * 3600,  utcTime: oct16 + 7 * 3600,  open: 217, high: 218, low: 216, close: 216.5, volume: 0 },
  { time: oct16 + 7 * 3600,  utcTime: oct16 + 11 * 3600, open: 216.5, high: 219, low: 215, close: 217.5, volume: 50000 },
  { time: oct16 + 19 * 3600, utcTime: oct16 + 23 * 3600, open: 214, high: 215, low: 213, close: 213.75, volume: 0 },
  { time: oct19 + 3 * 3600,  utcTime: oct19 + 7 * 3600,  open: 214, high: 216, low: 213, close: 215, volume: 0 },
];
const aapl1d = [
  { time: oct15, open: 340, high: 343, low: 339, close: 342, volume: 20e6 },
  { time: oct16, open: 341.64, high: 346.50, low: 340.75, close: 343.46, volume: 35e6 },
  { time: oct19, open: 343.50, high: 347.00, low: 342.50, close: 346.00, volume: 30e6 },
];
const soxl1wOct = [
  { time: oct12, open: 139, high: 142, low: 93, close: 93.67, volume: 400e6 },
  { time: oct19, open: 100, high: 105, low: 98, close: 103, volume: 120e6 },
];

const bOct19 = barUtcBounds(aapl1d, 2, d1, tz);
assert.equal(findCrosshairIndex(nvda4h, h4, tz, { ...bOct19, srcTfSec: d1.sec, srcTzOffset: tz }), 4);
const bOct16 = barUtcBounds(aapl1d, 1, d1, tz);
assert.equal(findCrosshairIndex(nvda4h, h4, tz, { ...bOct16, srcTfSec: d1.sec, srcTzOffset: tz }), 3);

// --- 2. Exact SOXL 4H (EXT ON) == SOXL D == SOXL W price parity at 2026-02-05 08:00 · 4H ---
const feb2 = Date.UTC(2026, 1, 2, 0, 0, 0) / 1000; // Mon Feb 2
const feb4 = Date.UTC(2026, 1, 4, 0, 0, 0) / 1000; // Wed Feb 4
const feb5 = Date.UTC(2026, 1, 5, 0, 0, 0) / 1000; // Thu Feb 5

const soxl4h = [
  { time: feb4 + 12 * 3600, utcTime: feb4 + 17 * 3600, open: 55.00, high: 56.00, low: 52.50, close: 53.15, volume: 60e6 },
  { time: feb5 + 4 * 3600,  utcTime: feb5 + 9 * 3600,  open: 53.00, high: 58.90, low: 52.80, close: 53.14, volume: 1e6 }, // pre-market spike 58.90!
  { time: feb5 + 8 * 3600,  utcTime: feb5 + 13 * 3600, open: 53.14, high: 55.78, low: 50.01, close: 54.25, volume: 71.24e6 },
  { time: feb5 + 12 * 3600, utcTime: feb5 + 17 * 3600, open: 54.25, high: 55.20, low: 52.00, close: 53.80, volume: 65e6 },
];
const soxl1d = [
  { time: feb2, open: 62.00, high: 64.00, low: 58.00, close: 59.00, volume: 120e6 },
  { time: feb4, open: 56.00, high: 57.00, low: 52.50, close: 53.15, volume: 130e6 },
  { time: feb5, open: 53.14, high: 55.78, low: 50.01, close: 53.80, volume: 140e6 }, // official regular-session High is 55.78
];
const soxl1w = [
  { time: feb2, open: 62.00, high: 64.00, low: 50.01, close: 54.50, volume: 500e6 },
];
const aaplFeb4h = [
  { time: feb4 + 12 * 3600, utcTime: feb4 + 17 * 3600, open: 274.00, high: 275.50, low: 273.00, close: 274.50, volume: 15e6 },
  { time: feb5 + 4 * 3600,  utcTime: feb5 + 9 * 3600,  open: 274.80, high: 282.00, low: 274.00, close: 275.00, volume: 0.2e6 }, // pre-market spike 282!
  { time: feb5 + 8 * 3600,  utcTime: feb5 + 13 * 3600, open: 275.00, high: 276.50, low: 274.20, close: 275.22, volume: 18e6 },
];
const aaplFeb1d = [
  { time: feb4, open: 273.50, high: 275.50, low: 272.80, close: 274.50, volume: 40e6 },
  { time: feb5, open: 275.00, high: 277.00, low: 274.00, close: 276.10, volume: 42e6 }, // official High 277.00
];

function makeMockView(symbol, tf, all, ext = false) {
  return {
    destroyed: false,
    state: { symbol, tf: tf.id },
    tf,
    meta: { tzOffset: tz },
    feed: { ext },
    bars: all.slice(),
    replay: null,
    lastCrosshair: null,
    get lastBar() { return this.bars[this.bars.length - 1]; },
    leaveMultiReplayPick() {},
    attachMultiReplay(clock, speed) { this.replay = { all: all.slice(), idx: -1, speed, clock, managed: true, forming: false }; },
    seedMultiReplay(clock, speed) { this.replay = { all: [], idx: -1, speed, clock, managed: true, forming: false }; },
    applyReplayClock(clock, donors) {
      const { closedIdx, bars, forming } = sliceForClock(this.replay.all, this.tf, tz, clock, donors);
      this.replay.idx = closedIdx;
      this.replay.clock = clock;
      this.replay.forming = forming;
      this.bars = bars;
      return { newClosedBars: [], lastBar: this.lastBar || null, forming };
    },
    syncReplayBar() {},
    showCrosshairAt() { this.lastCrosshair = null; },
    endMultiReplay() { this.replay = null; },
  };
}

const vSOXL4h = makeMockView('YAHOO:SOXL', h4, soxl4h, true);
const vSOXL1d = makeMockView('YAHOO:SOXL', d1, soxl1d, false);
const vSOXL1w = makeMockView('YAHOO:SOXL', w1, soxl1w, false);
const vAAPL1d = makeMockView('YAHOO:AAPL', d1, aaplFeb1d, false);

const requested = [];
const ctrl = new MultiReplayController({
  getViews: () => [vSOXL4h, vSOXL1d, vSOXL1w, vAAPL1d],
  getActiveView: () => vSOXL4h,
  createFeed: (symbol, tf, opts) => {
    requested.push({ symbol, tf: tf.id, ext: !!opts?.ext });
    return {
      loadInitial: async () => ({
        meta: { tzOffset: tz },
        bars: symbol === 'YAHOO:AAPL' && tf.id === '4h' ? aaplFeb4h : [],
      }),
      close() {},
    };
  },
});

// Pick Feb 4 12:00 (index 0 on SOXL 4H), step to Feb 5 04:00 (idx 1), then step to Feb 5 08:00 (idx 2)
ctrl.pickAtView(vSOXL4h, 0);
await new Promise((r) => setTimeout(r, 20));

// AAPL 1D must request 4h with ext=true matching the SOXL 4H driver!
assert.ok(requested.some((r) => r.symbol === 'YAHOO:AAPL' && r.tf === '4h' && r.ext === true));
// SOXL 4H is already open so NO redundant background SOXL 4h donor should be requested!
assert.ok(!requested.some((r) => r.symbol === 'YAHOO:SOXL' && r.tf === '4h'));

assert.equal(ctrl.step(), true); // Feb 5 04:00–08:00
assert.equal(ctrl.step(), true); // Feb 5 08:00–12:00

// ALL THREE SOXL charts MUST show exact close 54.25, AND pre-market spike 58.90 must be clamped to official High 55.78!
assert.equal(vSOXL4h.lastBar.close, 54.25);
assert.equal(vSOXL1d.lastBar.close, 54.25);
assert.equal(vSOXL1w.lastBar.close, 54.25);
assert.equal(vSOXL1d.lastBar.high, 55.78);
assert.ok(vSOXL1d.lastBar.high <= soxl1d[2].high);

// AAPL 1D MUST show exact 12:00 price 275.22, AND pre-market spike 282.00 must be clamped to official High 277.00!
assert.equal(vAAPL1d.lastBar.close, 275.22);
assert.equal(vAAPL1d.lastBar.high, 277.00);
assert.ok(vAAPL1d.lastBar.high <= aaplFeb1d[1].high);

ctrl.stop(false);

// --- 3. Calendar bounds & Crypto UTC/local alignment ---
const sunNov15 = Date.UTC(2026, 10, 15, 0, 0, 0) / 1000;
assert.equal(barUtcBounds([{ time: sunNov15, open: 100, high: 120, low: 95, close: 118, volume: 80000 }], 0, w1, tz).endChart - sunNov15, 7 * DAY);
const oct31 = Date.UTC(2026, 9, 31, 0, 0, 0) / 1000;
assert.equal(barUtcBounds([{ time: oct31, open: 1, high: 2, low: 1, close: 2, volume: 1 }], 0, mo1, tz).endChart, Date.UTC(2026, 11, 1) / 1000);

const monUtc = Date.UTC(2026, 10, 16, 0, 0, 0) / 1000;
const crypto5m = [{ time: monUtc + tz, utcTime: monUtc, open: 90000, high: 90500, low: 89900, close: 90400, volume: 12 }];
const crypto1W = [
  { time: monUtc - 7 * DAY, open: 85000, high: 90000, low: 84000, close: 90000, volume: 5000 },
  { time: monUtc,           open: 90000, high: 99000, low: 88000, close: 97000, volume: 9000 },
];
const cs1w = sliceForClock(crypto1W, w1, 0, barEndUtc(crypto5m, 0, m5, tz), [{ tf: m5, bars: crypto5m, tzOffset: tz }]);
assert.equal(cs1w.forming, true);
assert.equal(cs1w.bars[1].close, 90400);

// --- 4. Draggable replay bar position clamping ---
const clamped = clampReplayPosition({ x: 9999, y: -50 }, { width: 1200, height: 800 }, { width: 320, height: 40 });
assert.equal(clamped.x, 1200 - 320 - 8);
assert.equal(clamped.y, 8);

console.log('multi-replay.test.mjs: all assertions passed');
