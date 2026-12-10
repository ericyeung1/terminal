import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { apiUrl, dataMode, isServerMode, resetDataMode, settings } = await import('../public/js/env.js');

test('apiUrl builds root-relative /api paths by default and respects custom apiBase', () => {
  settings.set('apiBase', '');
  assert.equal(apiUrl('api/health'), '/api/health');
  assert.equal(apiUrl('/api/yahoo/chart?symbol=AAPL'), '/api/yahoo/chart?symbol=AAPL');
  settings.set('apiBase', 'https://example.com/');
  assert.equal(apiUrl('api/health'), 'https://example.com/api/health');
  settings.set('apiBase', '');
});

test('dataMode recovers from transient 503 / network failures instead of permanently latching static mode', async () => {
  resetDataMode();
  let calls = 0;
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      calls++;
      if (calls <= 2) throw new Error('simulated cold start timeout');
      return new Response(JSON.stringify({ app: 'wickline', features: ['yahoo', 'history'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const first = await dataMode();
    assert.equal(first, 'static');
    assert.equal(calls, 2); // retried once automatically

    // Next call re-probes instead of staying stuck in static mode
    const second = await dataMode();
    assert.equal(second, 'server');
    assert.equal(isServerMode(), true);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('dataMode caches explicit 404 as static unless force: true re-probes', async () => {
  resetDataMode();
  let calls = 0;
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ app: 'wickline', features: ['yahoo'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    assert.equal(await dataMode(), 'static');
    assert.equal(await dataMode(), 'static');
    assert.equal(calls, 1);

    assert.equal(await dataMode({ force: true }), 'server');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});
