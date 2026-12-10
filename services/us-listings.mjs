export function createUsListings({ usCountries, loadUniverse }) {
  let usCo = { t: 0, map: null };
  async function getUsCountries() {
    try {
      const u = await loadUniverse('us-stocks');
      if (usCo.t !== u.t) usCo = { t: u.t, map: usCountries(u.rows) };
    } catch { /* can't tell; keep every listing */ }
    return usCo.map;
  }

  return { getUsCountries };
}
