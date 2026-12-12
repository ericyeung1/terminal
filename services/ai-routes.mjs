// Ask AI routes (Stage T03: Literoute gateway transport, incremental SSE streaming,
// client-disconnect abort, and retired provider-key editing).
// API keys stay strictly on the server; responses and logs never contain key material or prompt text.
import { randomUUID, createHash } from 'node:crypto';
import { getAvailableProviders, streamChatWithProvider, chatWithProvider } from '../lib/ai-assistant.mjs';
import { parseCookies, SESSION_COOKIE_NAME } from '../http/security.ts';

const MAX_BODY_BYTES = 256 * 1024;

const KEY_MIGRATION_RESPONSE = {
  error: 'Direct provider key editing in Terminal has been retired. Configure LITEROUTE_BASE_URL and LITEROUTE_API_KEY on the server instead.',
  code: 'ai_key_management_migrated',
  migration: {
    owner: 'literoute',
    docs: 'docs/MIGRATION_PLAN.md#t03',
    action: 'Manage upstream model provider keys in Literoute and supply a scoped Terminal service key via server environment variables.',
  },
};

function send(res, status, body, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body ?? {}));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Request body too large.');
        err.status = 413;
        err.code = 'payload_too_large';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        const err = new Error('Request body must be valid JSON.');
        err.status = 400;
        err.code = 'invalid_json';
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// Only accept the app's own origin; strict mode also rejects requests with no Origin header.
function sameOrigin(req, strict = false) {
  const origin = req.headers.origin;
  if (!origin) return !strict;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// Derive stable, opaque user attribution strictly from server-verified auth state (never from browser headers/body).
function deriveBackendUserAttribution(req) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return 'service:bearer';
  }
  const cookies = parseCookies(req.headers.cookie);
  const rawSess = cookies[SESSION_COOKIE_NAME];
  if (rawSess) {
    const digest = createHash('sha256').update(rawSess).digest('hex').slice(0, 12);
    return `session:${digest}`;
  }
  return 'local:anonymous';
}

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * @param {Object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {typeof chatWithProvider} [options.chat]
 * @param {typeof streamChatWithProvider} [options.streamChat]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ info?: (event: string, data?: Record<string, unknown>) => void, warn?: (event: string, data?: Record<string, unknown>) => void } | null} [options.logger]
 * @param {((res: unknown, status: number, body: unknown) => void) | null} [options.sendJson]
 */
