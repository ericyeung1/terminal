// Downloaded history fixes: an ask's months equal the job's months, a cancelled job doesn't break a
// shared month fetch, a failed month doesn't fail the request, a fresh download isn't evicted first.
// Run: node test/history-fixes.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { History } from '../lib/history.mjs';
import { HistoryStore, monthBounds } from '../lib/history-store.mjs';

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log(`  ok ${name}`); };
const T = (s) => Date.parse(s) / 1000;
const NOW = T('2026-11-27T12:00:00Z');
const FIRST = T('2020-01-15T00:00:00Z');
const KEY = { provider: 'fake', symbol: 'XYZ', interval: '1m' };
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'wl-history-fix-')); dirs.push(d); return d; };
const bars = (ym) => { const { start, end } = monthBounds(ym); const out = []; for (let t = Math.max(start, FIRST); t < Math.min(end, NOW); t += 3600) out.push({ time: t, open: 1, high: 1, low: 1, close: t, volume: 1 }); return out; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  await ok('the ask covers exactly the months its download then takes (older and window)', async () => {
    const src = { first: async () => FIRST, month: async (ym) => ({ bars: bars(ym), complete: true, bytes: 1 }) };
    const h = new History({ dir: tmp(), sources: { fake: src }, now: () => NOW });
    await h.updateSettings({ auto: false });
    const r = await h.older(KEY, { before: T('2026-10-20T00:00:00Z'), from: T('2026-06-10T00:00:00Z') });
    assert.ok(r.ask && r.ask.to > r.ask.from);
    assert.equal(r.ask.to, monthBounds('2026-10').end, 'ends with the newest missing month, not now');
    const job = await h.download(KEY, { from: r.ask.from, to: r.ask.to });
    assert.equal(job.months.length, r.ask.months);
    assert.deepEqual([...job.months].sort(), ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10']);
    const w = await h.window({ ...KEY, symbol: 'W' }, { from: T('2026-03-05T00:00:00Z'), count: 3000 });
    assert.ok(w.ask);
    const job2 = await h.download({ ...KEY, symbol: 'W' }, { from: w.ask.from, to: w.ask.to });
    assert.equal(job2.months.length, w.ask.months);
    assert.equal(w.ask.to, monthBounds(job2.months[0]).end);
  });

  await ok('cancelling a job leaves a month that older() is waiting on to finish', async () => {
    let release, signalSeen, calls = 0;
    const gate = new Promise((r) => { release = r; });
    const src = { first: async () => FIRST, month: async (ym, signal) => { calls++; signalSeen = signal; await gate; if (signal.aborted) throw new Error('aborted'); return { bars: bars(ym), complete: true, bytes: 1 }; } };
    const h = new History({ dir: tmp(), sources: { fake: src }, now: () => NOW });
    await h.ready;
    const job = await h.download(KEY, { from: T('2026-10-01T00:00:00Z'), to: T('2026-10-31T00:00:00Z') });
    await sleep(30);
    const p = h.older(KEY, { before: T('2026-10-20T00:00:00Z'), count: 50 });
    await sleep(30);
    h.cancel(job.id);
    await sleep(10);
    assert.equal(signalSeen.aborted, false, 'the fetch goes on: older() still waits on it');
    release();
    const r = await p;
    assert.equal(calls, 1, 'one fetch for both');
    assert.equal(r.bars.length, 50);
    assert.equal(r.error, undefined);
  });

  await ok('cancelling the only waiter aborts the fetch', async () => {
    let signalSeen;
    const src = { first: async () => FIRST, month: (ym, signal) => { signalSeen = signal; return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('stopped')))); } };
    const h = new History({ dir: tmp(), sources: { fake: src }, now: () => NOW });
    await h.ready;
    const job = await h.download(KEY, { from: T('2026-10-01T00:00:00Z'), to: T('2026-10-31T00:00:00Z') });
    await sleep(30);
    h.cancel(job.id);
    await sleep(10);
    assert.equal(signalSeen.aborted, true);
    assert.equal(h.inflight.size, 0);
  });

  await ok('one failed month: older() and window() still answer with what is stored, plus an error', async () => {
    const src = { first: async () => FIRST, month: async (ym) => { if (ym === '2026-09') throw Object.assign(new Error('boom'), { status: 500 }); return { bars: bars(ym), complete: true, bytes: 1 }; } };
    const h = new History({ dir: tmp(), sources: { fake: src }, now: () => NOW });
    await h.ready;
    const r = await h.older(KEY, { before: T('2026-10-20T00:00:00Z'), from: T('2026-08-01T00:00:00Z') });
    assert.equal(r.error, 'boom');
    assert.equal(r.done, false);
    assert.ok(r.bars.some((b) => b.time < T('2026-09-01T00:00:00Z')) && r.bars.some((b) => b.time >= T('2026-10-01T00:00:00Z')), 'the other months came');
    const w = await h.window({ ...KEY, symbol: 'W' }, { from: T('2026-08-10T00:00:00Z'), count: 100000 });
    assert.equal(w.error, 'boom');
    assert.ok(w.bars.length > 0);
  });

  await ok('an Alpaca series without a working key answers with errorCode alpaca-auth (the server falls back to Yahoo\'s bars)', async () => {
    const h = new History({ dir: tmp(), sources: {}, now: () => NOW });
    await h.ready;
    const r = await h.older({ provider: 'alpaca', symbol: 'AAPL', interval: '1m' }, { before: T('2026-10-20T00:00:00Z'), count: 100 });
    assert.equal(r.errorCode, 'alpaca-auth');
    assert.deepEqual(r.bars, []);
  });

  await ok('the size limit drops the series that was read longest ago, not a fresh download', async () => {
    const store = new HistoryStore(path.join(tmp(), 'bars'), { capBytes: 1 });
    const a = { provider: 'p', symbol: 'OLD', interval: '1m' }, b = { provider: 'p', symbol: 'NEW', interval: '1m' };
    await store.writeMonth(a, '2026-01', bars('2026-01'), { complete: true });
    await sleep(5);
    await store.writeMonth(b, '2026-01', bars('2026-01'), { complete: true });
    const per = (await store.list()).find((s) => s.dir[1] === 'NEW').bytes;
    store.capBytes = per + 10;
    await store.enforceCap([]);
    const left = (await store.list()).map((s) => s.dir[1]);
    assert.deepEqual(left, ['NEW']);
  });
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`history-fixes: ${n} checks passed`);
