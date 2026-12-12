// T02 tests (written tests-first):
// - Shared canonical Instrument, Bar, and Signal Zod contracts + versioned fixtures
// - Symbol collision, token multiplier (kPEPE/1000PEPE vs PEPE), exchange suffix, chain/token identity
// - Single time-conversion adapter: RFC3339 UTC <-> epoch seconds, strict ms rejection, DST transitions
// - Signal lookahead protection (availableAt <= decisionTime) and display time vs availableAt semantics
// - Hardened embed bridge: origin + event.source validation, versioned envelope + requestId handshake,
//   exact target origin replies, message byte-size limit, marker count limit
// - Canonical /workspace?instrumentId=...&tf=...&at=...&signalId=... + legacy ?s=&tf=&t= compatibility
// - Validated StratLab research links (/research/strategies|backtests|datasets/:id) & safe app-relative returnTo
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CanonicalInstrumentSchema,
  CanonicalBarSchema,
  CanonicalSignalSchema,
  filterAvailableSignals,
  resolveInstrumentToChartSymbol,
  signalToChartMarker,
} from '../types/contracts.ts';
import {
  rfc3339ToEpochSeconds,
  epochMsToEpochSeconds,
  assertEpochSeconds,
  parseChartTimeInput,
  epochSecondsToRfc3339,
  formatInExchangeTimezone,
} from '../public/js/time-adapter.js';
import {
  parseWorkspaceLink,
  buildWorkspacePath,
  buildStratLabUrl,
  sanitizeReturnTo,
  resolveCanonicalInstrumentId,
} from '../public/js/research-links.js';
import {
  installEmbedBridge,
  MAX_BRIDGE_MESSAGE_BYTES,
  MAX_MARKERS,
} from '../public/js/embed-bridge.js';

test('T02 versioned fixtures validate cleanly against Instrument, Bar, and Signal contracts', () => {
  const raw = JSON.parse(readFileSync(new URL('../types/fixtures/contracts-v1.json', import.meta.url), 'utf8'));
  assert.equal(raw.schemaVersion, 1);
  assert.ok(Array.isArray(raw.instruments) && raw.instruments.length >= 4);
  assert.ok(Array.isArray(raw.bars) && raw.bars.length >= 2);
  assert.ok(Array.isArray(raw.signals) && raw.signals.length >= 2);

  const instruments = raw.instruments.map((item: unknown) => CanonicalInstrumentSchema.parse(item));
  const bars = raw.bars.map((item: unknown) => CanonicalBarSchema.parse(item));
  const signals = raw.signals.map((item: unknown) => CanonicalSignalSchema.parse(item));

  // Symbol collisions and multipliers resolve unambiguously by canonical instrumentId
  const byId = Object.fromEntries(instruments.map((i: { instrumentId: string }) => [i.instrumentId, i]));
  assert.equal(resolveInstrumentToChartSymbol(byId['eq:nasdaq:AAPL']), 'YAHOO:AAPL');
  assert.equal(resolveInstrumentToChartSymbol(byId['perp:binancef:1000PEPEUSDT']), 'BINANCEF:1000PEPEUSDT');
  assert.equal(resolveInstrumentToChartSymbol(byId['spot:binance:PEPEUSDT']), 'BINANCE:PEPEUSDT');
  assert.equal(resolveInstrumentToChartSymbol(byId['eq:tse:7203.T']), 'YAHOO:7203.T');
  assert.equal(byId['perp:binancef:1000PEPEUSDT'].contractMultiplier, 1000);
  assert.equal(byId['spot:binance:PEPEUSDT'].contractMultiplier, 1);

  // Bar invariants reject impossible OHLC or non-UTC timestamps
  assert.equal(bars[0].status, 'final');
  assert.throws(() =>
    CanonicalBarSchema.parse({
      ...bars[0],
      high: bars[0].low - 1,
    }),
  );
  assert.throws(() =>
    CanonicalBarSchema.parse({
      ...bars[0],
      openTime: '2026-03-08T10:00:00-05:00', // non-UTC offset rejected
    }),
  );

  // Signals must filter on availableAt <= decisionTime (never leak backfilled future-available signals)
  const decisionTime = '2026-03-09T14:35:00Z';
  const visible = filterAvailableSignals(signals, decisionTime);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].sourceEventId, 'evt-live-001');

  // Marker conversion uses eventTime/observedAt for display time and preserves availableAt
  const marker = signalToChartMarker(visible[0]);
  assert.equal(marker.time, rfc3339ToEpochSeconds(visible[0].eventTime || visible[0].observedAt));
  assert.equal(marker.availableAt, visible[0].availableAt);
  assert.equal(marker.eventTime, visible[0].eventTime);
});

