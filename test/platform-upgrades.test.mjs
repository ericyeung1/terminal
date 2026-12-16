import test from 'node:test';
import assert from 'node:assert/strict';

import { validateWebhookUrl, buildWebhookPayload } from '../services/webhook-routes.mjs';
import { computeVolumeProfile } from '../public/js/primitives.js';
import { anchoredVwapWithBands, anchoredVwap } from '../public/js/drawings.js';
import {
  sanitizeSnapshotDataUrl,
  normalizeJournalEntry,
  computeJournalStats,
  buildMonthlyCalendar,
} from '../public/js/trade-journal.js';
import {
  buildWorkspaceBackup,
  parseWorkspaceBackup,
  applyWorkspaceBackup,
} from '../public/js/workspace-backup.js';

if (typeof globalThis.window === 'undefined') {
  globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
}
if (typeof globalThis.document === 'undefined') {
  globalThis.document = { getElementById() { return null; }, querySelector() { return null; }, addEventListener() {} };
}
if (typeof globalThis.localStorage === 'undefined') {
  const m = new Map();
  globalThis.localStorage = {
    get length() { return m.size; },
    key(i) { return [...m.keys()][i] ?? null; },
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(String(k), String(v)); },
    removeItem(k) { m.delete(k); },
  };
}

const {
  extractLatestSignal,
  buildParamValues,
  buildParamGrid,
  optimizableParams,
} = await import('../public/js/strategy-lab.js');
const { computeBracketPreviewLines } = await import('../public/js/trading.js');

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('webhook SSRF guard rejects non-HTTPS, credentials, localhost, and private/metadata IPs', async () => {
  const blocked = [
    'http://discord.com/api/webhooks/1/a',
    'https://user:pass@example.com/hook',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/hook',
    'https://192.168.1.20/hook',
    'https://172.16.0.1/hook',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://internal.local/hook',
  ];
  for (const url of blocked) {
    const res = await validateWebhookUrl(url, { lookup: async () => [{ address: '93.184.216.34' }] });
    assert.equal(res.ok, false, `Expected ${url} to be blocked`);
  }

  // DNS rebinding / private A-record check
  const dnsPrivate = await validateWebhookUrl('https://rebind.example.com/hook', {
    lookup: async () => [{ address: '10.20.30.40' }],
  });
  assert.equal(dnsPrivate.ok, false);

  // Public HTTPS allowed
  const ok = await validateWebhookUrl('https://discord.com/api/webhooks/123/abc', {
    lookup: async () => [{ address: '162.159.135.232' }],
  });
  assert.equal(ok.ok, true);
  const discordPayload = buildWebhookPayload(ok.url, { symbol: 'YAHOO:NVDA', condition: 'strat_long', text: 'NVDA Long' });
  assert.ok(typeof discordPayload.content === 'string' && discordPayload.content.includes('NVDA Long'));

  const slackUrl = new URL('https://hooks.slack.com/services/T0/B0/XYZ');
  const slackPayload = buildWebhookPayload(slackUrl, { symbol: 'YAHOO:AAPL', condition: 'up', text: 'AAPL crossed up' });
  assert.ok(typeof slackPayload.text === 'string' && slackPayload.text.includes('AAPL crossed up'));
});

test('strategy-lab parameter grid and latest signal extraction', () => {
  const vals = buildParamValues(10, 20, 5);
  assert.deepEqual(vals, [10, 15, 20]);

  const grid = buildParamGrid([
    { key: 'fast', values: buildParamValues(5, 15, 5) },
    { key: 'slow', values: buildParamValues(20, 30, 10) },
  ]);
  assert.equal(grid.length, 6);
  assert.deepEqual(grid[0], { fast: 5, slow: 20 });

  const opts = optimizableParams([
    { key: 'fast', type: 'int', def: 10, min: 2, max: 50 },
    { key: 'src', type: 'source', def: 'close' },
  ]);
  assert.equal(opts.length, 1);
  assert.equal(opts[0].key, 'fast');

  const bars = Array.from({ length: 100 }, (_, i) => ({ time: 1700000000 + i * 60, close: 100 + i }));
  const sig = extractLatestSignal({
    openTrades: [{ side: 'short', entryIndex: 98, entryPrice: 198, pnlPct: 1.2 }],
    trades: [],
  }, bars);
  assert.equal(sig.signal, 'SHORT');
  assert.equal(sig.side, 'short');
  assert.equal(sig.barsAgo, 1);
  assert.equal(sig.fresh, true);
});

