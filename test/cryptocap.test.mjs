// Crypto market cap and dominance (lib/cryptocap.mjs, js/cryptocap.js), with recorded answers instead of
// the network. Run: node test/cryptocap.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CryptocapStore, cryptocapSeries, parseGlobal, parseCoin, dayOf, START } from '../lib/cryptocap.mjs';
import { searchCryptocap, CryptocapFeed, CRYPTOCAP_IDS } from '../public/js/cryptocap.js';
import { createFeed } from '../public/js/datafeed.js';
import { tfById } from '../public/js/timeframes.js';

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`  ok ${name}`); };
const DAY = 86400;
const T = (s) => Date.parse(`${s}T00:00:00Z`) / 1000;
const iso = (t, h = '13:30') => `${new Date(t * 1000).toISOString().slice(0, 10)}T${h}:00.000Z`;

// A small market: every day, TOTAL = 1000 + day number, BTC.D = 50 %, ETH = 100, USDT = 40.
const total = (t) => 1000 + (t - START) / DAY;
const globalAnswer = (from, to) => ({
  status: { error_code: '0' },
  data: { quotes: days(from, to).map((t) => ({ timestamp: iso(t), btcDominance: 50, quote: [{ totalMarketCap: total(t) }] })) },
});
const coinAnswer = (cap, first) => (from, to) => ({
  status: { error_code: 0 },
  data: { quotes: days(Math.max(from, first), to).map((t) => ({ timeOpen: iso(t, '00:00'), quote: { marketCap: cap } })) },
});
function days(from, to) {
  const out = [];
  for (let t = Math.ceil(from / DAY) * DAY; t < to; t += DAY) out.push(t);
  return out;
}

/** A fetch answering like CoinMarketCap's site, up to `today`; records the urls asked. `broken`: fails everything. */
function fakeCmc(today, { broken = null } = {}) {
  const asked = [];
  const fn = async (url) => {
    asked.push(url);
    if (broken === 'network') throw new TypeError('fetch failed');
    if (broken === 'http') return { ok: false, status: 403, json: async () => ({}) };
    const u = new URL(url);
    const from = Number(u.searchParams.get('timeStart'));
    const to = Math.min(Number(u.searchParams.get('timeEnd')), today + DAY);
    if (broken === 'shape') return { ok: true, status: 200, json: async () => ({ status: { error_code: '0' }, data: { points: [] } }) };
    let body;
    if (u.pathname.endsWith('/global-metrics/quotes/historical')) body = globalAnswer(from, to);
    else if (u.searchParams.get('id') === '1027') body = coinAnswer(100, T('2015-08-07'))(from, to);
    else body = coinAnswer(40, T('2015-02-25'))(from, to);
    return { ok: true, status: 200, json: async () => body };
  };
  fn.asked = asked;
  return fn;
}

await ok('parses the global metrics and a coin history, by UTC day', () => {
  assert.equal(dayOf('2024-01-05T13:30:00.000Z'), T('2024-01-05'));
  assert.deepEqual(parseGlobal({ quotes: [{ timestamp: '2024-01-05T13:30:00.000Z', btcDominance: 52.5, quote: [{ totalMarketCap: 1.7e12 }] }, { timestamp: '2024-01-06T13:30:00.000Z', btcDominance: 0, quote: [{ totalMarketCap: 1 }] }] }),
    [[T('2024-01-05'), 1.7e12, 52.5]]);
  assert.deepEqual(parseCoin({ quotes: [{ timeOpen: '2024-01-05T00:00:00.000Z', quote: { marketCap: 2.7e11 } }, { timeOpen: '2024-01-06T00:00:00.000Z', quote: {} }] }),
    [[T('2024-01-05'), 2.7e11]]);
});

await ok('an answer of another shape is a clear error, not empty charts', () => {
  assert.throws(() => parseGlobal({ points: [] }), /CoinMarketCap changed its market data/);
  assert.throws(() => parseCoin(null), /CoinMarketCap changed its market data/);
});

await ok('the indices: TOTAL2 without BTC, TOTAL3 without BTC and ETH, dominance in %', () => {
  const a = T('2015-08-06'), b = T('2015-08-07'), c = T('2020-01-01');
  const data = { global: { [a]: [1000, 80], [b]: [1000, 80], [c]: [2000, 60] }, eth: { [b]: 50, [c]: 200 }, usdt: { [c]: 100 } };
  assert.deepEqual(cryptocapSeries('TOTAL', data), [[a, 1000], [b, 1000], [c, 2000]]);
  assert.deepEqual(cryptocapSeries('BTC.D', data), [[a, 80], [b, 80], [c, 60]]);
  const t2 = cryptocapSeries('TOTAL2', data);
  assert.deepEqual(t2.map(([, v]) => Math.round(v)), [200, 200, 800]);
  // Before Ethereum, TOTAL3 is TOTAL2; after, ETH's cap comes off.
  assert.deepEqual(cryptocapSeries('TOTAL3', data).map(([, v]) => Math.round(v)), [200, 150, 600]);
  assert.deepEqual(cryptocapSeries('ETH.D', data), [[b, 5], [c, 10]]);
  assert.deepEqual(cryptocapSeries('USDT.D', data), [[c, 5]]);
  assert.throws(() => cryptocapSeries('OTHERS', data), (e) => e.status === 404);
});

