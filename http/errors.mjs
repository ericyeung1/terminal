// Stage 2 foundation module: typed HTTP errors and safe client responses.

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toClient() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export class BadRequestError extends HttpError {
  constructor(message = 'Invalid request', details) {
    super(400, 'BAD_REQUEST', message, details);
    this.name = 'BadRequestError';
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'Authentication required') {
    super(401, 'UNAUTHORIZED', message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'Permission denied') {
    super(403, 'FORBIDDEN', message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Not found') {
    super(404, 'NOT_FOUND', message);
    this.name = 'NotFoundError';
  }
}

export class RateLimitError extends HttpError {
  constructor(message = 'Too many requests', retryAfterSeconds = 60) {
    super(429, 'RATE_LIMITED', message, { retryAfterSeconds });
    this.name = 'RateLimitError';
  }
}

export class UpstreamError extends HttpError {
  constructor(message = 'Upstream data provider failed', details) {
    super(502, 'UPSTREAM_ERROR', message, details);
    this.name = 'UpstreamError';
  }
}

export function toErrorResponse(error) {
  if (error instanceof HttpError) return { error: error.message };
  return { error: 'Internal server error' };
}

export function statusFor(error) {
  return error instanceof HttpError ? error.status : 500;
}
