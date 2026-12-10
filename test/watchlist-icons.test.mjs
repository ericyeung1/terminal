import test from 'node:test';
import assert from 'node:assert/strict';
import {
  logoSymbolFor,
  fallbackBadgeFor,
  fallbackNameFor,
  toggleFlagColor,
  isValidFlagColor,
  formatSignedDelta,
  formatSignedPct,
} from '../public/js/watchlist-icons.js';

test('logoSymbolFor maps stocks, ETFs, Moomoo tickers, and crypto pairs to clean logo symbols', () => {
  assert.equal(logoSymbolFor('YAHOO:AAPL'), 'AAPL');
  assert.equal(logoSymbolFor('YAHOO:SPY'), 'SPY');
  assert.equal(logoSymbolFor('MOOMOO:US.NVDA'), 'NVDA');
  assert.equal(logoSymbolFor('BINANCE:BTCUSDT'), 'BTC');
  assert.equal(logoSymbolFor('BINANCE:ETHUSDT'), 'ETH');
  assert.equal(logoSymbolFor('OKX:BTC-USDT.P'), 'BTC');
  assert.equal(logoSymbolFor('COINBASE:SOL-USD'), 'SOL');
  assert.equal(logoSymbolFor('YAHOO:BTC-USD'), 'BTC');

  // Indices, FX, futures, and cryptocap return null so custom badges render without 404s
  assert.equal(logoSymbolFor('YAHOO:^GSPC'), null);
  assert.equal(logoSymbolFor('YAHOO:EURUSD=X'), null);
  assert.equal(logoSymbolFor('YAHOO:GC=F'), null);
  assert.equal(logoSymbolFor('CRYPTOCAP:TOTAL'), null);
});

test('fallbackBadgeFor returns rich category badges and deterministic monograms', () => {
  assert.equal(fallbackBadgeFor('YAHOO:^GSPC').label, '500');
  assert.equal(fallbackBadgeFor('YAHOO:EURUSD=X').label, '€/$');
  assert.equal(fallbackBadgeFor('YAHOO:GC=F').label, 'Au');
  assert.equal(fallbackBadgeFor('BINANCE:BTCUSDT').label, '₿');
  const eq = fallbackBadgeFor('YAHOO:AAPL');
  assert.equal(eq.label, 'A');
  assert.equal(eq.kind, 'equity');
  assert.ok(eq.bg.startsWith('#'));
});

test('fallbackNameFor supplies readable company and asset names while preferring explicit names', () => {
  assert.equal(fallbackNameFor('YAHOO:AAPL', 'Apple Inc.'), 'Apple Inc.');
  assert.equal(fallbackNameFor('YAHOO:AAPL'), 'Apple Inc.');
  assert.equal(fallbackNameFor('MOOMOO:US.AAPL', 'US.AAPL', 'Moomoo'), 'Apple Inc.');
  assert.equal(fallbackNameFor('MOOMOO:US.SPY', 'SPY', 'Moomoo'), 'SPDR S&P 500 ETF Trust');
  assert.equal(fallbackNameFor('BINANCE:BTCUSDT'), 'Bitcoin / Tether');
  assert.equal(fallbackNameFor('OKX:BTC-USDT.P'), 'Bitcoin Perpetual');
  assert.equal(fallbackNameFor('YAHOO:^GSPC'), 'S&P 500 Index');
  assert.equal(fallbackNameFor('YAHOO:UNKNOWN99', '', 'Yahoo'), 'Yahoo');
});

test('flag color helpers and signed delta formatters behave like TradingView', () => {
  assert.equal(toggleFlagColor(null), 'red');
  assert.equal(toggleFlagColor('red'), null);
  assert.equal(isValidFlagColor('red'), true);
  assert.equal(isValidFlagColor('neon'), false);

  assert.equal(formatSignedDelta(2.96, 2), '+2.96');
  assert.equal(formatSignedDelta(-1.78, 2), '-1.78');
  assert.equal(formatSignedDelta(1963.98, 2), '+1,963.98');
  assert.equal(formatSignedDelta(-0.0001, 2), '0.00');
  assert.equal(formatSignedDelta(0, 2), '0.00');
  assert.equal(formatSignedPct(2.279), '+2.28%');
  assert.equal(formatSignedPct(-0.502), '-0.50%');
  assert.equal(formatSignedPct(-0.0001), '0.00%');
});
