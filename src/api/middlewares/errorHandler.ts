import { externalTelemetry } from '../../infrastructure/telemetry/ExternalTelemetryAdapter.js';
import { recordRuntimeError } from '../../shared/errors/runtimeErrorStore.js';
import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';

export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const incomingId = req.header('x-request-id');
  const requestId = incomingId || crypto.randomUUID();
  req.headers['x-request-id'] = requestId;
  res.setHeader('x-request-id', requestId);
  next();
}

export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.header('x-request-id');

  if (err instanceof AppError) {
    logger.warn(
      {
        requestId,
        code: err.code,
        statusCode: err.statusCode,
        path: req.path,
      },
      err.message
    );

    res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      requestId,
    });
    return;
  }

  logger.error(
    {
      requestId,
      err,
      path: req.path,
      method: req.method,
    },
    'Unhandled system error'
  );

  recordRuntimeError({
    err,
    method: req.method,
    path: req.path,
    requestId,
  });

  externalTelemetry.captureException({
    timestamp: new Date().toISOString(),
    level: 'error',
    service: 'vouchflow-backend',
    environment: process.env.NODE_ENV || 'development',
    event: 'http.unhandled_error',
    requestId,
    traceId: req.header('x-trace-id'),
    meta: { method: req.method, path: req.path },
    error: {
      name: err instanceof Error ? err.name : 'Error',
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    },
  });

  res.status(500).json({
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred',
    requestId,
  });
}