const dir = mkdtempSync(path.join(os.tmpdir(), 'wickline-cryptocap-'));
try {
  const today = T('2026-11-29');

  await ok('the first load asks for the whole history in chunks and keeps it on disk', async () => {
    const fetchFn = fakeCmc(today);
    const store = new CryptocapStore({ dir, fetchFn, now: () => today + 3600 });
    const s = await store.series('TOTAL');
    assert.equal(s[0][0], START);
    assert.equal(s.at(-1)[0], today);
    assert.equal(s.at(-1)[1], total(today));
    const globalAsks = fetchFn.asked.filter((u) => u.includes('global-metrics'));
    assert.equal(globalAsks.length, Math.ceil((today + DAY - START) / (1500 * DAY)));
    assert.ok(fetchFn.asked.length < 30, `${fetchFn.asked.length} requests`);
    assert.ok(existsSync(path.join(dir, 'cryptocap.json')));
    // Within the hour nothing more is asked.
    const before = fetchFn.asked.length;
    await store.series('BTC.D');
    assert.equal(fetchFn.asked.length, before);
    const usdtD = await store.series('USDT.D');
    assert.equal(usdtD[0][0], T('2015-02-25'));
  });

  await ok('a later start reads the disk and asks only for the new days', async () => {
    const later = today + 2 * DAY;
    const fetchFn = fakeCmc(later);
    const store = new CryptocapStore({ dir, fetchFn, now: () => later + 3600 });
    const s = await store.series('TOTAL');
    assert.equal(s.at(-1)[0], later);
    assert.equal(fetchFn.asked.length, 3, 'one request each for the global data, ETH and USDT');
    for (const u of fetchFn.asked) assert.equal(Number(new URL(u).searchParams.get('timeStart')), today - 3 * DAY);
    const kept = JSON.parse(readFileSync(path.join(dir, 'cryptocap.json'), 'utf8'));
    assert.ok(kept.global[later]);
  });

  await ok('CoinMarketCap failing: the kept days still show', async () => {
    for (const broken of ['network', 'http', 'shape']) {
      const store = new CryptocapStore({ dir, fetchFn: fakeCmc(today, { broken }), now: () => today + 10 * DAY });
      const s = await store.series('BTC.D');
      assert.ok(s.length > 4000, broken);
    }
  });

  await ok('CoinMarketCap failing with nothing kept: an error that says why', async () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), 'wickline-cryptocap-'));
    try {
      const cases = { network: /not reachable/, http: /HTTP 403/, shape: /changed its market data/ };
      for (const [broken, re] of Object.entries(cases)) {
        const store = new CryptocapStore({ dir: empty, fetchFn: fakeCmc(today, { broken }), now: () => today });
        await assert.rejects(store.series('TOTAL'), (e) => re.test(e.message) && e.status === 502, broken);
      }
      await assert.rejects(new CryptocapStore({ fetchFn: fakeCmc(today) }).series('NOPE'), (e) => e.status === 404);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  await ok('a damaged file on disk is fetched again', async () => {
    const bad = mkdtempSync(path.join(os.tmpdir(), 'wickline-cryptocap-'));
    try {
      (await import('node:fs')).writeFileSync(path.join(bad, 'cryptocap.json'), '{not json');
      const store = new CryptocapStore({ dir: bad, fetchFn: fakeCmc(today), now: () => today });
      assert.ok((await store.series('TOTAL')).length > 4000);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

await ok('search: by symbol with or without the dot, and by name', () => {
  assert.deepEqual(searchCryptocap('btc.d').map((r) => r.full), ['CRYPTOCAP:BTC.D']);
  assert.deepEqual(searchCryptocap('BTCD').map((r) => r.full), ['CRYPTOCAP:BTC.D']);
  assert.deepEqual(searchCryptocap('total').map((r) => r.ticker), ['TOTAL', 'TOTAL2', 'TOTAL3']);
  assert.deepEqual(searchCryptocap('CRYPTOCAP:USDT.D').map((r) => r.ticker), ['USDT.D']);
  assert.deepEqual(searchCryptocap('dominance').map((r) => r.ticker), ['BTC.D', 'ETH.D', 'USDT.D']);
  assert.deepEqual(searchCryptocap(''), []);
  assert.deepEqual(searchCryptocap('AAPL'), []);
  for (const r of searchCryptocap('total')) assert.equal(r.exchange, 'CoinMarketCap');
});

await ok('charts: CRYPTOCAP symbols get their own feed; weekly and monthly group the days', async () => {
  assert.ok(createFeed('CRYPTOCAP:TOTAL', tfById('1D')) instanceof CryptocapFeed);
  const daily = days(T('2024-01-01'), T('2024-02-06')).map((time, i) => ({ time, open: i, high: i, low: i, close: i, volume: 0 }));
  const week = new CryptocapFeed('TOTAL', tfById('1W')).toChart(daily);
  assert.equal(week[0].time, T('2024-01-01')); // a Monday
  assert.deepEqual([week[0].open, week[0].high, week[0].low, week[0].close], [0, 6, 0, 6]);
  const month = new CryptocapFeed('TOTAL', tfById('1M')).toChart(daily);
  assert.deepEqual(month.map((b) => [b.time, b.open, b.close]), [[T('2024-01-01'), 0, 30], [T('2024-02-01'), 31, 35]]);
  await assert.rejects(new CryptocapFeed('TOTAL', tfById('1h')).loadInitial(), /daily/i);
  await assert.rejects(new CryptocapFeed('OTHERS', tfById('1D')).loadInitial(), /CRYPTOCAP:OTHERS/);
  assert.equal(CRYPTOCAP_IDS.length, 6);
});

console.log(`cryptocap: ${n} checks passed`);
