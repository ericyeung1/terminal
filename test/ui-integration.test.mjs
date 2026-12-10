import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UI_STYLE,
  cleanSidebarCollapsed,
  cleanUiStyle,
  resolveThemeBootstrap,
} from '../public/js/ui-style.js';
import {
  parseBridgeMessage,
  parseEmbedParams,
} from '../public/js/embed-bridge.js';
import { computeResearchKpis } from '../public/js/research-view.js';

test('cleanUiStyle and cleanSidebarCollapsed normalize invalid inputs safely', () => {
  assert.equal(cleanUiStyle('obsidian'), 'obsidian');
  assert.equal(cleanUiStyle('classic'), 'classic');
  assert.equal(cleanUiStyle('unknown'), DEFAULT_UI_STYLE);
  assert.equal(cleanUiStyle(null, 'classic'), 'classic');

  assert.equal(cleanSidebarCollapsed(false), false);
  assert.equal(cleanSidebarCollapsed(true), true);
  assert.equal(cleanSidebarCollapsed('0'), false);
  assert.equal(cleanSidebarCollapsed('1'), true);
  assert.equal(cleanSidebarCollapsed(undefined, true), true);
});

test('resolveThemeBootstrap merges URL overrides with saved preferences and fallback preset', () => {
  assert.deepEqual(
    resolveThemeBootstrap({ search: '', savedMode: 'dark', savedStyle: 'obsidian', savedPreset: 'obsidian' }),
    { embed: false, mode: 'dark', style: 'obsidian', preset: 'obsidian' },
  );
  assert.deepEqual(
    resolveThemeBootstrap({ search: '?embed=1&theme=classic&mode=light', savedMode: 'dark', savedStyle: 'obsidian', savedPreset: 'obsidian' }),
    { embed: true, mode: 'light', style: 'classic', preset: 'crimson' },
  );
  assert.deepEqual(
    resolveThemeBootstrap({ search: '?style=obsidian', savedMode: 'light', savedStyle: 'classic', savedPreset: 'crimson' }),
    { embed: false, mode: 'light', style: 'obsidian', preset: 'obsidian' },
  );
});

test('parseEmbedParams extracts and validates symbol, timeframe, theme, and mode', () => {
  assert.deepEqual(parseEmbedParams('?embed=1&s=aapl&tf=4h&theme=obsidian&mode=dark'), {
    embed: true,
    symbol: 'AAPL',
    tf: '4h',
    style: 'obsidian',
    mode: 'dark',
    replayTime: null,
  });
  assert.deepEqual(parseEmbedParams('?embed=0&s=<script>&tf=99999x&theme=bad&mode=nope'), {
    embed: false,
    symbol: null,
    tf: null,
    style: null,
    mode: null,
    replayTime: null,
  });
});

test('parseBridgeMessage accepts valid commands and rejects malformed payloads', () => {
  assert.deepEqual(parseBridgeMessage({ type: 'wickline:setSymbol', symbol: 'binance:btcusdt' }), {
    type: 'setSymbol',
    symbol: 'BINANCE:BTCUSDT',
  });
  assert.deepEqual(parseBridgeMessage({ type: 'wickline:setTimeframe', tf: '15m' }), {
    type: 'setTimeframe',
    tf: '15m',
  });
  assert.deepEqual(parseBridgeMessage({ type: 'wickline:setTheme', theme: 'classic' }), {
    type: 'setStyle',
    style: 'classic',
  });
  assert.deepEqual(parseBridgeMessage({ type: 'wickline:setMode', mode: 'light' }), {
    type: 'setMode',
    mode: 'light',
  });
  assert.equal(parseBridgeMessage({ type: 'wickline:setSymbol', symbol: 'bad symbol!!' }), null);
  assert.equal(parseBridgeMessage({ type: 'unknown' }), null);
  assert.equal(parseBridgeMessage(null), null);
});

test('computeResearchKpis aggregates real watchlist quotes, breadth, top mover, and sentiment', () => {
  const items = [
    { section: 'Crypto' },
    { full: 'BINANCE:BTCUSDT', name: 'Bitcoin' },
    { full: 'YAHOO:AAPL', name: 'Apple Inc.', exchange: 'NASDAQ' },
    { full: 'YAHOO:NVDA', name: 'NVIDIA', exchange: 'NASDAQ', type: 'Stock' },
  ];
  const quotes = new Map([
    ['BINANCE:BTCUSDT', { price: 95000, change: 2.5, volume: 120000 }],
    ['YAHOO:AAPL', { price: 225.5, change: -1.2, volume: 45000000 }],
    ['YAHOO:NVDA', { price: 140.2, change: 6.4, volume: 60000000 }],
  ]);
  const res = computeResearchKpis({
    items,
    quotes,
    activeFull: 'BINANCE:BTCUSDT',
    fearGreed: { score: 62.4, rating: 'extreme greed', previous1Week: 54 },
  });

  assert.equal(res.totalCount, 3);
  assert.equal(res.advancing, 2);
  assert.equal(res.declining, 1);
  assert.ok(Math.abs(res.breadthPct - (200 / 3)) < 1e-6);
  assert.equal(res.activeRow.full, 'BINANCE:BTCUSDT');
  assert.equal(res.activeRow.type, 'Crypto');
  assert.equal(res.rows[1].type, 'Equity');
  assert.equal(res.topMover.full, 'YAHOO:NVDA');
  assert.equal(res.topMover.change, 6.4);
  assert.equal(res.sentiment.score, 62);
  assert.equal(res.sentiment.rating, 'Extreme Greed');
  assert.equal(res.sentiment.tone, 'up');
});
