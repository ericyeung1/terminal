import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAVORITE_ACTIONS_KEY,
  FavoriteActionsState,
  cleanFavoriteActions,
  orderOverflowIds,
} from '../public/js/favorite-actions.js';

function makeStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get: (k, fb) => (data.has(k) ? structuredClone(data.get(k)) : fb),
    set: (k, v) => { data.set(k, structuredClone(v)); },
    _data: data,
  };
}

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    emit: (type, ev) => { for (const fn of listeners.get(type) || []) fn(ev); },
  };
}

test('cleanFavoriteActions filters unknown ids, deduplicates, and preserves order', () => {
  assert.deepEqual(cleanFavoriteActions(null), []);
  assert.deepEqual(
    cleanFavoriteActions(['sc-btn', 'invalid-id', 'nw-btn', 'sc-btn', 42, 'log-btn']),
    ['sc-btn', 'nw-btn', 'log-btn'],
  );
});

test('orderOverflowIds moves non-favorites into overflow before favorited actions', () => {
  const overflow = ['fg-btn', 'wl-btn', 'shot-btn', 'log-btn', 'rp-btn', 'compare-btn'];
  const ordered = orderOverflowIds(overflow, ['shot-btn', 'rp-btn']);
  assert.deepEqual(ordered, ['fg-btn', 'wl-btn', 'log-btn', 'compare-btn', 'shot-btn', 'rp-btn']);
});

test('FavoriteActionsState toggles, persists, notifies listeners, and syncs across storage events', () => {
  const storage = makeStore();
  const events = makeEventTarget();
  const state = new FavoriteActionsState({ storage, events });
  const calls = [];
  const unsub = state.onChange((list) => calls.push([...list]));

  assert.deepEqual(state.list(), []);
  assert.equal(state.toggle('not-a-button'), false);
  assert.equal(calls.length, 0);

  assert.equal(state.toggle('sc-btn'), true);
  assert.equal(state.has('sc-btn'), true);
  assert.equal(state.toggle('rp-btn'), true);
  assert.deepEqual(state.list(), ['sc-btn', 'rp-btn']);
  assert.deepEqual(storage.get(FAVORITE_ACTIONS_KEY, []), ['sc-btn', 'rp-btn']);

  assert.equal(state.toggle('sc-btn'), false);
  assert.deepEqual(state.list(), ['rp-btn']);
  assert.equal(calls.length, 3);

  // External tab update via storage event
  storage.set(FAVORITE_ACTIONS_KEY, ['nw-btn', 'hm-btn', 'bogus']);
  events.emit('storage', { key: `wickline.${FAVORITE_ACTIONS_KEY}` });
  assert.deepEqual(state.list(), ['nw-btn', 'hm-btn']);
  assert.equal(calls.length, 4);

  unsub();
  state.destroy();
});
