import { parseFeed, buildNameIndex, buildStories, rankStories, CRYPTO } from '../lib/news.mjs';
import { MARKETS, MARKET_ORDER, FX_FALLBACK, usCountries, quoteCapUsd, shapeListings, mergeMarkets } from '../lib/markets.mjs';
import MemoryCache from '../cache/memory-cache.mjs';

export function createNews({
  UA,
  yahooGet,
  getYahooSession,
  yahooQuoteBatch,
  chunks,
  mapLimit,
  loadUniverse,
  quoteCaches,
  marketListings,
  fxRates,
  getUsCountries,
}) {
  const NEWS_FEEDS = [
    { id: 'cnbc-top', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', weight: 1.1 },
    { id: 'cnbc-markets', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', weight: 1.1 },
    { id: 'cnbc-earnings', region: 'us', source: 'CNBC', url: 'https://www.cnbc.com/id/15839135/device/rss/rss.html', weight: 1.1, topic: 'earnings' },
    { id: 'marketwatch', region: 'us', source: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', weight: 1 },
    { id: 'nasdaq', region: 'us', source: 'Nasdaq', url: 'https://www.nasdaq.com/feed/rssoutbound?category=Markets', weight: 0.8 },
    { id: 'investing', region: 'us', source: 'Investing.com', url: 'https://www.investing.com/rss/news.rss', weight: 1 },
    { id: 'investing-stocks', region: 'us', source: 'Investing.com', url: 'https://www.investing.com/rss/news_25.rss', weight: 1 },
    { id: 'seekingalpha', region: 'us', source: 'Seeking Alpha', url: 'https://seekingalpha.com/market_currents.xml', weight: 0.9, tickerCategories: true },
    { id: 'benzinga', region: 'us', source: 'Benzinga', url: 'https://www.benzinga.com/feed', weight: 0.9 },
    { id: 'coindesk', region: 'us', source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', weight: 0.9, topic: 'crypto' },
    { id: 'cointelegraph', region: 'us', source: 'Cointelegraph', url: 'https://cointelegraph.com/rss', weight: 0.8, topic: 'crypto' },
    { id: 'fed', region: 'us', source: 'Federal Reserve', url: 'https://www.federalreserve.gov/feeds/press_all.xml', weight: 1.4, topic: 'economy' },
    // United Kingdom
    { id: 'ft-markets', region: 'gb', source: 'Financial Times', url: 'https://www.ft.com/markets?format=rss', weight: 1.1 },
    { id: 'guardian-business', region: 'gb', source: 'The Guardian', url: 'https://www.theguardian.com/uk/business/rss', weight: 1 },
    { id: 'bbc-business', region: 'gb', source: 'BBC', url: 'https://feeds.bbci.co.uk/news/business/rss.xml', weight: 1 },
    { id: 'cityam', region: 'gb', source: 'City A.M.', url: 'https://www.cityam.com/feed/', weight: 0.9 },
    { id: 'sky-business', region: 'gb', source: 'Sky News', url: 'https://feeds.skynews.com/feeds/rss/business.xml', weight: 0.9 },
    { id: 'thisismoney', region: 'gb', source: 'This is Money', url: 'https://www.thisismoney.co.uk/money/markets/index.rss', weight: 0.8 },
    { id: 'boe', region: 'gb', source: 'Bank of England', url: 'https://www.bankofengland.co.uk/rss/news', weight: 1.2, topic: 'economy' },
    // Europe
    { id: 'ft-europe', region: 'eu', source: 'Financial Times', url: 'https://www.ft.com/europe?format=rss', weight: 1.1 },
    { id: 'cnbc-europe', region: 'eu', source: 'CNBC', url: 'https://www.cnbc.com/id/19794221/device/rss/rss.html', weight: 1.1 },
    { id: 'irishtimes-business', region: 'eu', source: 'The Irish Times', url: 'https://www.irishtimes.com/arc/outboundfeeds/feed-business/?outputType=xml', weight: 0.8 },
    { id: 'euronews-business', region: 'eu', source: 'Euronews', url: 'https://www.euronews.com/rss?level=vertical&name=business', weight: 0.9 },
    { id: 'dw-business', region: 'eu', source: 'DW', url: 'https://rss.dw.com/rdf/rss-en-bus', weight: 0.9 },
    { id: 'ecb', region: 'eu', source: 'European Central Bank', url: 'https://www.ecb.europa.eu/rss/press.html', weight: 1.2, topic: 'economy' },
    // Asia
    { id: 'cnbc-asia', region: 'asia', source: 'CNBC', url: 'https://www.cnbc.com/id/19832390/device/rss/rss.html', weight: 1.1 },
    { id: 'scmp-business', region: 'asia', source: 'SCMP', url: 'https://www.scmp.com/rss/92/feed', weight: 1 },
    { id: 'scmp-markets', region: 'asia', source: 'SCMP', url: 'https://www.scmp.com/rss/12/feed', weight: 1 },
    { id: 'straitstimes-business', region: 'asia', source: 'The Straits Times', url: 'https://www.straitstimes.com/news/business/rss.xml', weight: 0.9 },
    { id: 'japantoday-business', region: 'asia', source: 'Japan Today', url: 'https://japantoday.com/category/business/feed', weight: 0.8 },
    { id: 'boj', region: 'asia', source: 'Bank of Japan', url: 'https://www.boj.or.jp/en/rss/whatsnew.xml', weight: 1, topic: 'economy' },
    // India
    { id: 'et-markets', region: 'in', source: 'The Economic Times', url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', weight: 1 },
    { id: 'mint-markets', region: 'in', source: 'Mint', url: 'https://www.livemint.com/rss/markets', weight: 1 },
    { id: 'bs-markets', region: 'in', source: 'Business Standard', url: 'https://www.business-standard.com/rss/markets-106.rss', weight: 1 },
    // Canada
    { id: 'globe-business', region: 'ca', source: 'The Globe and Mail', url: 'https://www.theglobeandmail.com/arc/outboundfeeds/rss/category/business/', weight: 1 },
    { id: 'cbc-business', region: 'ca', source: 'CBC', url: 'https://www.cbc.ca/webfeed/rss/rss-business', weight: 1 },
    { id: 'boc', region: 'ca', source: 'Bank of Canada', url: 'https://www.bankofcanada.ca/content_type/press-releases/feed/', weight: 1.2, topic: 'economy' },
    // Australia
    { id: 'abc-business', region: 'au', source: 'ABC News', url: 'https://www.abc.net.au/news/feed/51892/rss.xml', weight: 1 },
    { id: 'smh-business', region: 'au', source: 'The Sydney Morning Herald', url: 'https://www.smh.com.au/rss/business.xml', weight: 1 },
    { id: 'rba', region: 'au', source: 'Reserve Bank of Australia', url: 'https://www.rba.gov.au/rss/rss-cb-media-releases.xml', weight: 1.2, topic: 'economy' },
    // Worldwide (in "World", next to every region's feeds)
    { id: 'bloomberg-markets', region: 'world', source: 'Bloomberg', url: 'https://feeds.bloomberg.com/markets/news.rss', weight: 1.2 },
    { id: 'bloomberg-economics', region: 'world', source: 'Bloomberg', url: 'https://feeds.bloomberg.com/economics/news.rss', weight: 1.2, topic: 'economy' },
    { id: 'cnbc-world', region: 'world', source: 'CNBC', url: 'https://www.cnbc.com/id/100727362/device/rss/rss.html', weight: 1.1 },
    { id: 'investing-world', region: 'world', source: 'Investing.com', url: 'https://www.investing.com/rss/news_287.rss', weight: 1 },
    { id: 'investing-economy', region: 'world', source: 'Investing.com', url: 'https://www.investing.com/rss/news_14.rss', weight: 1, topic: 'economy' },
    { id: 'fxstreet', region: 'world', source: 'FXStreet', url: 'https://www.fxstreet.com/rss/news', weight: 0.8 },
  ];

  const NEWS_REGIONS = {
    world: { markets: MARKET_ORDER, trending: 'US' },
    us: { markets: [], trending: 'US' },
    gb: { markets: ['GB'], trending: 'GB' },
    eu: { markets: ['DE', 'FR', 'NL', 'IT', 'ES', 'CH', 'SE'], trending: 'DE' },
    asia: { markets: ['JP', 'HK', 'CN', 'KR', 'TW'], trending: 'HK' },
    in: { markets: ['IN'], trending: 'IN' },
    ca: { markets: ['CA'], trending: 'CA' },
    au: { markets: ['AU'], trending: 'AU' },
  };

  const SUFFIX_REGION = { L: 'gb', DE: 'eu', F: 'eu', PA: 'eu', AS: 'eu', MI: 'eu', MC: 'eu', SW: 'eu', ST: 'eu', T: 'asia', HK: 'asia', SS: 'asia',
    SZ: 'asia', KS: 'asia', KQ: 'asia', TW: 'asia', TWO: 'asia', NS: 'in', BO: 'in', TO: 'ca', V: 'ca', AX: 'au' };
  const symbolRegion = (symbol) => SUFFIX_REGION[/\.([A-Z]+)$/.exec(symbol)?.[1]] || 'us';
  const FEEDS_BY_ID = Object.fromEntries(NEWS_FEEDS.map((f) => [f.id, f]));
  const FEED_TTL = 60 * 1000;
  const feedCache = new Map(); // id -> { t, items, etag, modified, error }

  async function fetchFeed(feed) {
    const hit = feedCache.get(feed.id);
    if (hit && Date.now() - hit.t < FEED_TTL) return hit;
    const headers = { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' };
    if (hit?.etag) headers['If-None-Match'] = hit.etag;
    if (hit?.modified) headers['If-Modified-Since'] = hit.modified;
    try {
      const r = await fetch(feed.url, { headers, signal: AbortSignal.timeout(8000) });
      if (r.status === 304 && hit) { hit.t = Date.now(); delete hit.error; return hit; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const entry = { t: Date.now(), items: parseFeed(await r.text(), feed), etag: r.headers.get('etag'), modified: r.headers.get('last-modified') };
      feedCache.set(feed.id, entry);
      return entry;
    } catch (e) {
      // Keep the last good headlines; try again after FEED_TTL.
      const entry = { items: [], ...hit, t: Date.now(), error: e.message };
      feedCache.set(feed.id, entry);
      return entry;
    }
  }

  /** The company-name matcher for a news region: US companies plus the region's own. Rebuilt every 10 minutes. */
  const nameIndexes = new Map(); // region -> { t, index }
  async function getNameIndex(region = 'us') {
    const hit = nameIndexes.get(region);
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.index;
    let rows = null;
    try { rows = (await loadUniverse('us-stocks')).rows; } catch { /* tag tickers without US company names */ }
    const markets = NEWS_REGIONS[region]?.markets || [];
    const byCode = {};
    await mapLimit(markets, 4, async (code) => { byCode[code] = await marketListings(code); });
    const local = markets.length ? mergeMarkets(byCode, await getUsCountries()) : [];
    const index = rows || local.length ? buildNameIndex(rows || [], { local }) : hit?.index || null;
    nameIndexes.set(region, { t: rows ? Date.now() : Date.now() - 9 * 60 * 1000, index });
    return index;
  }

  async function yahooTrending(country = 'US') {
    try {
      const j = await yahooGet(`/v1/finance/trending/${country}?count=25`, 5 * 60 * 1000);
      return (j.finance?.result?.[0]?.quotes || []).map((q) => q.symbol).filter(Boolean);
    } catch { return []; }
  }

  const cryptoBySymbol = Object.fromEntries(Object.entries(CRYPTO).map(([k, v]) => [v.quote, k]));
  const sessionChange = (q, fx) => {
    if (!q) return { c: null, session: null, m: null };
    const m = quoteCapUsd(q, fx) || null;
    if (q.marketState === 'PRE' && Number.isFinite(q.preMarketChangePercent)) return { c: q.preMarketChangePercent, session: 'pre', m };
    return { c: Number.isFinite(q.regularMarketChangePercent) ? q.regularMarketChangePercent : null, session: null, m };
  };

  // The day's move for each ticker (stocks: Yahoo symbols; crypto: "BTC" etc.), reusing the
  // screener's quotes when they're fresh. Returns { TICKER: { full, c, session, m (market cap in dollars) } }.
  const moveCache = new Map(); // yahoo symbol -> { t, q }
  async function tickerMoves(tickers) {
    const fx = await fxRates();
    const yahoo = (s) => CRYPTO[s]?.quote || s;
    const now = Date.now();
    // A fresh screener quote from any market it has scanned, else a recent one of our own.
    const screened = (s) => { for (const c of quoteCaches.values()) if (now - c.t < 120000 && c.map.has(s)) return c.map.get(s); return null; };
    const fresh = (s) => screened(s) || (now - (moveCache.get(s)?.t || 0) < 60000 && moveCache.get(s).q);
    const missing = [...new Set(tickers.map(yahoo))].filter((s) => !fresh(s));
    await mapLimit(chunks(missing, 150), 2, async (batch) => {
      try { for (const q of await yahooQuoteBatch(batch)) moveCache.set(q.symbol, { t: Date.now(), q }); } catch { /* no move data for these */ }
    });
    const out = {};
    for (const s of tickers) out[s] = { full: CRYPTO[s]?.full || `YAHOO:${s}`, ...sessionChange(fresh(yahoo(s)) || moveCache.get(yahoo(s))?.q, fx) };
    return out;
  }

  async function yahooSymbolNews(symbol) {
    const q = CRYPTO[symbol]?.quote || symbol;
    const params = new URLSearchParams({ q, quotesCount: '0', newsCount: '25', listsCount: '0' });
    const j = await yahooGet(`/v1/finance/search?${params}`, 60000);
    return (j.news || []).filter((n) => n.title && /^https?:\/\//.test(n.link || '') && n.providerPublishTime).map((n) => ({
      title: n.title, link: n.link, t: n.providerPublishTime, source: n.publisher || 'Yahoo Finance', feed: 'yahoo', cats: [],
      tickers: [...new Set([symbol, ...(n.relatedTickers || []).map((s) => cryptoBySymbol[s] || s)])],
    }));
  }

  const newsCache = new MemoryCache({ namespace: 'news', defaultTtlMs: 20000, limit: Infinity }); // region -> { t, body }

  const replayNewsCache = new MemoryCache({ namespace: 'replayNews', defaultTtlMs: 600000, limit: Infinity }); // key -> { t, body }
  async function newsReplay(symbol = '', region = 'us', asOf) {
    const asOfMs = asOf * 1000;
    const endD = new Date(asOfMs + 86400 * 1000).toISOString().slice(0, 10);
    const lookbackDays = symbol ? 21 : 7;
    const startD = new Date(asOfMs - lookbackDays * 86400 * 1000).toISOString().slice(0, 10);
    const hourBucket = Math.floor(asOf / 3600);
    const cacheKey = `${symbol}|${region}|${hourBucket}`;
    const hit = replayNewsCache.get(cacheKey);
    if (hit) return hit.body;

    const cleanSym = symbol ? symbol.replace(/^[A-Z]+:/, '').replace(/^US\./, '') : '';
    const q = cleanSym
      ? `${cleanSym} stock after:${startD} before:${endD}`
      : `(stock market OR wall street OR earnings OR fed) after:${startD} before:${endD}`;
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

    const stories = [];
    try {
      const r = await fetch(rssUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (r.ok) {
        const xml = await r.text();
        const itemRe = /<item>([\s\S]*?)<\/item>/gi;
        const pick = (block, tag) => {
          const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
          if (!m) return '';
          return m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
        };
        let m;
        while ((m = itemRe.exec(xml)) !== null) {
          const b = m[1];
          const title = pick(b, 'title');
          const link = pick(b, 'link');
          const pub = pick(b, 'pubDate');
          const src = pick(b, 'source') || 'Google News';
          const t = pub ? Math.floor(Date.parse(pub) / 1000) : 0;
          // Strict zero look-ahead: only headlines published at or before replay date/time
          if (!title || !t || t > asOf) continue;
          stories.push({
            title,
            link,
            source: src,
            feed: 'google-replay',
            t,
            tickers: cleanSym ? [cleanSym] : [],
            summary: '',
          });
        }
      }
    } catch (e) {
      console.warn('newsReplay fetch error:', e.message);
    }

    const index = await getNameIndex(symbol ? symbolRegion(symbol) : region).catch(() => null);
    const replayFeeds = { ...FEEDS_BY_ID, 'google-replay': { id: 'google-replay', name: 'Google News', weight: 1 } };
    let built = buildStories(stories, { now: asOf, index, feeds: replayFeeds, maxAgeH: 24 * 30 });
    built.sort((a, b) => b.t - a.t);
    const body = {
      updated: Date.now(),
      region: symbol ? null : region,
      symbol: symbol || null,
      simulated: true,
      asOf,
      stories: built.slice(0, 120),
      trending: [],
      quotes: {},
      feeds: { ok: 1, total: 1 },
    };
    replayNewsCache.set(cacheKey, { t: Date.now(), body });
    return body;
  }

  async function news(symbol = '', region = 'us') {
    const hit = !symbol && newsCache.get(region);
    if (hit) return hit.body;
    const feeds = symbol || region === 'world' ? NEWS_FEEDS : NEWS_FEEDS.filter((f) => f.region === region);
    const [entries, index, trendingRaw, own] = await Promise.all([
      Promise.all(feeds.map(fetchFeed)), getNameIndex(symbol ? symbolRegion(symbol) : region),
      symbol ? [] : yahooTrending(NEWS_REGIONS[region].trending), symbol ? yahooSymbolNews(symbol).catch(() => []) : [],
    ]);
    const now = Math.floor(Date.now() / 1000);
    const known = (s) => !!CRYPTO[s] || !!index?.tickers.has(s);
    const trending = trendingRaw.map((s) => cryptoBySymbol[s] || s).filter(known).slice(0, 12);
    const items = [...entries.flatMap((e) => e.items), ...own.map((x) => ({ ...x, tickers: x.tickers.filter((s) => s === symbol || known(s)) }))];
    let stories = buildStories(items, { now, index, feeds: FEEDS_BY_ID, maxAgeH: symbol ? 24 * 7 : 36 });
    if (symbol) stories = stories.filter((s) => s.tickers.includes(symbol));
    stories = stories.slice(0, 400);
    const tickers = [...new Set([...stories.flatMap((s) => s.tickers), ...trending])];
    const quotes = await tickerMoves(tickers);
    const moves = Object.fromEntries(Object.entries(quotes).map(([s, q]) => [s, q.c]));
    const caps = Object.fromEntries(Object.entries(quotes).map(([s, q]) => [s, q.m]));
    stories = rankStories(stories, { now, moves, caps, trending: new Set(trending) });
    if (symbol) stories.sort((a, b) => b.t - a.t);
    stories = stories.slice(0, 200);
    const used = new Set([...stories.flatMap((s) => s.tickers), ...trending]);
    const body = {
      updated: Date.now(),
      region: symbol ? null : region,
      symbol: symbol || null,
      stories,
      trending,
      quotes: Object.fromEntries(Object.entries(quotes).filter(([s]) => used.has(s)).map(([s, { m, ...q }]) => [s, q])),
      feeds: { ok: entries.filter((e) => !e.error).length, total: feeds.length },
    };
    if (!symbol) newsCache.set(region, { t: Date.now(), body });
    return body;
  }

  return { news, newsReplay, NEWS_REGIONS };
}