test('T02 single time-conversion adapter handles RFC3339 UTC, rejects ms as seconds, and handles DST safely', () => {
  assert.equal(rfc3339ToEpochSeconds('2026-03-08T06:30:00Z'), 1772951400);
  assert.equal(epochSecondsToRfc3339(1772951400), '2026-03-08T06:30:00Z');
  assert.equal(assertEpochSeconds(1700000000), 1700000000);

  // Explicitly reject milliseconds passed where Unix seconds are expected
  assert.throws(() => assertEpochSeconds(1700000000000), RangeError);
  assert.equal(parseChartTimeInput(1700000000000), null);
  assert.equal(parseChartTimeInput('1700000000000'), null);

  // Explicit ms adapter converts ms -> seconds and rejects seconds
  assert.equal(epochMsToEpochSeconds(1700000000000), 1700000000);
  assert.throws(() => epochMsToEpochSeconds(1700000000), RangeError);

  // Spring-forward DST transition in America/New_York (2026-03-08 02:00 jumps to 03:00)
  const beforeSpring = rfc3339ToEpochSeconds('2026-03-08T06:59:00Z');
  const afterSpring = rfc3339ToEpochSeconds('2026-03-08T07:00:00Z');
  assert.equal(formatInExchangeTimezone(beforeSpring, 'America/New_York'), '2026-03-08 01:59');
  assert.equal(formatInExchangeTimezone(afterSpring, 'America/New_York'), '2026-03-08 03:00');

  // Fall-back DST transition in America/New_York (2026-11-01 01:30 repeats)
  const beforeFall = rfc3339ToEpochSeconds('2026-11-01T05:30:00Z');
  const afterFall = rfc3339ToEpochSeconds('2026-11-01T06:30:00Z');
  assert.equal(afterFall - beforeFall, 3600);
  assert.equal(formatInExchangeTimezone(beforeFall, 'America/New_York'), '2026-11-01 01:30');
  assert.equal(formatInExchangeTimezone(afterFall, 'America/New_York'), '2026-11-01 01:30');
});

