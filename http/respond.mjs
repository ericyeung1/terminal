// Stage 2 foundation module: consistent HTTP responses.
import { MIME } from '../config/constants.mjs';
import { statusFor, toErrorResponse } from './errors.mjs';

export function sendJson(res, status, body, { origin = '*' } = {}) {
  if (res.headersSent) return true;
  const headers = {
    'Content-Type': MIME['.json'],
    'Cache-Control': 'no-store',
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    if (origin !== '*') headers.Vary = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body ?? {}));
  return true;
}

export function sendError(res, error) {
  return sendJson(res, statusFor(error), toErrorResponse(error));
}

export function sendPrivate(res, status, body, origin = null) {
  return sendJson(res, status, body, { origin });
}
