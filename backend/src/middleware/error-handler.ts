import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, NotFoundError } from '../shared/errors.js';

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Converts unmatched routes into a 404 handled by the central error handler. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`));
};

function hasStatus(err: unknown): err is { status: number; type?: string; expose?: boolean; message: string } {
  return typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number';
}

/**
 * Central error handler. Every error leaves the API in the same envelope:
 *   { "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [...] } }
 * Internal error details are never leaked to clients in production.
 */
export function createErrorHandler(options: { exposeInternalErrors: boolean }): ErrorRequestHandler {
  return (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    let status = 500;
    let body: ErrorBody;

    if (err instanceof AppError) {
      status = err.statusCode;
      body = { error: { code: err.code, message: err.message, ...(err.details !== undefined && { details: err.details }) } };
    } else if (err instanceof ZodError) {
      status = 400;
      body = {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues.map((i) => ({ path: i.path.map(String).join('.') || '(root)', message: i.message })),
        },
      };
    } else if (hasStatus(err) && err.status >= 400 && err.status < 500) {
      // body-parser / http-errors (malformed JSON, payload too large, ...)
      status = err.status;
      const code =
        err.type === 'entity.parse.failed'
          ? 'INVALID_JSON'
          : err.type === 'entity.too.large'
            ? 'PAYLOAD_TOO_LARGE'
            : 'BAD_REQUEST';
      body = { error: { code, message: err.expose ? err.message : 'Bad request' } };
    } else {
      console.error('[error-handler] Unhandled error:', err);
      body = {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred',
          ...(options.exposeInternalErrors && err instanceof Error && { details: { message: err.message } }),
        },
      };
    }

    res.status(status).json(body);
  };
}
