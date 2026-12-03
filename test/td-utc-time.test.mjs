// Twelve Data's exchange-local strings need historical IANA resolution, not today's offset.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settings } from '../public/js/env.js';
import { localUtcResolver, tdBars, tzOffset } from '../public/js/twelvedata.js';
import { tfById } from '../public/js/timeframes.js';

const sec = s => Date.parse(s) / 1000;
const val = datetime => ({ datetime, open: '100', high: '102', low: '99', close: '101', volume: '10' });
function answer(t, values) {
  t.mock.getter(settings, 'tdKey', () => 'offline-test-key');
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).hostname, 'api.twelvedata.com');
    return { ok: true, json: async () => ({ meta: { exchange_timezone: 'America/New_York' }, values }) };
  });
}

test('static stocks keep exchange-axis time but winter and summer UTC differ correctly', async t => {
  answer(t, [val('2026-07-01 09:30:00'), val('2026-11-02 09:30:00')]);
  const out = await tdBars('AAPL', tfById('1m'));
  assert.deepEqual(out.bars.map(b => b.time % 86400), [34200, 34200]);
  assert.deepEqual(out.bars.map(b => b.utcTime), [sec('2026-07-01T13:30:00Z'), sec('2026-11-02T14:30:00Z')]);
  assert.equal(out.meta.tzOffset, tzOffset('America/New_York'));
});

test('static grouped stocks resolve the bucket start, not the first trade', async t => {
  answer(t, [val('2026-07-01 09:31:00'), val('2026-07-01 09:32:00')]);
  const out = await tdBars('AAPL', tfById('10m'), { open: 34200 });
  assert.equal(out.bars[0].time, sec('2026-07-01T09:30:00Z'));
  assert.equal(out.bars[0].utcTime, sec('2026-07-01T13:30:00Z'));
  assert.equal(out.bars[0].volume, 20);
});

test('pairs already requested in UTC never receive a stock timezone correction', async t => {
  answer(t, [val('2026-07-01 09:30:00')]);
  const out = await tdBars('EURUSD=X', tfById('1m'));
  assert.equal(out.bars[0].utcTime, out.bars[0].time);
  assert.equal(out.meta.tzOffset, 0);
});

test('ambiguous fall-back wall hour chooses earlier UTC deterministically', () => {
  const resolve = localUtcResolver('America/New_York', -18000);
  assert.equal(resolve(sec('2026-11-01T01:30:00Z')), sec('2026-11-01T05:30:00Z'));
});

test('spring gap, invalid and missing zones have explicit deterministic fallbacks', () => {
  assert.equal(localUtcResolver('America/New_York')(sec('2026-03-08T02:30:00Z')), sec('2026-03-08T07:30:00Z'));
  assert.equal(localUtcResolver('Invalid/Zone', 3600)(10000), 6400);
  assert.equal(localUtcResolver(null, 0)(10000), 10000);
});
