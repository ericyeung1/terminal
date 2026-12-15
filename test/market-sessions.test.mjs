import test from 'node:test';
import assert from 'node:assert/strict';
import {
  usEasternMinutesOfDay,
  classifyUsMarketSession,
  currentUsMarketSession,
  isUsRthNow,
  isUsSessionSymbol,
  sessionBandColors,
  computeSessionRuns,
  sessionBadgeMeta,
  EXT_LINE_COLORS,
  resolvePriceLineState,
} from '../public/js/market-sessions.js';
import { createYahooQuotes } from '../services/yahoo-quotes.mjs';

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

test('isUsRthNow and currentUsMarketSession switch on the exact second at 09:30:00 and 16:00:00 ET', () => {
  // 2026-01-15 (Thursday, EST = UTC-5)
  const preLastSec = Date.UTC(2026, 0, 15, 14, 29, 59); // 09:29:59 ET
  const rthFirstSec = Date.UTC(2026, 0, 15, 14, 30, 0); // 09:30:00 ET
  const rthLastSec = Date.UTC(2026, 0, 15, 20, 59, 59); // 15:59:59 ET
  const postFirstSec = Date.UTC(2026, 0, 15, 21, 0, 0); // 16:00:00 ET
  const saturday = Date.UTC(2026, 0, 17, 16, 0, 0);     // Sat 11:00 ET

  assert.equal(currentUsMarketSession(preLastSec), 'pre');
  assert.equal(isUsRthNow(preLastSec), false);
  assert.equal(currentUsMarketSession(rthFirstSec), 'rth');
  assert.equal(isUsRthNow(rthFirstSec), true);
  assert.equal(currentUsMarketSession(rthLastSec), 'rth');
  assert.equal(isUsRthNow(rthLastSec), true);
  assert.equal(currentUsMarketSession(postFirstSec), 'post');
  assert.equal(isUsRthNow(postFirstSec), false);
  assert.equal(currentUsMarketSession(saturday), 'closed');
  assert.equal(isUsRthNow(saturday), false);
});

test('resolvePriceLineState aligns US RTH, extended hours, closed, non-US, crypto, and replay with TradingView', () => {
  const UP = '#089981';
  const DOWN = '#F23645';

  // 1. US equity during RTH: native LWC price line ON (pixel-locked to candle close), stale ext cleared, no manual lines
  const rth = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: false, session: 'rth',
    barColor: UP, metaPrice: 500, ext: { price: 502, session: 0 },
  });
  assert.deepEqual(rth, {
    priceLineVisible: true,
    priceLineColor: UP,
    lastValueVisible: true,
    clearExt: true,
    extLine: null,
    rthCloseLine: null,
  });

  // 2. US equity in Pre-market with ext quote: native line/label OFF, orange Pre line + bar-colored Close line
  const pre = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: false, session: 'pre',
    barColor: DOWN, metaPrice: 500, ext: { price: 503.5, session: 0 },
  });
  assert.equal(pre.priceLineVisible, false);
  assert.equal(pre.lastValueVisible, false);
  assert.equal(pre.clearExt, false);
  assert.deepEqual(pre.extLine, {
    price: 503.5, color: EXT_LINE_COLORS.pre, axisLabelColor: EXT_LINE_COLORS.pre, axisLabelTextColor: '#FFFFFF', key: 'pre',
  });
  assert.deepEqual(pre.rthCloseLine, {
    price: 500, color: DOWN, axisLabelColor: DOWN, axisLabelTextColor: '#FFFFFF', title: 'Close',
  });

  // 3. US equity in Post-market and Overnight: blue Post / purple Overnight colors
  const post = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: false, session: 'post',
    barColor: UP, metaPrice: 500, ext: { price: 498, session: 2 },
  });
  assert.equal(post.extLine.color, EXT_LINE_COLORS.post);
  assert.equal(post.extLine.key, 'post');

  const overnight = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: false, session: 'overnight',
    barColor: UP, metaPrice: 500, ext: { price: 501, session: 3 },
  });
  assert.equal(overnight.extLine.color, EXT_LINE_COLORS.overnight);
  assert.equal(overnight.extLine.key, 'overnight');

  // 4. US equity outside RTH with NO ext quote (e.g., weekend): single native line, no duplicate Close line
  const weekend = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: false, session: 'closed',
    barColor: UP, metaPrice: 500, ext: null,
  });
  assert.equal(weekend.priceLineVisible, true);
  assert.equal(weekend.lastValueVisible, true);
  assert.equal(weekend.extLine, null);
  assert.equal(weekend.rthCloseLine, null);

  // 5. Non-US equity / FX / Futures / Crypto outside US RTH: always native price line
  const hk = resolvePriceLineState({
    isUsEquity: false, isCrypto: false, isReplay: false, session: 'post',
    barColor: DOWN, metaPrice: 380, ext: { price: 382, session: 2 },
  });
  assert.equal(hk.priceLineVisible, true);
  assert.equal(hk.lastValueVisible, true);
  assert.equal(hk.extLine, null);
  assert.equal(hk.rthCloseLine, null);

  // 6. Replay: native price line ON, ext cleared
  const replay = resolvePriceLineState({
    isUsEquity: true, isCrypto: false, isReplay: true, session: 'post',
    barColor: UP, metaPrice: 500, ext: { price: 505, session: 2 },
  });
  assert.equal(replay.priceLineVisible, true);
  assert.equal(replay.clearExt, true);
  assert.equal(replay.extLine, null);
});

test('yahooQuotes suppresses stale pre-market extPrice once currentTradingPeriod.regular has started', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  // Simulate 10 seconds after RTH open: last 5m bar is still from pre-market (nowSec - 300)
  const { yahooQuotes } = createYahooQuotes({
    yahooGet: async () => ({
      chart: {
        result: [{
          meta: {
            symbol: 'AAPL',
            shortName: 'Apple Inc.',
            regularMarketPrice: 200.5,
            previousClose: 199.0,
            currentTradingPeriod: {
              regular: { start: nowSec - 10, end: nowSec + 23390 },
            },
          },
          timestamp: [nowSec - 300],
          indicators: { quote: [{ close: [201.25] }] },
        }],
      },
    }),
  });

  const rows = await yahooQuotes(['AAPL']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 200.5);
  assert.equal(rows[0].extPrice, null);
  assert.equal(rows[0].extSession, null);
});
