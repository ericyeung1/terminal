const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];

const QUOTE_FIELDS = [
  'shortName', 'regularMarketPrice', 'regularMarketChangePercent', 'regularMarketVolume', 'regularMarketOpen',
  'regularMarketPreviousClose', 'averageDailyVolume10Day', 'averageDailyVolume3Month', 'marketCap', 'fiftyDayAverage',
  'twoHundredDayAverage', 'fiftyTwoWeekHigh', 'fiftyTwoWeekLow', 'fiftyTwoWeekChangePercent', 'trailingPE',
  'earningsTimestamp', 'earningsTimestampStart', 'averageAnalystRating', 'preMarketChangePercent', 'postMarketChangePercent', 'marketState',
].join(',');

// Yahoo's quote endpoint needs a session cookie and a "crumb" token, fetched the way a browser does.
let yahooSession = null;
export async function getYahooSession(force = false) {
  if (!force && yahooSession && Date.now() - yahooSession.t < 6 * 3600 * 1000) return yahooSession;
  const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('No Yahoo session');
  const c = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(10000),
  });
  const crumb = (await c.text()).trim();
  if (!c.ok || !crumb || crumb.length > 40 || /[<{\s]/.test(crumb)) throw new Error('No Yahoo crumb');
  yahooSession = { cookie, crumb, t: Date.now() };
  return yahooSession;
}

export async function yahooQuoteBatch(symbols, retry = true) {
  const sess = await getYahooSession();
  const q = new URLSearchParams({ symbols: symbols.join(','), fields: QUOTE_FIELDS, crumb: sess.crumb });
  const r = await fetch(`https://query1.finance.yahoo.com/v7/finance/quote?${q}`, {
    headers: { 'User-Agent': UA, Cookie: sess.cookie }, signal: AbortSignal.timeout(15000),
  });
  if ((r.status === 401 || r.status === 403) && retry) { await getYahooSession(true); return yahooQuoteBatch(symbols, false); }
  if (!r.ok) throw new Error(`Yahoo quotes HTTP ${r.status}`);
  return (await r.json()).quoteResponse?.result || [];
}

export const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
export async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
