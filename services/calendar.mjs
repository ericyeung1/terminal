import MemoryCache from '../cache/memory-cache.mjs';

const ECON_FIELDS = ['econ_release', 'country_code', 'startdatetime', 'period', 'after_release_actual', 'consensus_estimate', 'prior_release_actual', 'originally_reported_actual'];
const EARN_FIELDS = ['ticker', 'companyshortname', 'startdatetime', 'startdatetimetype', 'epsestimate', 'epsactual', 'epssurprisepct', 'intradaymarketcap'];

export function createCalendar({
  UA,
  yahooCalendar,
  loadUniverse,
  fxRates,
  getUsCountries,
  mapLimit,
  MARKETS,
  MARKET_ORDER,
  onExchanges,
  shapeIntlEarnings,
  mergeMarkets,
  shapeEcon,
  shapeEarnings,
  parseFomc,
}) {
  async function fomcDecisions() {
    const r = await yahooCalendar('economic_event', ['econ_release', 'country_code', 'startdatetime', 'period', 'after_release_actual', 'consensus_estimate', 'prior_release_actual', 'originally_reported_actual'], [{ operator: 'eq', operands: ['econ_release', 'fomc_decision'] }], 'startdatetime', 'ASC');
    return r.map(parseFomc);
  }

  async function econReleases(range) {
    const rows = [];
    for (let offset = 0; offset < 1500; offset += 250) {
      const page = await yahooCalendar('economic_event', ECON_FIELDS, range, 'startdatetime', 'ASC', offset);
      rows.push(...page);
      if (page.length < 250) break;
    }
    return rows;
  }

  let intlEarnCache = { t: 0, rows: [], byCode: {} };
  async function intlEarnings(range) {
    if (Date.now() - intlEarnCache.t < 15 * 60 * 1000) return intlEarnCache.rows;
    const [fx, us] = await Promise.all([fxRates(), getUsCountries()]);
    const byCode = {};
    let ok = 0;
    await mapLimit(MARKET_ORDER, 4, async (code) => {
      try {
        const rows = await yahooCalendar('sp_earnings', EARN_FIELDS, [...range, onExchanges(MARKETS[code].ex)], 'intradaymarketcap', 'DESC');
        byCode[code] = shapeIntlEarnings(rows, code, { fx, us });
        ok++;
      } catch { byCode[code] = intlEarnCache.byCode[code] || []; }
    });
    const rows = mergeMarkets(byCode, us).map(({ k, ...r }) => r);
    intlEarnCache = { t: ok ? Date.now() : Date.now() - 14 * 60 * 1000, rows, byCode };
    return rows;
  }

  async function tvEconReplay(fromDay, toDay) {
    const url = `https://economic-calendar.tradingview.com/events?from=${fromDay}T00:00:00.000Z&to=${toDay}T23:59:59.000Z&countries=US,CA,EU,GB,JP,CN,AU,DE,FR`;
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Origin: 'https://www.tradingview.com',
          Referer: 'https://www.tradingview.com/',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) return [];
      const j = await r.json();
      return (j.result || []).map((ev) => ({
        t: Math.floor(Date.parse(ev.date) / 1000),
        c: String(ev.country || 'US').toUpperCase(),
        name: String(ev.title || '').trim(),
        period: String(ev.period || '').trim(),
        actual: typeof ev.actual === 'number' ? ev.actual : null,
        forecast: typeof ev.forecast === 'number' ? ev.forecast : null,
        prior: typeof ev.previous === 'number' ? ev.previous : null,
        tier: ev.importance === 1 ? 3 : (ev.importance === 0 ? 2 : 1),
      })).filter((e) => Number.isFinite(e.t) && e.name);
    } catch (e) {
      console.warn('tvEconReplay error:', e.message);
      return [];
    }
  }

  let calendarCache = null;
  const replayCalendarCache = new MemoryCache({ namespace: 'replayCalendar', defaultTtlMs: 600000, limit: Infinity });

  async function calendar(asOf = 0) {
    const isReplay = asOf > 0;
    const nowMs = isReplay ? asOf * 1000 : Date.now();
    const cacheKey = isReplay ? Math.floor(asOf / 3600) : null;
    if (!isReplay && calendarCache && Date.now() - calendarCache.t < 60000) return calendarCache.body;
    if (isReplay) {
      const hit = replayCalendarCache.get(cacheKey);
      if (hit) return hit.body;
    }
    const day = (d) => new Date(nowMs + d * 86400e3).toISOString().slice(0, 10);
    const range = [{ operator: 'gte', operands: ['startdatetime', day(-2)] }, { operator: 'lte', operands: ['startdatetime', day(9)] }];
    const [econ, earn, fomc, list, intl] = await Promise.allSettled([
      econReleases(range),
      yahooCalendar('sp_earnings', EARN_FIELDS, [...range, { operator: 'eq', operands: ['region', 'us'] }], 'intradaymarketcap', 'DESC'),
      fomcDecisions(),
      loadUniverse('us-stocks'),
      intlEarnings(range),
    ]);
    if (econ.status === 'rejected' && earn.status === 'rejected') throw Object.assign(new Error(`Couldn't load the calendar: ${econ.reason?.message}`), { status: 502 });
    const from = nowMs / 1000 - 2 * 86400, to = nowMs / 1000 + 9 * 86400;
    const listed = list.status === 'fulfilled' ? new Set(list.value.rows.map((r) => r.s)) : null;
    const fed = (fomc.value || []).filter((e) => e.t >= from && e.t <= to).map((e) => ({ ...e, c: 'US' }));
    const yahooFed = (e) => fomc.value?.length && e.c === 'US' && /fomc|fed funds/i.test(e.name);
    let econRows = [...(econ.value ? shapeEcon(econ.value).filter((e) => !yahooFed(e)) : []), ...fed].sort((a, b) => a.t - b.t);
    if (isReplay && econRows.length < 3) {
      const tvRows = await tvEconReplay(day(-2), day(9));
      if (tvRows.length) econRows = [...tvRows, ...fed].sort((a, b) => a.t - b.t);
    }
    let earnRows = [
      ...(earn.value ? shapeEarnings(earn.value, listed, { minCap: 1e9 }).slice(0, 250).map((e) => ({ ...e, c: 'US' })) : []),
      ...(intl.value || []),
    ].sort((a, b) => a.t - b.t || (b.m || 0) - (a.m || 0));

    if (isReplay) {
      econRows = econRows.map((e) => e.t > asOf ? { ...e, actual: null, act: null, revised: null, rev: null } : e);
      earnRows = earnRows.map((e) => e.t > asOf ? { ...e, actual: null, act: null, epsActual: null, surprise: null, surp: null, pct: null } : e);
    }

    const body = {
      updated: Date.now(),
      simulated: isReplay,
      asOf: isReplay ? asOf : undefined,
      econ: econRows,
      earnings: earnRows,
    };
    if (isReplay) replayCalendarCache.set(cacheKey, { t: Date.now(), body });
    else calendarCache = { t: Date.now(), body };
    return body;
  }

  return { calendar };
}
