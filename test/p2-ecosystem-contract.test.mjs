import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EcoWorkspaceStore } from '../lib/eco-workspace-store.mjs';
import { EcoAlertEngine } from '../lib/eco-alert-engine.mjs';
import { PaperBrokerAdapter } from '../lib/eco-paper-oms.mjs';

const FIXTURES_DIR = path.resolve('test/fixtures/ecosystem');

test('P2a EcoWorkspaceStore persists across reopen (SQLite WAL)', () => {
  const dbPath = path.join(os.tmpdir(), `eco-ws-${Date.now()}.sqlite`);
  try {
    const s1 = new EcoWorkspaceStore(dbPath);
    s1.set('owner', 'layouts', { active: '15m-scalp' });
    s1.close();

    const s2 = new EcoWorkspaceStore(dbPath);
    const loaded = s2.get('owner', 'layouts');
    assert.deepEqual(loaded.data, { active: '15m-scalp' });
    s2.close();
  } finally {
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
    }
  }
});

test('P2b EcoAlertEngine triggers and records delivery in ledger', async () => {
  const deliveries = [];
  const engine = new EcoAlertEngine(':memory:', {
    deliver: async (channel, payload) => {
      deliveries.push({ channel, payload });
      return { ok: true };
    },
  });
  engine.addRule({
    ownerSub: 'owner',
    instrumentId: 'equity:xnas:AAPL',
    kind: 'price',
    condition: { op: 'gte', value: 250 },
    channel: 'webhook',
  });
  const hits = await engine.evaluateTick('equity:xnas:AAPL', 254.35);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].status, 'delivered');
  assert.equal(deliveries.length, 1);
  assert.equal(engine.getLedger('owner').length, 1);
  engine.close();
});

test('P2c PaperBrokerAdapter outbox retries 503/429, stops on 422, and succeeds on 200', async () => {
  const fillsReq = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'fills-request.json'), 'utf8'));
  const fillsRes = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'fills-response.json'), 'utf8'));
  let mode = 503;

  const server = http.createServer((req, res) => {
    if (mode === 503) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'upstream_unavailable', message: 'busy', request_id: '1' } }));
    } else if (mode === 429) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'slow down', request_id: '2' } }));
    } else if (mode === 422) {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'live_not_enabled', message: 'no live', request_id: '3' } }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fillsRes));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const oms = new PaperBrokerAdapter(':memory:');

  try {
    const fill = fillsReq.fills[0];
    oms.enqueueClosedFill(fill);

    mode = 503;
    const r503 = await oms.flushOutbox({ baseUrl, serviceKey: 'k', nowMs: 1000 });
    assert.equal(r503.retried, 1);
    assert.equal(oms.getOutboxStatus(fill.fillId).status, 'pending');

    mode = 429;
    const r429 = await oms.flushOutbox({ baseUrl, serviceKey: 'k', nowMs: 5000 });
    assert.equal(r429.retried, 1);
    assert.equal(oms.getOutboxStatus(fill.fillId).attempts, 2);

    mode = 200;
    const r200 = await oms.flushOutbox({ baseUrl, serviceKey: 'k', nowMs: 20000 });
    assert.equal(r200.flushed, 1);
    assert.equal(oms.getOutboxStatus(fill.fillId).status, 'sent');

    // 422 stops retrying immediately
    const fill2 = { ...fill, fillId: '4f1c2b9e-7a44-4d1e-9a0c-2f6b8e1d5a11' };
    oms.enqueueClosedFill(fill2);
    mode = 422;
    const r422 = await oms.flushOutbox({ baseUrl, serviceKey: 'k', nowMs: 30000 });
    assert.equal(r422.rejected, 1);
    assert.equal(oms.getOutboxStatus(fill2.fillId).status, 'rejected');
  } finally {
    oms.close();
    server.close();
  }
});
