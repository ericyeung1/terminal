// Stage 2 foundation module: consistent HTTP responses.
import { MIME } from '../config/constants.mjs';
import { statusFor, toErrorResponse } from './errors.mjs';

export function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': MIME['.json'],
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body ?? {}));
}

export function sendError(res, error) {
  sendJson(res, statusFor(error), toErrorResponse(error));
}

export function sendPrivate(res, status, body) {
  sendJson(res, status, body);
}
