import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { computeBarsDigest, aggregate4hBars } from '../lib/eco-bars-export.mjs';
import { getEcoSsoMode, getOwnerSub, verifyEcoSessionToken } from '../lib/eco-sso.mjs';
import { fetchSignalsOverlay, resolveRequestId } from '../lib/eco-stratlab-client.mjs';
import { EcoAlertEngine } from '../lib/eco-alert-engine.mjs';
import { PaperBrokerAdapter } from '../lib/eco-paper-oms.mjs';
import { timingSafeEqualStr } from '../http/security.ts';

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function sendEcoJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendEcoError(res, status, code, message, requestId, extraHeaders = {}) {
  return sendEcoJson(res, status, { error: { code, message, request_id: requestId } }, extraHeaders);
}

export function getShellOrigin(env = process.env) {
  const raw = String(env.ECOSYSTEM_SHELL_URL || '').trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function mapInstrumentToYahoo(instrumentId) {
  const raw = String(instrumentId || '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts[0] === 'crypto' && parts.length >= 3) {
    const sym = parts[2].toUpperCase();
    if (sym.endsWith('USDT')) return `${sym.slice(0, -4)}-USD`;
    if (sym.endsWith('USD') && !sym.includes('-')) return `${sym.slice(0, -3)}-USD`;
    return sym;
  }
  return parts[parts.length - 1];
}

function mapIntervalToTf(interval) {
  switch (String(interval || '').trim()) {
    case '1d': return { tf: '1D', agg4h: false };
    case '1h': return { tf: '1h', agg4h: false };
    case '4h': return { tf: '1h', agg4h: true };
    case '15m': return { tf: '15m', agg4h: false };
    case '5m': return { tf: '5m', agg4h: false };
    case '1m': return { tf: '1m', agg4h: false };
    default: return null;
  }
}

export function createEcosystemRoutes({ yahooChart }) {
  let alertEngine = null;
  let paperOms = null;

  function getDataDir() {
    return String(process.env.WICKLINE_DATA_DIR || path.join(os.homedir(), '.wickline')).trim();
  }

  function getAlerts() {
    if (!alertEngine) {
      alertEngine = new EcoAlertEngine(path.join(getDataDir(), 'eco-alerts.sqlite'));
    }
    return alertEngine;
  }

  function getPaper() {
    if (!paperOms) {
      paperOms = new PaperBrokerAdapter(path.join(getDataDir(), 'eco-paper.sqlite'));
    }
    return paperOms;
  }

  async function handleEcoSummary(_url, req, res) {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    const shellOrigin = getShellOrigin();
    const corsHeaders = { Vary: 'Origin' };
    if (shellOrigin && req.headers.origin === shellOrigin) {
      corsHeaders['Access-Control-Allow-Origin'] = shellOrigin;
      corsHeaders['Access-Control-Allow-Credentials'] = 'true';
    }

    if (process.env.ECO_SUMMARY !== '1') {
      return sendEcoError(res, 404, 'not_found', 'ECO_SUMMARY is disabled.', requestId, corsHeaders);
    }

    const cookies = parseCookies(req.headers.cookie);
    if (!cookies.eco_session) {
      return sendEcoError(res, 401, 'unauthorized', 'Missing eco_session cookie.', requestId, corsHeaders);
    }
    const verified = verifyEcoSessionToken(cookies.eco_session, { audience: 'terminal' });
    if (!verified.ok) {
      return sendEcoError(res, 401, 'unauthorized', `Invalid eco_session (${verified.reason}).`, requestId, corsHeaders);
    }

    let activeAlerts = 0;
    let triggeredAlerts24h = 0;
    let openPaperPositions = 0;
    try {
      const ownerSub = getOwnerSub(process.env);
      const a = getAlerts();
      activeAlerts = Number(a.db.prepare('SELECT COUNT(*) as c FROM alert_rules WHERE owner_sub = ? AND enabled = 1').get(ownerSub)?.c ?? 0);
      const since = new Date(Date.now() - 86_400_000).toISOString();
      triggeredAlerts24h = Number(a.db.prepare('SELECT COUNT(*) as c FROM alert_ledger WHERE owner_sub = ? AND created_at >= ?').get(ownerSub, since)?.c ?? 0);
      const p = getPaper();
      openPaperPositions = Number(p.db.prepare("SELECT COUNT(*) as c FROM paper_orders WHERE owner_sub = ? AND status = 'OPEN'").get(ownerSub)?.c ?? 0);
    } catch {
      // keep safe zero defaults
    }

    return sendEcoJson(
      res,
      200,
      {
        service: 'terminal',
        generatedAt: new Date().toISOString(),
        watchlist: [],
        activeAlerts,
        triggeredAlerts24h,
        openPaperPositions,
        paperDayPnl: 0,
        paperCurrency: 'USD',
      },
      corsHeaders,
    );
  }

  async function handleExportBars(url, req, res) {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    if (process.env.ECO_EXPORT_BARS !== '1') {
      return sendEcoError(res, 404, 'not_found', 'ECO_EXPORT_BARS is disabled.', requestId);
    }

    const configuredToken = String(process.env.TERMINAL_API_TOKEN || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!configuredToken || !bearer || !timingSafeEqualStr(bearer, configuredToken)) {
      return sendEcoError(res, 401, 'unauthorized', 'Invalid or missing service bearer token.', requestId);
    }

    const scopes = String(process.env.TERMINAL_SERVICE_SCOPES || 'bars.export,smart-money.snapshot.read')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!scopes.includes('bars.export')) {
      return sendEcoError(res, 403, 'forbidden_scope', 'Missing required scope bars.export.', requestId);
    }

    const instrumentId = String(url.searchParams.get('instrumentId') || '').trim();
    const interval = String(url.searchParams.get('interval') || '').trim();
    const from = String(url.searchParams.get('from') || '').trim();
    const to = String(url.searchParams.get('to') || '').trim();
    const adjustments = String(url.searchParams.get('adjustments') || 'split').trim();

    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    const tfCfg = mapIntervalToTf(interval);
    if (!instrumentId || !tfCfg || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
      return sendEcoError(res, 422, 'validation_failed', 'Valid instrumentId, interval, from, and to are required.', requestId);
    }

    const symbol = mapInstrumentToYahoo(instrumentId);
    const chart = await yahooChart(symbol, tfCfg.tf, false, false);
    const rawBars = Array.isArray(chart?.bars) ? chart.bars : [];
    const stepSec = interval === '1d' ? 86400 : interval === '1h' || interval === '4h' ? 3600 : interval === '15m' ? 900 : interval === '5m' ? 300 : 60;

    let bars = rawBars
      .map((b) => {
        const utcSec = Number.isFinite(b.utcTime) ? b.utcTime : b.time;
        const openMs = utcSec * 1000;
        const closeMs = (utcSec + stepSec) * 1000;
        return {
          openTime: new Date(openMs).toISOString(),
          closeTime: new Date(closeMs).toISOString(),
          open: Number(b.open),
          high: Number(b.high),
          low: Number(b.low),
          close: Number(b.close),
          volume: Number(b.volume ?? 0),
          status: 'final',
        };
      })
      .filter((b) => {
        const t = Date.parse(b.openTime);
        return t >= fromMs && t <= toMs;
      });

    if (tfCfg.agg4h) {
      bars = aggregate4hBars(bars);
    }

    const contentDigest = computeBarsDigest(bars);
    return sendEcoJson(res, 200, {
      schemaVersion: 1,
      instrumentId,
      interval,
      adjustments,
      from,
      to,
      provenanceClass: 'REAL',
      provider: 'yahoo',
      generatedAt: new Date().toISOString(),
      contentDigest,
      bars,
    });
  }

  async function handleSignalsOverlay(url, req, res) {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    if (process.env.ECO_SIGNALS_OVERLAY !== '1') {
      return sendEcoError(res, 404, 'not_found', 'ECO_SIGNALS_OVERLAY is disabled.', requestId);
    }
    const result = await fetchSignalsOverlay(
      {
        instrumentId: url.searchParams.get('instrumentId') || '',
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        strategyId: url.searchParams.get('strategyId') || undefined,
        backtestId: url.searchParams.get('backtestId') || undefined,
      },
      { requestId },
    );
    if (!result.ok) {
      return sendEcoError(res, result.status || 502, result.code || 'upstream_error', result.message || 'Upstream error', requestId);
    }
    return sendEcoJson(res, 200, result.data);
  }

  return {
    handleEcoSummary,
    handleExportBars,
    handleSignalsOverlay,
    getEcoSsoMode,
  };
}
