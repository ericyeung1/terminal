export function createMoomooRest({ moomooOAuth }) {
  async function moomooRestGetRaw(pathAndQuery, retries = 3) {
    const token = await moomooOAuth.getValidAccessToken();
    if (!token) throw Object.assign(new Error('Moomoo OAuth not connected'), { status: 401 });
    for (let attempt = 0; attempt <= retries; attempt++) {
      const r = await fetch(`https://webapi.moomoo.com${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      const json = await r.json().catch(() => null);
      const rateLimited = r.status === 429 || json?.ret_code === -11;
      if (rateLimited && attempt < retries) {
        const retryAfter = Number(r.headers.get('retry-after')) || 1.2;
        await new Promise((res) => setTimeout(res, Math.min(retryAfter * 1000, 4000)));
        continue;
      }
      if (!r.ok || !json || (json.ret_code !== undefined && json.ret_code !== 0)) {
        throw Object.assign(new Error(json?.ret_msg || json?.message || `Moomoo HTTP ${r.status}`), {
          status: r.status === 401 ? 401 : (rateLimited ? 429 : 502),
          retCode: json?.ret_code,
        });
      }
      return json;
    }
  }

  async function moomooRestGet(pathAndQuery) {
    const json = await moomooRestGetRaw(pathAndQuery);
    return json.data || json;
  }

  async function moomooSearch(q) {
    const data = await moomooRestGet(`/api/v1.0/quote/search-quote?keyword=${encodeURIComponent(q)}&page_size=15`);
    return (data.items || []).map((x) => ({
      symbol: x.code,
      name: x.name || x.code,
      exchange: x.market || 'US',
      type: x.sec_type || 'Stock',
    }));
  }

  return { moomooRestGetRaw, moomooRestGet, moomooSearch };
}
