import assert from 'node:assert/strict';
import test from 'node:test';
import { technicals } from '../lib/screener.mjs';
import { maxPain } from '../lib/options.mjs';

test('P3 prefix-sum technicals() detects golden cross', () => {
  // 220 closes: downtrend then sharp uptrend so SMA50 crosses above SMA200
  const closes = [];
  for (let i = 0; i < 180; i++) closes.push(200 - i * 0.5);
  for (let i = 0; i < 40; i++) closes.push(110 + i * 5);
  const res = technicals(closes);
  assert.ok(res);
  assert.equal(res.cross?.type, 'golden');
  assert.ok(res.cross.daysAgo >= 0 && res.cross.daysAgo < 20);
});

test('P3 O(K) maxPain() matches expected strike', () => {
  const rows = [
    { strike: 90, call: { oi: 100 }, put: { oi: 10 } },
    { strike: 100, call: { oi: 50 }, put: { oi: 50 } },
    { strike: 110, call: { oi: 10 }, put: { oi: 100 } },
  ];
  assert.equal(maxPain(rows), 100);
});
