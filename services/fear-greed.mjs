export function createFearAndGreed({ UA }) {
  let fearGreedCache = null;

  function fgRatingOf(score) {
    if (score <= 24) return 'extreme-fear';
    if (score <= 44) return 'fear';
    if (score <= 55) return 'neutral';
    if (score <= 75) return 'greed';
    return 'extreme-greed';
  }

  async function fetchFearAndGreed() {
    if (fearGreedCache && Date.now() - fearGreedCache.t < 10 * 60 * 1000) return fearGreedCache.data;

    const cnnUrls = [
      'https://production.dataviz.cnn.io/index/fearandgreed/graphdata/2020-01-01',
      'https://production.dataviz.cnn.io/index/fearandgreed/graphdata',
    ];

    for (const url of cnnUrls) {
      try {
        const r = await fetch(url, {
          headers: {
            'User-Agent': UA,
            'Accept': 'application/json',
            'Referer': 'https://www.cnn.com/markets/fear-and-greed',
          },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) continue;
        const json = await r.json();
        const fg = json.fear_and_greed || {};
        const hist = json.fear_and_greed_historical?.data || [];

        const points = hist
          .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
          .map((p) => {
            const score = Math.round(p.y * 10) / 10;
            return {
              t: Math.floor(p.x / 1000),
              score,
              rating: p.rating ? String(p.rating).toLowerCase().replace(/\s+/g, '-') : fgRatingOf(score),
            };
          })
          .sort((a, b) => a.t - b.t);

        const latestScore = fg.score != null ? Math.round(fg.score * 10) / 10 : (points.length ? points[points.length - 1].score : 50);
        const latestRating = fg.rating ? String(fg.rating).toLowerCase().replace(/\s+/g, '-') : fgRatingOf(latestScore);

        const data = {
          score: latestScore,
          rating: latestRating,
          timestamp: fg.timestamp ? Math.floor(new Date(fg.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000),
          previousClose: fg.previous_close != null ? Math.round(fg.previous_close * 10) / 10 : null,
          previous1Week: fg.previous_1_week != null ? Math.round(fg.previous_1_week * 10) / 10 : null,
          previous1Month: fg.previous_1_month != null ? Math.round(fg.previous_1_month * 10) / 10 : null,
          previous1Year: fg.previous_1_year != null ? Math.round(fg.previous_1_year * 10) / 10 : null,
          historical: points,
        };
        fearGreedCache = { t: Date.now(), data };
        return data;
      } catch {}
    }

    try {
      const r = await fetch('https://raw.githubusercontent.com/whit3rabbit/fear-greed-data/main/fear-greed.csv', {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(12000),
      });
      if (r.ok) {
        const csv = await r.text();
        const lines = csv.trim().split(/\r?\n/).slice(1);
        const points = [];
        for (const line of lines) {
          const [dateStr, scoreStr, ratingStr] = line.split(',');
          const score = parseFloat(scoreStr);
          if (!dateStr || isNaN(score)) continue;
          const t = Math.floor(Date.parse(`${dateStr}T16:00:00Z`) / 1000);
          const rating = ratingStr ? ratingStr.trim().toLowerCase().replace(/\s+/g, '-') : fgRatingOf(score);
          points.push({ t, score: Math.round(score * 10) / 10, rating });
        }
        points.sort((a, b) => a.t - b.t);
        if (points.length) {
          const last = points[points.length - 1];
          const data = {
            score: last.score,
            rating: last.rating,
            timestamp: last.t,
            previousClose: points.length > 1 ? points[points.length - 2].score : null,
            previous1Week: points.length > 5 ? points[points.length - 6].score : null,
            previous1Month: points.length > 21 ? points[points.length - 22].score : null,
            previous1Year: points.length > 250 ? points[points.length - 251].score : null,
            historical: points,
          };
          fearGreedCache = { t: Date.now(), data };
          return data;
        }
      }
    } catch {}

    if (fearGreedCache) return fearGreedCache.data;
    throw new Error('Could not fetch Fear and Greed Index');
  }

  return { fetchFearAndGreed };
}
