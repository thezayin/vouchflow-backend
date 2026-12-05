import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { externalTelemetry } from '../../infrastructure/telemetry/ExternalTelemetryAdapter.js';

export function otelTraceMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const incomingTraceparent = req.header('traceparent');
  const parsedTraceId = incomingTraceparent?.split('-')[1];
  const traceId =
    parsedTraceId && /^[a-f0-9]{32}$/i.test(parsedTraceId)
      ? parsedTraceId.toLowerCase()
      : crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');

  req.headers['x-trace-id'] = traceId;
  res.setHeader('x-trace-id', traceId);
  res.setHeader('traceparent', `00-${traceId}-${spanId}-01`);

  const startHr = process.hrtime.bigint();
  const startUnixNano = (BigInt(Date.now()) * 1_000_000n).toString();

  res.on('finish', () => {
    const elapsedNano = process.hrtime.bigint() - startHr;
    const endUnixNano = (BigInt(startUnixNano) + elapsedNano).toString();
    externalTelemetry.recordSpan({
      traceId,
      spanId,
      name: `${req.method} ${req.route?.path || req.path}`,
      startTimeUnixNano: startUnixNano,
      endTimeUnixNano: endUnixNano,
      statusCode: res.statusCode,
      attributes: {
        'http.method': req.method,
        'http.target': req.path,
        'http.status_code': res.statusCode,
      },
    });
  });

  next();
}
