import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OHLCVBarSchema,
  QuoteSchema,
  HealthResponseSchema,
  EmbedCommandSchema,
  generateOpenApiSpec,
} from '../types/schemas.ts';

test('OHLCVBarSchema validates valid bars and rejects non-finite or negative volume', () => {
  const valid = OHLCVBarSchema.parse({
    time: 1700000000,
    utcTime: 1700000000,
    open: 100,
    high: 105,
    low: 99,
    close: 104,
    volume: 1200,
  });
  assert.equal(valid.time, 1700000000);
  assert.throws(() => OHLCVBarSchema.parse({ time: 1, open: 1, high: 1, low: 1, close: 1, volume: -5 }));
  assert.throws(() => OHLCVBarSchema.parse({ time: Number.NaN, open: 1, high: 1, low: 1, close: 1, volume: 0 }));
});

test('QuoteSchema validates live and extended-hours quotes', () => {
  const q = QuoteSchema.parse({
    symbol: 'YAHOO:AAPL',
    provider: 'yahoo',
    price: 210.5,
    extPrice: 211.2,
    session: 'post',
    timestampMs: 1700000000000,
  });
  assert.equal(q.symbol, 'YAHOO:AAPL');
  assert.equal(q.session, 'post');
});

test('HealthResponseSchema validates v1 capabilities and modules', () => {
  const health = HealthResponseSchema.parse({
    app: 'wickline',
    version: '0.1.24',
    apiVersion: 'v1',
    features: ['yahoo', 'stream'],
    modules: [{ name: 'smart-money', routes: ['/api/v1/modules/smart-money'], markers: true }],
  });
  assert.equal(health.apiVersion, 'v1');
  assert.equal(health.modules.length, 1);
});

test('EmbedCommandSchema validates new replay and marker commands', () => {
  const replay = EmbedCommandSchema.parse({ type: 'wickline:setReplayTime', time: 1700000000 });
  assert.equal(replay.type, 'wickline:setReplayTime');

  const markers = EmbedCommandSchema.parse({
    type: 'wickline:addMarkers',
    source: 'smart-money',
    markers: [{ time: 1700000000, position: 'belowBar', shape: 'arrowUp', color: '#26a69a', text: 'Buy' }],
  });
  assert.equal(markers.type, 'wickline:addMarkers');
  assert.equal(markers.markers.length, 1);

  assert.throws(() =>
    EmbedCommandSchema.parse({
      type: 'wickline:addMarkers',
      markers: [{ time: 1700000000, color: 'javascript:alert(1)' }],
    }),
  );
});

test('docs/openapi.json matches generated OpenAPI 3.1 contract', () => {
  const onDisk = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  const fresh = generateOpenApiSpec(onDisk.info.version);
  assert.equal(onDisk.openapi, '3.1.0');
  assert.deepEqual(onDisk, fresh);
  assert.ok(onDisk.paths['/health']);
  assert.ok(onDisk.paths['/moomoo-oauth/logout']?.post);
  assert.ok(onDisk.components.schemas.OHLCVBar);
});
