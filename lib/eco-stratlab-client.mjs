import crypto from 'node:crypto';
import { getOwnerSub } from './eco-sso.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function resolveRequestId(inbound) {
  if (typeof inbound === 'string' && UUID_RE.test(inbound.trim())) {
    return inbound.trim();
  }
  return crypto.randomUUID();
}

export async function fetchSignalsOverlay(params, opts = {}) {
  const baseUrl = String(opts.baseUrl ?? process.env.STRATLAB_BASE_URL ?? '').replace(/\/+$/, '');
  const serviceKey = String(opts.serviceKey ?? process.env.STRATLAB_SERVICE_KEY ?? '').trim();
  if (!baseUrl || !serviceKey) {
    return { ok: false, status: 503, code: 'upstream_unavailable', message: 'StratLab-Pro not configured' };
  }

  const qs = new URLSearchParams({
    instrumentId: String(params.instrumentId || ''),
    from: String(params.from || ''),
    to: String(params.to || ''),
  });
  if (params.strategyId) qs.set('strategyId', String(params.strategyId));
  if (params.backtestId) qs.set('backtestId', String(params.backtestId));

  const requestId = resolveRequestId(opts.requestId);
  const ownerSub = getOwnerSub(opts.env || process.env);
  const timeoutMs = Number(opts.timeoutMs || 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/api/signals/overlay?${qs.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        'X-Request-Id': requestId,
        'X-App-User-Id': ownerSub,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, status: 502, code: 'malformed_body', message: 'Malformed JSON from StratLab-Pro' };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: body?.error?.code || 'upstream_error',
        message: body?.error?.message || `HTTP ${res.status}`,
      };
    }
    if (!body || !Array.isArray(body.signals)) {
      return { ok: false, status: 502, code: 'malformed_body', message: 'Missing signals array' };
    }
    return { ok: true, status: 200, data: body };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: isAbort ? 504 : 503,
      code: isAbort ? 'upstream_timeout' : 'upstream_unavailable',
      message: err?.message || 'StratLab-Pro unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}
