import { Writable } from 'node:stream';
import pino from 'pino';
import {
  externalTelemetry,
  TelemetryLogLevel,
  TelemetryPayload,
} from '../../infrastructure/telemetry/ExternalTelemetryAdapter.js';

const LEVEL_MAP: Record<number, TelemetryLogLevel> = {
  10: 'debug',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
};

const redactedTelemetryStream = new Writable({
  write(chunk, _encoding, callback) {
    const line = chunk.toString('utf8');
    process.stdout.write(line);

    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const numericLevel =
        typeof parsed.level === 'number' ? parsed.level : 30;
      const mappedLevel = LEVEL_MAP[numericLevel] ?? 'info';
      const msgStr =
        typeof parsed.msg === 'string' ? parsed.msg : 'log.event';

      const payload: TelemetryPayload = {
        timestamp:
          typeof parsed.time === 'string'
            ? parsed.time
            : new Date().toISOString(),
        level: mappedLevel,
        service: 'vouchflow-backend',
        environment: process.env.NODE_ENV || 'development',
        event:
          typeof parsed.event === 'string' ? parsed.event : msgStr,
        message: msgStr,
        ...(typeof parsed.requestId === 'string'
          ? { requestId: parsed.requestId }
          : {}),
        ...(typeof parsed.businessId === 'string'
          ? { businessId: parsed.businessId }
          : {}),
        ...(typeof parsed.userId === 'string'
          ? { userId: parsed.userId }
          : {}),
        ...(typeof parsed.durationMs === 'number'
          ? { durationMs: parsed.durationMs }
          : {}),
        meta: parsed,
      };

      if (numericLevel >= 50) {
        externalTelemetry.captureException(payload);
      } else {
        externalTelemetry.emitLog(payload);
      }
    } catch {
      // Non-JSON line; already written to stdout
    }

    callback();
  },
});

export const logger = pino(
  {
    level: process.env.LOG_LEVEL || 'info',
    redact: {
      paths: [
        'req.headers["x-webhook-secret"]',
        'req.headers["x-api-key"]',
        'req.headers.authorization',
        '*.password',
        '*.passwordHash',
        '*.token',
        '*.apiKey',
        '*.webhookSecret',
        '*.phoneNumber',
        '*.email',
      ],
      censor: '[REDACTED]',
    },
    base: {
      service: 'vouchflow-backend',
      environment: process.env.NODE_ENV || 'development',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  redactedTelemetryStream
);