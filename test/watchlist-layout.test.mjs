import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WL_LIMITS,
  DEFAULT_COL_WIDTHS,
  widthTier,
  snapWidth,
  resolveColumns,
  buildGridTracks,
  clampColWidth,
  totalFixedWidth,
  normalizePrefs,
  minWidthForColumns,
  nextSortState,
  countSectionSymbols,
  filterWatchlistItems,
  sortWatchlistItems,
  insertIntoSection,
} from '../public/js/watchlist-layout.js';

test('widthTier classifies progressive breakpoints accurately', () => {
  assert.equal(widthTier(184), 'compact');
  assert.equal(widthTier(197), 'compact');
  assert.equal(widthTier(198), 'standard');
  assert.equal(widthTier(299), 'standard');
  assert.equal(widthTier(300), 'wide');
  assert.equal(widthTier(355), 'wide');
  assert.equal(widthTier(356), 'full');
  assert.equal(widthTier(520), 'full');
});

test('snapWidth handles collapse threshold, clamping, and magnetic presets', () => {
  assert.deepEqual(snapWidth(120), {
    width: WL_LIMITS.min,
    collapsed: true,
    preset: null,
    tier: 'compact',
  });
  assert.equal(snapWidth(139).collapsed, true);
  assert.equal(snapWidth(140).collapsed, false);

  // Magnetic snap around 188, 204, 314, 362
  assert.equal(snapWidth(188).width, 188);
  assert.equal(snapWidth(188).preset, 'compact');
  assert.equal(snapWidth(206).width, 204);
  assert.equal(snapWidth(206).preset, 'standard');
  assert.equal(snapWidth(320).width, 314);
  assert.equal(snapWidth(320).preset, 'wide');
  assert.equal(snapWidth(370).width, 362);
  assert.equal(snapWidth(370).preset, 'full');

  // Outside snap radius stays smooth
  const free = snapWidth(260);
  assert.equal(free.width, 260);
  assert.equal(free.preset, null);
  assert.equal(free.tier, 'standard');

  // Upper clamp
  assert.equal(snapWidth(900).width, WL_LIMITS.max);
});

test('buildGridTracks uses strict fixed px widths for every column and honors clamped custom overrides', () => {
  const std = buildGridTracks(resolveColumns(204));
  assert.deepEqual(std, ['66px', '58px', '46px', '12px']);
  assert.equal(totalFixedWidth(resolveColumns(204)), 204);

  const wide = buildGridTracks(resolveColumns(314));
  assert.deepEqual(wide, ['66px', '58px', '46px', '56px', '46px', '12px']);
  assert.equal(totalFixedWidth(resolveColumns(314)), 314);

  const full = buildGridTracks(resolveColumns(362));
  assert.deepEqual(full, ['66px', '58px', '46px', '56px', '46px', '44px', '12px']);
  assert.equal(totalFixedWidth(resolveColumns(362)), 362);

  // Custom column width clamped cleanly
  assert.equal(clampColWidth('sym', 20), 48);
  assert.equal(clampColWidth('sym', 999), 140);
  const custom = buildGridTracks(resolveColumns(204), { sym: 84, last: 66 });
  assert.deepEqual(custom, ['84px', '66px', '46px', '12px']);

  const norm = normalizePrefs({ colWidths: { sym: 84, bad: 123 } });
  assert.deepEqual(norm.colWidths, { sym: 84 });
  assert.equal(DEFAULT_COL_WIDTHS.sym, 66);
});

test('resolveColumns adapts progressively in auto mode and honors manual overrides', () => {
  const c188 = resolveColumns(188, { mode: 'auto', density: 'default', inlineExt: true });
  assert.equal(c188.tier, 'compact');
  assert.equal(c188.compactTicker, true);
  assert.equal(c188.ext, false);
  assert.equal(c188.vol, false);
  assert.equal(c188.showInlineExt, false);

  const c204 = resolveColumns(204, { mode: 'auto', density: 'default', inlineExt: true });
  assert.equal(c204.tier, 'standard');
  assert.equal(c204.compactTicker, false);
  assert.equal(c204.ext, false);
  assert.equal(c204.showInlineExt, true);

  const c204CompactDensity = resolveColumns(204, { mode: 'auto', density: 'compact', inlineExt: true });
  assert.equal(c204CompactDensity.showInlineExt, false);

  const c314 = resolveColumns(314, { mode: 'auto', density: 'default', inlineExt: true });
  assert.equal(c314.tier, 'wide');
  assert.equal(c314.ext, true);
  assert.equal(c314.extChg, true);
  assert.equal(c314.vol, false);
  assert.equal(c314.showInlineExt, false);

  const c362 = resolveColumns(362, { mode: 'auto', density: 'default', inlineExt: true });
  assert.equal(c362.tier, 'full');
  assert.equal(c362.vol, true);

  const manual = resolveColumns(204, {
    mode: 'manual',
    density: 'default',
    inlineExt: false,
    cols: { last: true, chg: true, ext: false, extChg: false, vol: true },
  });
  assert.equal(manual.vol, true);
  assert.equal(manual.ext, false);
  assert.equal(manual.showInlineExt, false);

  assert.equal(minWidthForColumns({ last: true, chg: true, ext: true, extChg: true, vol: true }), 362);
});

