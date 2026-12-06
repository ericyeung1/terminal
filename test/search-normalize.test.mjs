import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMoomooTicker,
  normalizeMoomooItem,
  sourceKeyOf,
  categoryOfRow,
  matchesSourceFilter,
  buildMetaParts,
} from '../public/js/search-normalize.js';

test('formatMoomooTicker aligns US and international Moomoo codes with standard ticker format', () => {
  assert.equal(formatMoomooTicker('US.AAPL'), 'AAPL');
  assert.equal(formatMoomooTicker('MOOMOO:US.NVDA'), 'NVDA');
  assert.equal(formatMoomooTicker('HK.00700'), '00700.HK');
  assert.equal(formatMoomooTicker('SH.600519'), '600519.SH');
  assert.equal(formatMoomooTicker('TSLA'), 'TSLA');
});

test('normalizeMoomooItem produces canonical SymbolSearch rows matching Yahoo and Binance structure', () => {
  const usStock = normalizeMoomooItem({ symbol: 'US.AAPL', name: 'Apple Inc.', type: 'STOCK', exchange: 'US' });
  assert.deepEqual(usStock, {
    full: 'MOOMOO:US.AAPL',
    ticker: 'AAPL',
    name: 'Apple Inc.',
    exchange: 'US',
    type: 'Stock',
    category: 'stocks',
  });

  const etf = normalizeMoomooItem({ symbol: 'US.SPY', name: 'SPDR S&P 500 ETF', type: 'SECURITY_TYPE_ETF', exchange: 'US_ARCA' });
  assert.deepEqual(etf, {
    full: 'MOOMOO:US.SPY',
    ticker: 'SPY',
    name: 'SPDR S&P 500 ETF',
    exchange: 'NYSE Arca',
    type: 'ETF',
    category: 'funds',
  });

  const hkStock = normalizeMoomooItem({ code: 'HK.00700', name: 'TENCENT', sec_type: 'EQTY', market: 'HK' });
  assert.deepEqual(hkStock, {
    full: 'MOOMOO:HK.00700',
    ticker: '00700.HK',
    name: 'TENCENT',
    exchange: 'HKEX',
    type: 'Stock',
    category: 'stocks',
  });
});

test('sourceKeyOf recognizes MOOMOO alongside Yahoo and crypto exchanges', () => {
  assert.deepEqual(sourceKeyOf('MOOMOO:US.AAPL'), { key: 'moomoo', label: 'Moomoo' });
  assert.deepEqual(sourceKeyOf('YAHOO:AAPL'), { key: 'yahoo', label: 'Yahoo' });
  assert.deepEqual(sourceKeyOf('BINANCE:BTCUSDT'), { key: 'binance', label: 'Binance' });
  assert.deepEqual(sourceKeyOf('BINANCEF:BTCUSDT'), { key: 'binance', label: 'Binance Futures' });
  assert.deepEqual(sourceKeyOf('COINBASE:BTC-USD'), { key: 'coinbase', label: 'Coinbase' });
  assert.deepEqual(sourceKeyOf('OKXF:BTC-USDT'), { key: 'okx', label: 'OKX Futures' });
});

test('categoryOfRow and matchesSourceFilter classify and filter Moomoo rows identically', () => {
  const row = normalizeMoomooItem({ symbol: 'US.QQQ', name: 'Invesco QQQ', type: 'ETF', exchange: 'US' });
  assert.equal(categoryOfRow(row), 'funds');
  assert.equal(matchesSourceFilter('moomoo', 'all'), true);
  assert.equal(matchesSourceFilter('moomoo', 'moomoo'), true);
  assert.equal(matchesSourceFilter('moomoo', 'yahoo'), false);
});

test('buildMetaParts formats Moomoo, Yahoo, Index, and Crypto metadata consistently without duplicates', () => {
  assert.deepEqual(
    buildMetaParts({ typeTxt: 'Stock', exchTxt: 'US', sourceKey: 'moomoo', sourceLabel: 'Moomoo' }),
    [
      { kind: 'type', text: 'Stock' },
      { kind: 'exch', text: 'US' },
      { kind: 'src', key: 'moomoo', text: 'Moomoo' },
    ],
  );
  assert.deepEqual(
    buildMetaParts({ typeTxt: 'Index', exchTxt: 'Index', sourceKey: 'yahoo', sourceLabel: 'Yahoo' }),
    [
      { kind: 'type', text: 'Index' },
      { kind: 'src', key: 'yahoo', text: 'Yahoo' },
    ],
  );
  assert.deepEqual(
    buildMetaParts({ typeTxt: 'Crypto', exchTxt: 'Binance', sourceKey: 'binance', sourceLabel: 'Binance' }),
    [
      { kind: 'type', text: 'Crypto' },
      { kind: 'src', key: 'binance', text: 'Binance' },
    ],
  );
});