test('computeVolumeProfile computes POC and Value Area cleanly', () => {
  const bars = [
    { time: 1, open: 100, high: 102, low: 99, close: 101, volume: 100 },
    { time: 2, open: 101, high: 105, low: 100, close: 104, volume: 500 },
    { time: 3, open: 104, high: 106, low: 103, close: 103.5, volume: 2000 },
    { time: 4, open: 103.5, high: 105, low: 103, close: 104.5, volume: 2500 },
    { time: 5, open: 104.5, high: 110, low: 104, close: 109, volume: 200 },
  ];
  const prof = computeVolumeProfile(bars, 0, 4, { rows: 12, vaPct: 70 });
  assert.ok(prof);
  assert.equal(prof.rows, 12);
  assert.ok(prof.pocPrice >= 102 && prof.pocPrice <= 106);
  assert.ok(prof.vahPrice >= prof.pocPrice && prof.valPrice <= prof.pocPrice);
  assert.ok(prof.buckets[prof.pocIndex].inVa);
});

test('anchoredVwapWithBands returns exact VWAP and symmetric ±1σ/±2σ bands', () => {
  const bars = [
    { time: 1, open: 10, high: 10, low: 10, close: 10, volume: 100 },
    { time: 2, open: 20, high: 20, low: 20, close: 20, volume: 100 },
  ];
  const res = anchoredVwapWithBands(bars, 0);
  assert.deepEqual(res.values, anchoredVwap(bars, 0));
  assert.equal(res.values[0], 10);
  assert.equal(res.std[0], 0);
  assert.equal(res.values[1], 15);
  assert.equal(res.std[1], 5);
  assert.equal(res.upper1[1], 20);
  assert.equal(res.lower1[1], 10);
  assert.equal(res.upper2[1], 25);
  assert.equal(res.lower2[1], 5);
});

test('computeBracketPreviewLines calculates $ risk, % of equity, and R:R labels', () => {
  const lines = computeBracketPreviewLines({
    side: 'buy', type: 'limit', qty: 10, entry: 100, sl: 95, tp: 115, useSl: true, useTp: true, equity: 10000,
  });
  assert.equal(lines.length, 3);
  assert.equal(lines[0].id, 'preview:entry');
  assert.equal(lines[1].id, 'preview:sl');
  assert.equal(lines[2].id, 'preview:tp');
  assert.ok(lines[1].title.includes('50.00'));
  assert.ok(lines[2].title.includes('3.0R'));
});

test('trade-journal stats, monthly calendar aggregation, and snapshot sanitizer', () => {
  assert.equal(sanitizeSnapshotDataUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeSnapshotDataUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  const goodPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal(sanitizeSnapshotDataUrl(goodPng), goodPng);

  const entries = [
    normalizeJournalEntry({ symbol: 'NVDA', side: 'long', date: '2026-04-10', pnl: 300, risk: 100, setup: 'Breakout', emotion: 'Disciplined' }),
    normalizeJournalEntry({ symbol: 'AAPL', side: 'short', date: '2026-04-10', pnl: -100, risk: 100, setup: 'Pullback', emotion: 'FOMO' }),
    normalizeJournalEntry({ symbol: 'MSFT', side: 'long', date: '2026-04-14', pnl: 200, risk: 100, setup: 'Breakout', emotion: 'Disciplined' }),
  ];
  const stats = computeJournalStats(entries);
  assert.equal(stats.count, 3);
  assert.equal(stats.wins, 2);
  assert.equal(stats.losses, 1);
  assert.equal(stats.netPnl, 400);
  assert.equal(stats.profitFactor, 5);
  assert.ok(Math.abs(stats.avgR - (4 / 3)) < 1e-9);
  assert.equal(stats.bySetup[0].name, 'Breakout');

  const cal = buildMonthlyCalendar(entries, 2026, 3); // April 2026
  assert.equal(cal.monthPnl, 400);
  assert.equal(cal.monthTrades, 3);
  assert.equal(cal.winDays, 2);
  const apr10 = cal.cells.find((c) => c.dateStr === '2026-04-10');
  assert.equal(apr10.pnl, 200);
  assert.equal(apr10.count, 2);
});

test('workspace-backup exports/imports only wickline.* keys and blocks unsafe keys', () => {
  const src = makeMemoryStorage({
    'wickline.watchlist': '["YAHOO:NVDA"]',
    'wickline.journal': '[{"id":"1"}]',
    'other.secret': 'do-not-export',
  });
  const backup = buildWorkspaceBackup(src);
  assert.equal(backup.keyCount, 2);
  assert.equal(backup.data['other.secret'], undefined);

  const injected = JSON.stringify({
    app: 'wickline',
    version: 1,
    data: {
      'wickline.watchlist': '["YAHOO:AAPL"]',
      'wickline.__proto__': 'bad',
      'notwickline.key': 'bad',
      'wickline.nonstring': 123,
    },
  });
  const parsed = parseWorkspaceBackup(injected);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.backup.keyCount, 1);
  assert.equal(parsed.skipped, 3);

  const dst = makeMemoryStorage({ 'wickline.old': '1', 'unrelated': 'keep' });
  applyWorkspaceBackup(parsed.backup, { mode: 'replace', storage: dst });
  assert.equal(dst.getItem('wickline.old'), null);
  assert.equal(dst.getItem('wickline.watchlist'), '["YAHOO:AAPL"]');
  assert.equal(dst.getItem('unrelated'), 'keep');
});