test('T02 hardened embed bridge enforces origin + event.source, envelope/handshake, exact origin, size & marker limits', () => {
  const listeners = new Map<string, (ev: unknown) => void>();
  const posted: Array<{ payload: Record<string, unknown>; targetOrigin: string }> = [];
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;

  const parentWin = {
    postMessage: (payload: Record<string, unknown>, targetOrigin: string) => {
      posted.push({ payload, targetOrigin });
    },
  };
  const rogueWindow = { postMessage: () => {} };

  (globalThis as Record<string, unknown>).document = { referrer: 'https://stratlab.example.com/research' };
  (globalThis as Record<string, unknown>).window = {
    location: { origin: 'https://terminal.example.com' },
    parent: parentWin,
    addEventListener: (ev: string, fn: (e: unknown) => void) => listeners.set(ev, fn),
    removeEventListener: (ev: string) => listeners.delete(ev),
  };

  try {
    const received: unknown[] = [];
    const bridge = installEmbedBridge({
      embed: true,
      allowedOrigins: ['https://stratlab.example.com'],
      onSymbol: (s) => received.push(['symbol', s]),
      onReplayTime: (t) => received.push(['replay', t]),
      onAddMarkers: (src, markers) => received.push(['markers', src, markers]),
      onClearMarkers: (src) => received.push(['clear', src]),
    });

    const onMessage = listeners.get('message');
    assert.ok(onMessage);

    // 1. Malicious sender with VALID origin but WRONG event.source MUST be rejected!
    onMessage({
      origin: 'https://stratlab.example.com',
      source: rogueWindow,
      data: { version: 1, requestId: 'req-evil-1', type: 'wickline:setSymbol', payload: { symbol: 'YAHOO:TSLA' } },
    });
    assert.equal(received.length, 0, 'Message from wrong event.source must be ignored');

    // 2. Malicious sender with NULL event.source MUST be rejected!
    onMessage({
      origin: 'https://stratlab.example.com',
      source: null,
      data: { version: 1, requestId: 'req-evil-2', type: 'wickline:setSymbol', payload: { symbol: 'YAHOO:TSLA' } },
    });
    assert.equal(received.length, 0);

    // 3. Handshake with valid origin AND event.source === window.parent replies with version:1 + requestId to exact origin
    onMessage({
      origin: 'https://stratlab.example.com',
      source: parentWin,
      data: { version: 1, requestId: 'req-hello-1', type: 'wickline:hello', payload: {} },
    });
    const helloReply = posted.at(-1)!;
    assert.equal(helloReply.targetOrigin, 'https://stratlab.example.com');
    assert.equal(helloReply.payload.version, 1);
    assert.equal(helloReply.payload.requestId, 'req-hello-1');
    assert.equal(helloReply.payload.type, 'wickline:ready');

    // 4. Versioned envelope commands with RFC3339 UTC time and availableAt metadata
    onMessage({
      origin: 'https://stratlab.example.com',
      source: parentWin,
      data: {
        version: 1,
        requestId: 'req-m1',
        type: 'wickline:addMarkers',
        payload: {
          source: 'stratlab-signals',
          markers: [
            {
              id: 'sig-1',
              time: '2026-03-08T14:30:00Z',
              availableAt: '2026-03-08T14:31:00Z',
              position: 'belowBar',
              shape: 'arrowUp',
              color: '#26a69a',
              text: 'Smart Money Entry',
            },
          ],
        },
      },
    });
    assert.equal(received.length, 1);
    const [, mSrc, mList] = received[0] as [string, string, Array<Record<string, unknown>>];
    assert.equal(mSrc, 'stratlab-signals');
    assert.equal(mList[0].time, 1772980200);
    assert.equal(mList[0].availableAt, '2026-03-08T14:31:00Z');

    // 5. Millisecond replay time is REJECTED with wickline:error (never silently divided)
    onMessage({
      origin: 'https://stratlab.example.com',
      source: parentWin,
      data: {
        version: 1,
        requestId: 'req-bad-ms',
        type: 'wickline:setReplayTime',
        payload: { time: 1700000000000 },
      },
    });
    assert.equal(received.length, 1, 'Millisecond replayTime must be rejected');
    assert.equal(posted.at(-1)?.payload.type, 'wickline:error');
    assert.equal(posted.at(-1)?.payload.requestId, 'req-bad-ms');

    // 6. Oversized message (> MAX_BRIDGE_MESSAGE_BYTES) is rejected with message_too_large
    onMessage({
      origin: 'https://stratlab.example.com',
      source: parentWin,
      data: {
        version: 1,
        requestId: 'req-huge',
        type: 'wickline:addMarkers',
        payload: {
          source: 'huge',
          markers: [{ time: 1700000000, text: 'x'.repeat(MAX_BRIDGE_MESSAGE_BYTES + 1024) }],
        },
      },
    });
    assert.equal(received.length, 1);
    assert.equal(posted.at(-1)?.payload.type, 'wickline:error');
    assert.equal((posted.at(-1)?.payload.payload as Record<string, unknown>)?.code, 'message_too_large');

    // 7. Excessive marker count (> MAX_MARKERS) is rejected with too_many_markers
    const tooMany = Array.from({ length: MAX_MARKERS + 5 }, (_, i) => ({ time: 1700000000 + i * 60 }));
    onMessage({
      origin: 'https://stratlab.example.com',
      source: parentWin,
      data: {
        version: 1,
        requestId: 'req-many',
        type: 'wickline:addMarkers',
        payload: { source: 'many', markers: tooMany },
      },
    });
    assert.equal(received.length, 1);
    assert.equal(posted.at(-1)?.payload.type, 'wickline:error');
    assert.equal((posted.at(-1)?.payload.payload as Record<string, unknown>)?.code, 'too_many_markers');

    bridge.destroy();
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else globalThis.document = prevDoc;
  }
});

