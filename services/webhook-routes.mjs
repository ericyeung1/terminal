// SSRF-hardened outbound webhook relay for Wickline price/strategy/indicator alerts.
// Supports Discord, Slack, Telegram, and generic HTTPS JSON webhooks.

import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_BODY_BYTES = 8 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 15;

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIp(addr) {
  const ip = String(addr || '').trim().toLowerCase();
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // fe80::/10
    if (ip.startsWith('ff')) return true; // multicast
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIpv4(mapped[1]);
    const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    return false;
  }
  return true;
}

/**
 * Validates that a user-supplied webhook URL is strict HTTPS and resolves only to public IPs.
 */
export async function validateWebhookUrl(rawUrl, { lookup = dns.lookup } = {}) {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.length > 1024) return { ok: false, error: 'Enter a valid HTTPS webhook URL.' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'Malformed webhook URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    return { ok: false, error: 'Private or local webhook hosts are not allowed.' };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { ok: false, error: 'Private IP webhook destinations are not allowed.' };
    return { ok: true, url: parsed };
  }
  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    return { ok: false, error: 'Could not resolve webhook host.' };
  }
  if (!Array.isArray(records) || !records.length) {
    return { ok: false, error: 'Webhook host resolved no IP addresses.' };
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      return { ok: false, error: 'Webhook host resolves to a restricted network address.' };
    }
  }
  return { ok: true, url: parsed };
}

/** Shapes the outbound JSON payload for Discord, Slack, Telegram, or generic JSON endpoints. */
export function buildWebhookPayload(parsedUrl, alert = {}) {
  const host = parsedUrl.hostname.toLowerCase();
  const title = String(alert.title || 'Wickline Alert').slice(0, 140);
  const text = String(alert.text || '').slice(0, 600);
  const symbol = String(alert.symbol || '').slice(0, 40);
  const condition = String(alert.condition || '').slice(0, 60);
  const price = Number.isFinite(Number(alert.price)) ? Number(alert.price) : null;
  const line = [title, text].filter(Boolean).join(' — ');

  if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) {
    return {
      content: line,
      embeds: [{
        title,
        description: text || `${symbol} ${condition}`,
        color: /short|down|overbought/i.test(condition) ? 0xec5246 : 0x2ebd85,
        timestamp: new Date().toISOString(),
      }],
    };
  }
  if (host === 'hooks.slack.com') {
    return { text: `*${title}*${text ? `\n${text}` : ''}` };
  }
  if (host === 'api.telegram.org') {
    return { text: line };
  }
  return {
    event: 'wickline.alert',
    title,
    text,
    symbol,
    condition,
    price,
    timestamp: new Date().toISOString(),
  };
}

async function readLimitedJson(req, limit = MAX_BODY_BYTES) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

export function createWebhookRoutes({ sendJson, fetchImpl = fetch, lookup = dns.lookup }) {
  const rateBuckets = new Map();

  function checkRateLimit(req) {
    const ip = String(req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const arr = (rateBuckets.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (arr.length >= RATE_MAX_REQ) return false;
    arr.push(now);
    rateBuckets.set(ip, arr);
    return true;
  }

  async function handleWebhook(_url, req, res) {
    if (!checkRateLimit(req)) {
      return sendJson(res, 429, { ok: false, error: 'Too many webhook requests. Wait a minute and retry.' });
    }
    let body;
    try {
      body = await readLimitedJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
    const check = await validateWebhookUrl(body.url, { lookup });
    if (!check.ok) {
      return sendJson(res, 400, { ok: false, error: check.error });
    }
    const payload = buildWebhookPayload(check.url, body.alert || body);
    try {
      const r = await fetchImpl(check.url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Wickline-Alerts/1.0' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (r.status >= 300 && r.status < 400) {
        return sendJson(res, 400, { ok: false, error: 'Webhook redirects are not allowed.' });
      }
      if (!r.ok) {
        return sendJson(res, 502, { ok: false, status: r.status, error: `Webhook returned HTTP ${r.status}` });
      }
      return sendJson(res, 200, { ok: true, status: r.status });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e?.name === 'TimeoutError' ? 'Webhook timed out' : 'Webhook delivery failed' });
    }
  }

  return { handleWebhook };
}
