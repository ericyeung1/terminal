// Stage 2 foundation module: namespaced cache keys.
export function cacheKey(...parts) {
  return parts
    .map((part) => String(part ?? ''))
    .map((part) => part.replace(/\s+/g, '_'))
    .join(':');
}

export const keys = {
  yahooChart: (symbol, tf, prepost) => cacheKey('yahoo', 'chart', symbol, tf, prepost),
  yahooQuotes: (symbols) => cacheKey('yahoo', 'quotes', symbols),
  screener: (market) => cacheKey('screener', market),
  screenerReplay: (market, asOf) => cacheKey('screener-replay', market, asOf),
  news: (symbol, region) => cacheKey('news', symbol, region),
  newsReplay: (symbol, region, asOf) => cacheKey('news-replay', symbol, region, asOf),
  calendar: (asOf) => cacheKey('calendar', asOf),
  moomooHistory: (code, ktype, ext) => cacheKey('moomoo', 'history', code, ktype, ext),
};