test('T02 canonical /workspace links, legacy ?s=&tf=&t= compatibility, and safe StratLab deep links', () => {
  // Legacy bookmark link preserved
  const legacy = parseWorkspaceLink('/', '?s=YAHOO:AAPL&tf=1h&t=1700000000');
  assert.equal(legacy.symbol, 'YAHOO:AAPL');
  assert.equal(legacy.tf, '1h');
  assert.equal(legacy.replayTime, 1700000000);

  // Legacy link rejects bad ms unit cleanly
  const legacyMs = parseWorkspaceLink('/', '?s=YAHOO:AAPL&tf=1h&t=1700000000000');
  assert.equal(legacyMs.replayTime, null);

  // Canonical /workspace?instrumentId=...&tf=...&at=...&signalId=...
  const canon = parseWorkspaceLink(
    '/workspace',
    '?instrumentId=perp:binancef:1000PEPEUSDT&tf=15m&at=2026-03-08T14:30:00Z&signalId=sig-42&returnTo=%2Fworkspace%3FinstrumentId%3Deq%3Anasdaq%3AAAPL',
  );
  assert.equal(canon.instrumentId, 'perp:binancef:1000PEPEUSDT');
  assert.equal(canon.symbol, 'BINANCEF:1000PEPEUSDT');
  assert.equal(canon.tf, '15m');
  assert.equal(canon.replayTime, 1772980200);
  assert.equal(canon.signalId, 'sig-42');
  assert.equal(canon.returnTo, '/workspace?instrumentId=eq:nasdaq:AAPL');

  assert.equal(resolveCanonicalInstrumentId('eq:tse:7203.T'), 'YAHOO:7203.T');
  assert.equal(resolveCanonicalInstrumentId('spot:binance:PEPEUSDT'), 'BINANCE:PEPEUSDT');

  // Build canonical workspace path
  const wsPath = buildWorkspacePath({
    instrumentId: 'eq:nasdaq:AAPL',
    tf: '1h',
    at: '2026-03-08T14:30:00Z',
    signalId: 'sig-1',
  });
  assert.equal(wsPath, '/workspace?instrumentId=eq%3Anasdaq%3AAAPL&tf=1h&at=2026-03-08T14%3A30%3A00Z&signalId=sig-1');

  // Safe StratLab deep links
  const stratUrl = buildStratLabUrl('strategy', 'momentum_v2', {
    baseUrl: 'https://stratlab.example.com',
    returnTo: '/workspace?instrumentId=eq%3Anasdaq%3AAAPL&tf=1h',
  });
  assert.equal(
    stratUrl,
    'https://stratlab.example.com/research/strategies/momentum_v2?returnTo=%2Fworkspace%3FinstrumentId%3Deq%253Anasdaq%253AAAPL%26tf%3D1h',
  );
  assert.equal(
    buildStratLabUrl('backtest', 'bt-2026-01', { baseUrl: 'https://stratlab.example.com' }),
    'https://stratlab.example.com/research/backtests/bt-2026-01',
  );
  assert.equal(
    buildStratLabUrl('dataset', 'ds-frozen-v1', { baseUrl: 'https://stratlab.example.com' }),
    'https://stratlab.example.com/research/datasets/ds-frozen-v1',
  );

  // Reject unsafe IDs, protocols, and external/open-redirect returnTo values
  assert.equal(buildStratLabUrl('strategy', '../secrets', { baseUrl: 'https://stratlab.example.com' }), null);
  assert.equal(buildStratLabUrl('strategy', 'ok-id', { baseUrl: 'javascript:alert(1)' }), null);
  assert.equal(sanitizeReturnTo('https://evil.example.com/phish'), null);
  assert.equal(sanitizeReturnTo('//evil.example.com/phish'), null);
  assert.equal(sanitizeReturnTo('javascript:alert(1)'), null);
  assert.equal(sanitizeReturnTo('/\\evil.example.com'), null);
  assert.equal(sanitizeReturnTo('/workspace?instrumentId=eq:nasdaq:AAPL'), '/workspace?instrumentId=eq:nasdaq:AAPL');
});
