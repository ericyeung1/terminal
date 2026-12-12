// Tests for the hardened and extended embed bridge:
// - t= replay deep-link parsing
// - origin allowlisting (rejecting untrusted origins, replying to validated origin instead of '*')
// - setReplayTime, addMarkers, clearMarkers commands + outgoing events
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEmbedParams,
  parseBridgeMessage,
  isOriginAllowed,
  sanitizeMarker,
  installEmbedBridge,
} from '../public/js/embed-bridge.js';

test('parseEmbedParams supports t= replay timestamp alongside s, tf, style, mode', () => {
  const sec = parseEmbedParams('?embed=1&s=aapl&tf=1h&mode=dark&t=1700000000');
  assert.deepEqual(sec, {
    embed: true,
    symbol: 'AAPL',
    tf: '1h',
    style: null,
    mode: 'dark',
    replayTime: 1700000000,
  });

  // Raw millisecond timestamps are explicitly rejected where Unix seconds are expected (T02).
  const ms = parseEmbedParams('?embed=1&t=1700000000000');
  assert.equal(ms.replayTime, null);

  // Invalid timestamps are rejected cleanly.
  const bad = parseEmbedParams('?embed=1&t=not-a-time');
  assert.equal(bad.replayTime, null);
});

test('parseBridgeMessage validates setReplayTime, addMarkers, and clearMarkers', () => {
  assert.deepEqual(
    parseBridgeMessage({ type: 'wickline:setReplayTime', time: 1700000000 }),
    { type: 'setReplayTime', time: 1700000000 },
  );
  assert.deepEqual(
    parseBridgeMessage({ type: 'wickline:setReplayTime', time: null }),
    { type: 'setReplayTime', time: null },
  );
  assert.equal(parseBridgeMessage({ type: 'wickline:setReplayTime', time: -5 }), null);

  const markersCmd = parseBridgeMessage({
    type: 'wickline:addMarkers',
    source: 'smart-money',
    markers: [
      { id: 'm1', time: 1700000000, position: 'belowBar', shape: 'arrowUp', color: '#26a69a', text: 'Whale Buy', size: 2 },
      { time: -1, color: '#ffffff' }, // dropped as invalid
      { time: 1700003600, color: 'javascript:alert(1)' }, // color falls back to safe hex
    ],
  });
  assert.equal(markersCmd?.type, 'addMarkers');
  assert.equal(markersCmd?.source, 'smart-money');
  assert.equal(markersCmd?.markers.length, 2);
  assert.equal(markersCmd?.markers[0].color, '#26a69a');
  assert.equal(markersCmd?.markers[1].color, '#2962ff');

  assert.deepEqual(
    parseBridgeMessage({ type: 'wickline:clearMarkers', source: 'smart-money' }),
    { type: 'clearMarkers', source: 'smart-money' },
  );
  assert.equal(sanitizeMarker({ time: 0 }), null);
});

test('isOriginAllowed enforces explicit allowlist and rejects null or untrusted origins', () => {
  assert.equal(isOriginAllowed('https://parent.example.com', ['https://parent.example.com'], 'https://term.example.com'), true);
  assert.equal(isOriginAllowed('https://evil.example.com', ['https://parent.example.com'], 'https://term.example.com'), false);
  assert.equal(isOriginAllowed('null', ['https://parent.example.com'], 'https://term.example.com'), false);
  assert.equal(isOriginAllowed('https://term.example.com', [], 'https://term.example.com'), true);
  assert.equal(isOriginAllowed('http://localhost:4000', [], 'http://127.0.0.1:5173'), true);
});

test('installEmbedBridge validates ev.origin + ev.source and posts replies to validated origin (never *)', () => {
  const listeners = new Map();
  const posted = [];
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const parentWin = { postMessage: (payload, targetOrigin) => posted.push({ payload, targetOrigin }) };

  globalThis.document = { referrer: 'https://host.example.com/dashboard' };
  globalThis.window = {
    location: { origin: 'https://terminal.example.com' },
    parent: parentWin,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
  };

  try {
    const received = [];
    const bridge = installEmbedBridge({
      embed: true,
      allowedOrigins: ['https://host.example.com'],
      onSymbol: (s) => received.push(['symbol', s]),
      onReplayTime: (t) => received.push(['replay', t]),
      onAddMarkers: (src, m) => received.push(['markers', src, m.length]),
      onClearMarkers: (src) => received.push(['clear', src]),
    });

    // Ready message goes ONLY to validated host origin, never '*'
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0], { payload: { type: 'wickline:ready' }, targetOrigin: 'https://host.example.com' });

    const onMessage = listeners.get('message');
    // Untrusted origin is silently ignored
    onMessage({ origin: 'https://attacker.example.com', source: parentWin, data: { type: 'wickline:setSymbol', symbol: 'AAPL' } });
    assert.equal(received.length, 0);

    // Trusted origin AND valid ev.source commands are dispatched
    onMessage({ origin: 'https://host.example.com', source: parentWin, data: { type: 'wickline:setSymbol', symbol: 'NVDA' } });
    onMessage({ origin: 'https://host.example.com', source: parentWin, data: { type: 'wickline:setReplayTime', time: 1700000000 } });
    onMessage({
      origin: 'https://host.example.com',
      source: parentWin,
      data: { type: 'wickline:addMarkers', source: 'sm', markers: [{ time: 1700000000, color: '#00ff88' }] },
    });
    onMessage({ origin: 'https://host.example.com', source: parentWin, data: { type: 'wickline:clearMarkers', source: 'sm' } });

    assert.deepEqual(received, [
      ['symbol', 'NVDA'],
      ['replay', 1700000000],
      ['markers', 'sm', 1],
      ['clear', 'sm'],
    ]);

    // Outgoing events use the validated origin
    bridge.notifyMarkerClicked({ time: 1700000000, position: 'aboveBar', shape: 'circle', color: '#2962ff' }, 'NVDA', '1h');
    bridge.notifyReplayChanged(true, 1700000000, 'NVDA');
    assert.equal(posted.at(-2).payload.type, 'wickline:markerClicked');
    assert.equal(posted.at(-2).targetOrigin, 'https://host.example.com');
    assert.equal(posted.at(-1).payload.type, 'wickline:replayChanged');
    assert.equal(posted.at(-1).targetOrigin, 'https://host.example.com');

    bridge.destroy();
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
