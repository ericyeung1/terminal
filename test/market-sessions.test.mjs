import test from 'node:test';
import assert from 'node:assert/strict';
import {
  usEasternMinutesOfDay,
  classifyUsMarketSession,
  isUsSessionSymbol,
  sessionBandColors,
  computeSessionRuns,
  sessionBadgeMeta,
} from '../public/js/market-sessions.js';

test('usEasternMinutesOfDay converts UTC timestamps accurately across EST and EDT', () => {
  // Winter EST (UTC-5): 2026-01-15 14:30 UTC == 09:30 ET (570 mins)
  const estOpen = Math.floor(Date.UTC(2026, 0, 15, 14, 30, 0) / 1000);
  assert.equal(usEasternMinutesOfDay(estOpen), 570);

  // Summer EDT (UTC-4): 2026-07-15 13:30 UTC == 09:30 ET (570 mins)
  const edtOpen = Math.floor(Date.UTC(2026, 6, 15, 13, 30, 0) / 1000);
  assert.equal(usEasternMinutesOfDay(edtOpen), 570);
});

test('classifyUsMarketSession separates pre, rth, post, and overnight accurately', () => {
  // Winter EST (UTC-5) on 2026-12-09
  const pre = Math.floor(Date.UTC(2026, 11, 9, 13, 0, 0) / 1000);       // 08:00 ET
  const rth = Math.floor(Date.UTC(2026, 11, 9, 15, 30, 0) / 1000);      // 10:30 ET
  const post = Math.floor(Date.UTC(2026, 11, 9, 22, 0, 0) / 1000);      // 17:00 ET
  const overnight = Math.floor(Date.UTC(2026, 11, 10, 2, 0, 0) / 1000); // 21:00 ET

  assert.equal(classifyUsMarketSession(pre), 'pre');
  assert.equal(classifyUsMarketSession(rth), 'rth');
  assert.equal(classifyUsMarketSession(post), 'post');
  assert.equal(classifyUsMarketSession(overnight), 'overnight');
});

test('isUsSessionSymbol allows US Yahoo/Moomoo equities and excludes crypto, FX, indices, and non-US markets', () => {
  assert.equal(isUsSessionSymbol('YAHOO:SPY'), true);
  assert.equal(isUsSessionSymbol('YAHOO:AAPL'), true);
  assert.equal(isUsSessionSymbol('MOOMOO:US.AAPL'), true);
  assert.equal(isUsSessionSymbol('MOOMOO:US.SPY'), true);
  assert.equal(isUsSessionSymbol('MOOMOO:HK.00700'), false);
  assert.equal(isUsSessionSymbol('YAHOO:0700.HK'), false);
  assert.equal(isUsSessionSymbol('BINANCE:BTCUSDT'), false);
  assert.equal(isUsSessionSymbol('YAHOO:EURUSD=X'), false);
  assert.equal(isUsSessionSymbol('YAHOO:GC=F'), false);
  assert.equal(isUsSessionSymbol('YAHOO:^GSPC'), false);
});

test('computeSessionRuns groups contiguous extended sessions and emits transition dividers', () => {
  const base = Math.floor(Date.UTC(2026, 11, 9, 12, 0, 0) / 1000); // 07:00 ET (pre)
  const bars = [
    { time: base },                // 07:00 ET -> pre (0)
    { time: base + 3600 },         // 08:00 ET -> pre (1)
    { time: base + 3 * 3600 },     // 10:00 ET -> rth (2)
    { time: base + 5 * 3600 },     // 12:00 ET -> rth (3)
    { time: base + 10 * 3600 },    // 17:00 ET -> post (4)
    { time: base + 11 * 3600 },    // 18:00 ET -> post (5)
    { time: base + 14 * 3600 },    // 21:00 ET -> overnight (6)
  ];

  const { runs, dividers, overnightGaps } = computeSessionRuns(bars, 0, bars.length - 1);
  assert.deepEqual(runs, [
    { session: 'pre', startIdx: 0, endIdx: 1 },
    { session: 'post', startIdx: 4, endIdx: 5 },
    { session: 'overnight', startIdx: 6, endIdx: 6 },
  ]);
  assert.deepEqual(dividers, [2, 4, 6]);
  assert.deepEqual(overnightGaps, []);
});

test('computeSessionRuns unshifts tzOffset-adjusted chart timestamps and detects overnight gaps', () => {
  // Chart bars shifted by EST (-18000s) so bar.time = utcSec - 18000
  const tzOffset = -18000;
  const estBar = (day, h, m = 0) => Math.floor(Date.UTC(2026, 11, day, h, m, 0) / 1000);
  const bars = [
    { time: estBar(8, 7, 0) },   // 07:00 ET -> pre (0)
    { time: estBar(8, 9, 30) },  // 09:30 ET -> rth (1)
    { time: estBar(8, 15, 45) }, // 15:45 ET -> rth (2)
    { time: estBar(8, 16, 0) },  // 16:00 ET -> post (3)
    { time: estBar(8, 19, 45) }, // 19:45 ET -> post (4)
    { time: estBar(9, 4, 0) },   // 04:00 ET next day -> pre (5) [overnight gap!]
  ];
  const { runs, dividers, overnightGaps } = computeSessionRuns(bars, 0, bars.length - 1, tzOffset);
  assert.deepEqual(runs, [
    { session: 'pre', startIdx: 0, endIdx: 0 },
    { session: 'post', startIdx: 3, endIdx: 4 },
    { session: 'pre', startIdx: 5, endIdx: 5 },
  ]);
  assert.deepEqual(dividers, [1, 3, 5]);
  assert.deepEqual(overnightGaps, [5]);
});

test('sessionBandColors and sessionBadgeMeta return valid dark/light palettes and labels', () => {
  const dark = sessionBandColors('dark');
  const light = sessionBandColors('light');
  assert.ok(dark.pre && dark.post && dark.overnight && dark.overnightBorder && dark.divider);
  assert.ok(light.pre && light.post && light.overnight && light.overnightBorder && light.divider);
  assert.equal(sessionBadgeMeta('post').short, 'Post');
  assert.equal(sessionBadgeMeta('pre').short, 'Pre');
  assert.equal(sessionBadgeMeta('rth').short, 'Open');
});
