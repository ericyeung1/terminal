import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { computeBarsDigest, aggregate4hBars } from '../lib/eco-bars-export.mjs';
import { fetchSignalsOverlay } from '../lib/eco-stratlab-client.mjs';

const FIXTURES_DIR = path.resolve('test/fixtures/ecosystem');

test('E1 /api/export/bars contentDigest matches §10 bars-export.json', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'bars-export.json'), 'utf8'));
  const digest = computeBarsDigest(fixture.bars);
  assert.equal(digest, fixture.contentDigest);
  assert.equal(digest, 'sha256:b0675fd1f80b31fcb9af769c007d80d0ffca331bca5a1c476c61a3b3210c2245');
});

test('4h aggregation respects 24x7 UTC and XNYS RTH buckets', () => {
  const rthBars = [
    { openTime: '2026-12-10T14:30:00Z', closeTime: '2026-12-10T15:30:00Z', open: 100, high: 102, low: 99, close: 101, volume: 10, status: 'final' },
    { openTime: '2026-12-10T17:30:00Z', closeTime: '2026-12-10T18:30:00Z', open: 101, high: 103, low: 100, close: 102, volume: 20, status: 'final' },
    { openTime: '2026-12-10T19:00:00Z', closeTime: '2026-12-10T20:00:00Z', open: 102, high: 104, low: 101, close: 103, volume: 30, status: 'final' },
  ];
  const agg = aggregate4hBars(rthBars, { calendar: 'XNYS', sessionScope: 'rth', exchangeTimezone: 'America/New_York' });
  assert.equal(agg.length, 2);
  assert.equal(agg[0].volume, 30);
  assert.equal(agg[1].volume, 30);
});

test('E3 fetchSignalsOverlay against mock StratLab-Pro server (success, 403, malformed, timeout)', async () => {
  const signalsFixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'signals-overlay.json'), 'utf8'));
  const errorFixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'error-example.json'), 'utf8'));
  let mode = 'ok';

  const server = http.createServer((req, res) => {
    if (mode === 'ok') {
      assert.equal(req.headers.authorization, 'Bearer test-key');
      assert.ok(req.headers['x-request-id']);
      assert.equal(req.headers['x-app-user-id'], 'owner');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signalsFixture));
    } else if (mode === '403') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(errorFixture));
    } else if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-json');
    } else if (mode === 'timeout') {
      setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 300);
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const okRes = await fetchSignalsOverlay({ instrumentId: 'equity:xnas:AAPL', from: '2026-12-10T00:00:00Z', to: '2026-12-12T00:00:00Z' }, { baseUrl, serviceKey: 'test-key' });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data.signals.length, 1);

    mode = '403';
    const errRes = await fetchSignalsOverlay({ instrumentId: 'equity:xnas:AAPL', from: '2026-12-10T00:00:00Z', to: '2026-12-12T00:00:00Z' }, { baseUrl, serviceKey: 'test-key' });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 403);
    assert.equal(errRes.code, 'forbidden_scope');

    mode = 'malformed';
    const malRes = await fetchSignalsOverlay({ instrumentId: 'equity:xnas:AAPL', from: '2026-12-10T00:00:00Z', to: '2026-12-12T00:00:00Z' }, { baseUrl, serviceKey: 'test-key' });
    assert.equal(malRes.ok, false);
    assert.equal(malRes.code, 'malformed_body');

    mode = 'timeout';
    const toRes = await fetchSignalsOverlay({ instrumentId: 'equity:xnas:AAPL', from: '2026-12-10T00:00:00Z', to: '2026-12-12T00:00:00Z' }, { baseUrl, serviceKey: 'test-key', timeoutMs: 50 });
    assert.equal(toRes.ok, false);
    assert.equal(toRes.code, 'upstream_timeout');
  } finally {
    server.close();
  }
});