test('nextSortState cycles cleanly through 3 states', () => {
  let s = nextSortState(null, 'chg');
  assert.deepEqual(s, { col: 'chg', dir: 'desc' });
  s = nextSortState(s, 'chg');
  assert.deepEqual(s, { col: 'chg', dir: 'asc' });
  s = nextSortState(s, 'chg');
  assert.deepEqual(s, { col: null, dir: null });

  let sym = nextSortState(null, 'sym');
  assert.deepEqual(sym, { col: 'sym', dir: 'asc' });
  sym = nextSortState(sym, 'sym');
  assert.deepEqual(sym, { col: 'sym', dir: 'desc' });
  sym = nextSortState(sym, 'sym');
  assert.deepEqual(sym, { col: null, dir: null });
});

test('countSectionSymbols counts symbols per section accurately', () => {
  const items = [
    { section: 'Crypto', collapsed: false },
    { full: 'BINANCE:BTCUSDT' },
    { full: 'BINANCE:ETHUSDT' },
    { section: 'Empty', collapsed: false },
    { section: 'US Equities', collapsed: true },
    { full: 'YAHOO:AAPL' },
  ];
  const counts = countSectionSymbols(items);
  assert.equal(counts.get('Crypto'), 2);
  assert.equal(counts.get('Empty'), 0);
  assert.equal(counts.get('US Equities'), 1);
});

test('filterWatchlistItems filters rows and drops empty sections while expanding matching ones', () => {
  const items = [
    { section: 'Crypto', collapsed: true },
    { full: 'BINANCE:BTCUSDT' },
    { full: 'BINANCE:ETHUSDT' },
    { section: 'US Equities', collapsed: false },
    { full: 'YAHOO:AAPL' },
    { full: 'YAHOO:NVDA' },
  ];
  const meta = (it) => ({ ticker: it.full.split(':')[1], name: it.full === 'YAHOO:AAPL' ? 'Apple Inc.' : '' });
  const filtered = filterWatchlistItems(items, 'btc', meta);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].section, 'Crypto');
  assert.equal(filtered[0].collapsed, false);
  assert.equal(filtered[1].full, 'BINANCE:BTCUSDT');
  assert.equal(filtered[1].origIndex, 1);

  const byName = filterWatchlistItems(items, 'apple', meta);
  assert.equal(byName.length, 2);
  assert.equal(byName[0].section, 'US Equities');
  assert.equal(byName[1].full, 'YAHOO:AAPL');
});

test('sortWatchlistItems sorts within each section and puts missing values at bottom', () => {
  const items = [
    { section: 'Crypto', collapsed: false },
    { full: 'BINANCE:SOLUSDT' },
    { full: 'BINANCE:BTCUSDT' },
    { full: 'BINANCE:ETHUSDT' },
    { section: 'Equities', collapsed: false },
    { full: 'YAHOO:AAPL' },
    { full: 'YAHOO:NVDA' },
  ];
  const quotes = new Map([
    ['BINANCE:SOLUSDT', { price: 150, change: 4.5 }],
    ['BINANCE:BTCUSDT', { price: 88000, change: -1.2 }],
    ['BINANCE:ETHUSDT', { price: 2400, change: null }],
    ['YAHOO:AAPL', { price: 210, change: 0.4 }],
    ['YAHOO:NVDA', { price: 130, change: 3.1 }],
  ]);

  const byChgDesc = sortWatchlistItems(items, quotes, { col: 'chg', dir: 'desc' });
  assert.deepEqual(
    byChgDesc.map((x) => x.section || x.full),
    ['Crypto', 'BINANCE:SOLUSDT', 'BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', 'Equities', 'YAHOO:NVDA', 'YAHOO:AAPL'],
  );

  const byChgAsc = sortWatchlistItems(items, quotes, { col: 'chg', dir: 'asc' });
  assert.deepEqual(
    byChgAsc.map((x) => x.section || x.full),
    ['Crypto', 'BINANCE:BTCUSDT', 'BINANCE:SOLUSDT', 'BINANCE:ETHUSDT', 'Equities', 'YAHOO:AAPL', 'YAHOO:NVDA'],
  );
});

test('insertIntoSection places symbol at the end of target section without duplicating', () => {
  const list = ['§Crypto', 'BINANCE:BTCUSDT', '§US Equities', 'YAHOO:AAPL', '§Macro', 'YAHOO:SPY'];
  assert.deepEqual(
    insertIntoSection(list, 'BINANCE:ETHUSDT', 'Crypto'),
    ['§Crypto', 'BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', '§US Equities', 'YAHOO:AAPL', '§Macro', 'YAHOO:SPY'],
  );
  // Existing symbol moves into target section without duplicates
  assert.deepEqual(
    insertIntoSection(list, 'YAHOO:SPY', 'US Equities'),
    ['§Crypto', 'BINANCE:BTCUSDT', '§US Equities', 'YAHOO:AAPL', 'YAHOO:SPY', '§Macro'],
  );
});