export function createAiRoutes({
  env = process.env,
  chat = chatWithProvider,
  streamChat = streamChatWithProvider,
  fetchImpl = fetch,
  logger = null,
  sendJson = null,
} = {}) {
  const sendResp = (res, status, body, extraHeaders = {}) => {
    if (sendJson && Object.keys(extraHeaders).length === 0) return sendJson(res, status, body);
    if (res.headersSent) return;
    const privateOrigin = res._privateOrigin;
    const cors = privateOrigin ? { 'Access-Control-Allow-Origin': privateOrigin, Vary: 'Origin' } : {};
    return send(res, status, body, { ...cors, ...extraHeaders });
  };

  return async function handleAi(url, req, res) {
    if (url.pathname === '/api/ai/key') {
      if (req.method !== 'PUT' && req.method !== 'DELETE') {
        sendResp(res, 405, { error: 'Use PUT or DELETE.' }, { Allow: 'PUT, DELETE, OPTIONS' });
        return true;
      }
      sendResp(res, 410, KEY_MIGRATION_RESPONSE);
      return true;
    }

    if (url.pathname === '/api/ai/providers' && req.method === 'GET') {
      sendResp(res, 200, { ...getAvailableProviders(env), keys: {} });
      return true;
    }

    if (url.pathname === '/api/ai/chat') {
      if (req.method !== 'POST') {
        sendResp(res, 405, { error: 'Use POST.' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      if (!sameOrigin(req)) {
        sendResp(res, 403, { error: 'Cross-origin requests are not allowed.', code: 'forbidden_origin' });
        return true;
      }

      const requestId = String(req._requestId || req.headers['x-request-id'] || '').trim().slice(0, 64) || randomUUID();
      const userAttribution = deriveBackendUserAttribution(req);

      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendResp(res, e.status || 400, { error: e.message || 'Invalid JSON body.', code: e.code || 'invalid_json', requestId });
        return true;
      }

      const wantsStream = body?.stream === true || String(req.headers.accept || '').toLowerCase().includes('text/event-stream');
      const abortController = new AbortController();
      let clientDisconnected = false;

      const onClientAbort = () => {
        if (res.writableEnded) return;
        clientDisconnected = true;
        if (!abortController.signal.aborted) abortController.abort();
      };
      req.on('aborted', onClientAbort);
      res.on('close', onClientAbort);

      const cleanupListeners = () => {
        req.off('aborted', onClientAbort);
        res.off('close', onClientAbort);
      };

      if (wantsStream) {
        let sseStarted = false;
        const startSseIfNeeded = () => {
          if (sseStarted || res.headersSent || res.writableEnded) return;
          sseStarted = true;
          const privateOrigin = res._privateOrigin;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Request-Id': requestId,
            ...(privateOrigin ? { 'Access-Control-Allow-Origin': privateOrigin, Vary: 'Origin' } : {}),
          });
          res.flushHeaders?.();
        };

        try {
          const result = await streamChat(body, {
            env,
            fetchImpl,
            signal: abortController.signal,
            requestId,
            userAttribution,
            onMeta(meta) {
              startSseIfNeeded();
              writeSseEvent(res, 'meta', meta);
            },
            onDelta(delta) {
              startSseIfNeeded();
              writeSseEvent(res, 'delta', { delta });
            },
            onToolCallDelta(chunk) {
              startSseIfNeeded();
              writeSseEvent(res, 'tool_call', chunk);
            },
          });

          startSseIfNeeded();
          writeSseEvent(res, 'done', {
            reply: result.reply,
            provider: result.provider,
            model: result.model,
            selectedModel: result.selectedModel,
            requestId: result.requestId,
            upstreamRequestId: result.upstreamRequestId,
            usage: result.usage,
            toolCalls: result.toolCalls,
          });
          if (!res.writableEnded) res.end();

          logger?.info('ai_chat_completed', {
            requestId,
            upstreamRequestId: result.upstreamRequestId,
            model: result.model,
            selectedModel: result.selectedModel,
            stream: true,
            firstTokenMs: result.firstTokenMs,
            latencyMs: result.latencyMs,
            aborted: false,
          });
        } catch (e) {
          const status = Number(e?.status) || 503;
          const code = String(e?.code || 'ai_unavailable');
          const retryAfter = typeof e?.retryAfterSeconds === 'number' ? e.retryAfterSeconds : undefined;

          logger?.warn('ai_chat_failed', {
            requestId,
            upstreamRequestId: e?.upstreamRequestId || null,
            stream: true,
            status,
            errorCode: code,
            aborted: clientDisconnected || code === 'client_aborted',
          });

          if (!clientDisconnected && !res.writableEnded) {
            if (sseStarted || res.headersSent) {
              writeSseEvent(res, 'error', {
                error: e?.message || 'AI stream failed.',
                code,
                requestId,
                ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
              });
              res.end();
            } else {
              sendResp(
                res,
                status,
                {
                  error: e?.message || 'AI request failed.',
                  code,
                  requestId,
                  ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
                },
                {
                  'X-Request-Id': requestId,
                  ...(retryAfter !== undefined ? { 'Retry-After': String(retryAfter) } : {}),
                },
              );
            }
          }
        } finally {
          cleanupListeners();
        }
        return true;
      }

      // Preserved non-streaming JSON response shape for backward compatibility.
      try {
        const result = await chat(body, {
          env,
          fetchImpl,
          signal: abortController.signal,
          requestId,
          userAttribution,
        });
        logger?.info('ai_chat_completed', {
          requestId,
          upstreamRequestId: result?.upstreamRequestId || null,
          model: result?.model || null,
          selectedModel: result?.selectedModel || null,
          stream: false,
          firstTokenMs: result?.firstTokenMs ?? null,
          latencyMs: result?.latencyMs ?? null,
          aborted: false,
        });
        sendResp(res, 200, {
          reply: result.reply,
          provider: result.provider,
          model: result.model,
          ...(result.selectedModel ? { selectedModel: result.selectedModel } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.toolCalls?.length ? { toolCalls: result.toolCalls } : {}),
          requestId: result.requestId || requestId,
          ...(result.upstreamRequestId ? { upstreamRequestId: result.upstreamRequestId } : {}),
        }, { 'X-Request-Id': requestId });
      } catch (e) {
        const status = Number(e?.status) || 503;
        const code = String(e?.code || 'ai_unavailable');
        const retryAfter = typeof e?.retryAfterSeconds === 'number' ? e.retryAfterSeconds : undefined;
        logger?.warn('ai_chat_failed', {
          requestId,
          upstreamRequestId: e?.upstreamRequestId || null,
          stream: false,
          status,
          errorCode: code,
          aborted: clientDisconnected || code === 'client_aborted',
        });
        if (!clientDisconnected && !res.writableEnded) {
          sendResp(
            res,
            status,
            {
              error: e?.message || 'AI request failed.',
              code,
              requestId,
              ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            },
            {
              'X-Request-Id': requestId,
              ...(retryAfter !== undefined ? { 'Retry-After': String(retryAfter) } : {}),
            },
          );
        }
      } finally {
        cleanupListeners();
      }
      return true;
    }

    return false;
  };
}
