import { DAY } from './yahoo-chart.mjs';
import { classifyBarStatus, inferCalendar, inferSessionScope } from '../lib/market-data-parity.mjs';

const KTYPE_SPACING_SEC = { 1: 60, 2: DAY, 3: 7 * DAY, 4: 30 * DAY, 5: 300, 6: 300, 7: 900, 8: 1800, 9: 3600 };

export function createMoomooChart({ MOOMOO_KTYPE, moomooRestGet, moomooRestGetRaw, offsetAt }) {
  const moomooHistCache = new Map(); // "code|ktype|ext" -> { t, bars, nextTime, pageToken, hasMore, name }
  const MOOMOO_HIST_TTL = 10 * 60 * 1000;
  const MOOMOO_TARGET_BARS = 5000;

  function moomooParseBars(list, isDaily, tz, nowOff, volPrec = 0) {
    const volDiv = volPrec > 0 ? 10 ** volPrec : 1;
    return (list || []).map((k) => {
      const t = Math.floor(Number(k.time_key) / 1000);
      const shifted = isDaily ? Math.floor((t + offsetAt(tz, t, nowOff)) / DAY) * DAY : t + offsetAt(tz, t, nowOff);
      return {
        time: shifted,
        utcTime: t,
        open: Number(k.open_price ?? k.open),
        high: Number(k.high_price ?? k.high),
        low: Number(k.low_price ?? k.low),
        close: Number(k.close_price ?? k.close),
        volume: Number(k.volume || 0) / volDiv,
      };
    }).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close));
  }

  function moomooMergeBars(older, newer) {
    const map = new Map();
    for (const b of older) map.set(b.utcTime, b);
    for (const b of newer) map.set(b.utcTime, b);
    return [...map.values()].sort((a, b) => a.time - b.time);
  }

  async function moomooFetchHistoryPages({ code, ktype, ext, isDaily, tz, nowOff, startNextTime, startPageToken, targetCount, maxPages = 55 }) {
    let collected = [];
    let nextTime = startNextTime || 0;
    let pageToken = startPageToken || '';
    let hasMore = true;

    for (let page = 0; page < maxPages && collected.length < targetCount && hasMore; page++) {
      const qs = new URLSearchParams({ ktype: String(ktype), autype: '1', num: '370', extended_time: String(ext) });
      if (pageToken) qs.set('page_token', pageToken);
      else if (nextTime > 0) qs.set('next_time', String(nextTime));
      else break;

      let json;
      try {
        json = await moomooRestGetRaw(`/api/v1.0/quote/${encodeURIComponent(code)}/history-kline?${qs}`);
      } catch (e) {
        if (collected.length) break;
        throw e;
      }

      const d = json.data || {};
      const list = d.kline_list || [];
      if (!list.length) { hasMore = false; break; }

      const parsed = moomooParseBars(list, isDaily, tz, nowOff, Number(d.volume_precision || 0));
      const prevLen = collected.length;
      collected = moomooMergeBars(parsed, collected);
      if (collected.length === prevLen) { hasMore = false; break; }

      hasMore = json.pagination?.has_more !== false;
      pageToken = json.pagination?.next_page_token || '';
      const earliestMs = Number(list[0]?.time_key || 0);
      nextTime = Number(d.next_time || (earliestMs > 0 ? earliestMs - 1000 : 0));
      if (!pageToken && !nextTime) hasMore = false;
    }

    return { bars: collected, nextTime, pageToken, hasMore };
  }

  async function moomooChart(symbol, tf = '1D', prepost = false, live = false, targetBars = MOOMOO_TARGET_BARS) {
    const code = symbol.includes('.') ? symbol.toUpperCase() : `US.${symbol.toUpperCase()}`;
    const ktype = MOOMOO_KTYPE[tf] || 2;
    const isDaily = ktype === 2 || ktype === 3 || ktype === 4;
    const ext = prepost && !isDaily ? 1 : 0;
    const isUs = code.startsWith('US.');
    const tz = code.startsWith('HK.') ? 'Asia/Hong_Kong' : 'America/New_York';
    const nowOff = offsetAt(tz, Math.floor(Date.now() / 1000), code.startsWith('HK.') ? 28800 : -18000);

    const curData = await moomooRestGet(`/api/v1.0/quote/${encodeURIComponent(code)}/cur-kline?num=370&ktype=${ktype}&autype=1&extended_time=${ext}`);
    const curList = curData.kline_list || [];
    let bars = moomooParseBars(curList, isDaily, tz, nowOff, Number(curData.volume_precision || 0));
    const name = curList[0]?.name || code;

    if (ext === 1 && isUs) {
      try {
        const ovData = await moomooRestGet(`/api/v1.0/quote/${encodeURIComponent(code)}/cur-kline?num=370&ktype=${ktype}&autype=1&extended_time=2`);
        const ovBars = moomooParseBars(ovData.kline_list || [], isDaily, tz, nowOff, Number(ovData.volume_precision || 0));
        if (ovBars.length) bars = moomooMergeBars(ovBars, bars);
      } catch (err) {
        console.warn('[Moomoo] overnight cur-kline failed:', code, err?.message || err);
      }
    }

    if (!live && bars.length > 0 && bars.length < targetBars) {
      const cacheKey = `${code}|${ktype}|${ext}`;
      const cached = moomooHistCache.get(cacheKey);
      if (cached && Date.now() - cached.t < MOOMOO_HIST_TTL && (cached.bars.length >= targetBars || !cached.hasMore)) {
        bars = moomooMergeBars(cached.bars, bars);
      } else {
        let base = cached && Date.now() - cached.t < MOOMOO_HIST_TTL ? moomooMergeBars(cached.bars, bars) : bars;
        const need = targetBars - base.length;
        if (need > 0 && (!cached || cached.hasMore)) {
          const earliestUtc = base[0]?.utcTime || 0;
          const startNext = (cached && Date.now() - cached.t < MOOMOO_HIST_TTL && cached.nextTime)
            ? cached.nextTime
            : (earliestUtc > 0 ? earliestUtc * 1000 - 1000 : 0);
          const startTok = (cached && Date.now() - cached.t < MOOMOO_HIST_TTL) ? cached.pageToken : '';
          const pages = Math.ceil(need / 300) + 5;
          const [hist, ovHist] = await Promise.all([
            moomooFetchHistoryPages({
              code, ktype, ext, isDaily, tz, nowOff,
              startNextTime: startNext,
              startPageToken: startTok,
              targetCount: need,
              maxPages: pages,
            }).catch(() => ({ bars: [], nextTime: 0, pageToken: '', hasMore: false })),
            ext === 1 && isUs && startNext > 0
              ? moomooFetchHistoryPages({
                  code, ktype, ext: 2, isDaily, tz, nowOff,
                  startNextTime: startNext,
                  startPageToken: '',
                  targetCount: Math.min(need, 2000),
                  maxPages: Math.min(pages, 8),
                }).catch(() => ({ bars: [], nextTime: 0, pageToken: '', hasMore: false }))
              : Promise.resolve({ bars: [] }),
          ]);
          if (ovHist.bars?.length) base = moomooMergeBars(ovHist.bars, base);
          base = moomooMergeBars(hist.bars, base);
          if (moomooHistCache.size > 60) moomooHistCache.clear();
          moomooHistCache.set(cacheKey, { t: Date.now(), bars: base, nextTime: hist.nextTime, pageToken: hist.pageToken, hasMore: hist.hasMore, name });
        }
        bars = base;
      }
    }

    const last = bars[bars.length - 1];
    const nowSec = Math.floor(Date.now() / 1000);
    const exchange = code.startsWith('HK.') ? 'HKEX · Moomoo' : 'Moomoo';
    const spacingSec = KTYPE_SPACING_SEC[ktype] || (isDaily ? DAY : 60);
    return {
      meta: {
        symbol: code,
        name,
        currency: code.startsWith('HK.') ? 'HKD' : 'USD',
        exchange,
        type: 'EQUITY',
        precision: 2,
        price: last?.close ?? null,
        tzOffset: isDaily ? 0 : nowOff,
        sessionOpen: null,
        provider: 'moomoo',
        calendar: inferCalendar({ exchange, exchangeTimezone: tz, instrumentType: 'EQUITY' }),
        exchangeTimezone: tz,
        sessionScope: inferSessionScope({ instrumentType: 'EQUITY', daily: isDaily, prepost: ext === 1 }),
        adjustments: 'split+dividend',
        lastBarStatus: last ? classifyBarStatus(last.utcTime, spacingSec, nowSec) : null,
        retrievedAt: new Date(nowSec * 1000).toISOString().replace(/\.000Z$/, 'Z'),
      },
      bars,
    };
  }

  async function moomooOlder(symbol, tf = '1D', prepost = false, beforeChartSec, count = 1500) {
    const code = symbol.includes('.') ? symbol.toUpperCase() : `US.${symbol.toUpperCase()}`;
    const ktype = MOOMOO_KTYPE[tf] || 2;
    const isDaily = ktype === 2 || ktype === 3 || ktype === 4;
    const ext = prepost && !isDaily ? 1 : 0;
    const isUs = code.startsWith('US.');
    const tz = code.startsWith('HK.') ? 'Asia/Hong_Kong' : 'America/New_York';
    const nowOff = offsetAt(tz, Math.floor(Date.now() / 1000), code.startsWith('HK.') ? 28800 : -18000);
    const beforeUtc = isDaily ? beforeChartSec : beforeChartSec - offsetAt(tz, beforeChartSec - nowOff, nowOff);
    const targetCount = Math.min(Math.max(count, 370), 5000);
    const maxPages = Math.ceil(targetCount / 300) + 2;
    const startNextTime = Math.floor(beforeUtc) * 1000 - 1000;
    const [hist, ovHist] = await Promise.all([
      moomooFetchHistoryPages({
        code, ktype, ext, isDaily, tz, nowOff,
        startNextTime,
        startPageToken: '',
        targetCount,
        maxPages,
      }),
      ext === 1 && isUs && startNextTime > 0
        ? moomooFetchHistoryPages({
            code, ktype, ext: 2, isDaily, tz, nowOff,
            startNextTime,
            startPageToken: '',
            targetCount: Math.min(targetCount, 1500),
            maxPages: Math.min(maxPages, 6),
          }).catch(() => ({ bars: [] }))
        : Promise.resolve({ bars: [] }),
    ]);
    const merged = ovHist.bars?.length ? moomooMergeBars(ovHist.bars, hist.bars) : hist.bars;
    return {
      bars: merged.filter((b) => b.time < beforeChartSec),
      done: !hist.hasMore,
    };
  }

  return { moomooChart, moomooOlder };
}
