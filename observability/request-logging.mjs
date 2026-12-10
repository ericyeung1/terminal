// Stage 2 foundation module: request logging.
import crypto from 'node:crypto';
import { logger } from './logger.mjs';
import { metrics } from './metrics.mjs';

export function requestContext(req) {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  return {
    requestId,
    method: req.method,
    path: req.url?.split('?')[0] || '/',
    startedAt: Date.now(),
  };
}

export function finishRequestLogging(context, res, error) {
  const durationMs = Date.now() - context.startedAt;
  const status = res.statusCode;
  metrics.increment('http_requests_total', { method: context.method, path: context.path, status });
  metrics.observeDuration('http_request_duration_ms', durationMs, { method: context.method, path: context.path });
  if (error || status >= 500) metrics.increment('http_errors_total', { method: context.method, path: context.path });
  logger.info('request completed', { ...context, status, durationMs, error: error?.message });
}
