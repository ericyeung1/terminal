export const YAHOO_STREAM_URL = 'wss://streamer.finance.yahoo.com/?version=2';

/** Decodes the protobuf "PricingData" message Yahoo sends (only the fields we use). */
export function decodePricing(buf) {
  const f = {};
  let i = 0;
  const varint = () => {
    let r = 0n, shift = 0n, b;
    do { b = buf[i++]; r |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80 && i < buf.length);
    return r;
  };
  const zigzag = (v) => Number((v >> 1n) ^ -(v & 1n));
  while (i < buf.length) {
    const key = Number(varint());
    const field = key >>> 3, wire = key & 7;
    if (wire === 0) f[field] = varint();
    else if (wire === 1) { f[field] = buf.readDoubleLE(i); i += 8; }
    else if (wire === 2) { const len = Number(varint()); f[field] = buf.toString('utf8', i, i + len); i += len; }
    else if (wire === 5) { f[field] = buf.readFloatLE(i); i += 4; }
    else break;
  }
  return {
    s: f[1],                                         // symbol
    p: typeof f[2] === 'number' ? Number(f[2].toPrecision(7)) : NaN, // price (sent as float32)
    t: f[3] != null ? zigzag(f[3]) : Date.now(),     // time, ms
    m: f[7] != null ? Number(f[7]) : 0,              // session: 0 pre, 1 regular, 2 post, 3 extended
    v: f[9] != null ? zigzag(f[9]) : undefined,      // day volume
  };
}
