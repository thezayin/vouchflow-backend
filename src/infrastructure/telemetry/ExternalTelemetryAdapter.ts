import crypto from 'node:crypto';

export type TelemetryLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface TelemetryPayload {
  timestamp: string;
  level: TelemetryLogLevel;
  service: string;
  environment: string;
  event: string;
  message?: string;
  requestId?: string;
  traceId?: string;
  businessId?: string;
  userId?: string;
  durationMs?: number;
  meta?: Record<string, unknown>;
  error?: {
    name: string;
    message: string;
    stack?: string;
    code?: string;
  };
}

export interface TelemetrySink {
  emitLog(payload: TelemetryPayload): void;
  captureException(payload: TelemetryPayload): void;
  trackProductEvent(event: string, distinctId: string, properties?: Record<string, unknown>): void;
  recordSpan(span: {
    traceId: string;
    spanId: string;
    name: string;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    statusCode: number;
    attributes?: Record<string, string | number | boolean>;
  }): void;
}

const SENSITIVE_KEY_RE = /(password|secret|token|apikey|authorization|otp|code|email|phone|cookie)/i;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const JWT_RE = /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g;
const KEY_RE = /vf_(live|whsec|test)_[a-zA-Z0-9_-]+/g;

export function scrubTelemetryValue(val: unknown): unknown {
  if (typeof val === 'string') {
    return val
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(KEY_RE, '[REDACTED_KEY]')
      .replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }
  if (Array.isArray(val)) return val.map(scrubTelemetryValue);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : scrubTelemetryValue(v);
    }
    return out;
  }
  return val;
}

function parseSentryDsn(dsn?: string): { storeUrl: string; publicKey: string } | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const projectId = u.pathname.replace(/^\//, '');
    const publicKey = u.username;
    if (!projectId || !publicKey) return null;
    return {
      storeUrl: `${u.protocol}//${u.host}/api/${projectId}/store/`,
      publicKey,
    };
  } catch {
    return null;
  }
}

class MultiSinkTelemetryAdapter implements TelemetrySink {
  private readonly logIngestUrl = process.env.TELEMETRY_LOG_URL?.trim() || undefined;
  private readonly logIngestToken = process.env.TELEMETRY_LOG_TOKEN?.trim() || undefined;
  private readonly sentry = parseSentryDsn(process.env.SENTRY_DSN?.trim());
  private readonly posthogKey = process.env.POSTHOG_API_KEY?.trim() || undefined;
  private readonly posthogHost = (process.env.POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com').replace(/\/$/, '');
  private readonly otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()?.replace(/\/$/, '') || undefined;
  private readonly timeoutMs = Number(process.env.TELEMETRY_TIMEOUT_MS || 2000);

  emitLog(payload: TelemetryPayload): void {
    const clean = scrubTelemetryValue(payload) as TelemetryPayload;
    if (this.logIngestUrl) {
      void this.postNonBlocking(this.logIngestUrl, clean);
    }
  }

  captureException(payload: TelemetryPayload): void {
    const clean = scrubTelemetryValue(payload) as TelemetryPayload;
    if (this.logIngestUrl) {
      void this.postNonBlocking(this.logIngestUrl, { ...clean, isException: true });
    }
    if (this.sentry) {
      const sentryEvent = {
        event_id: crypto.randomUUID().replace(/-/g, ''),
        timestamp: clean.timestamp,
        platform: 'node',
        level: clean.level === 'fatal' ? 'fatal' : 'error',
        environment: clean.environment,
        server_name: clean.service,
        tags: {
          ...(clean.requestId ? { request_id: clean.requestId } : {}),
          ...(clean.traceId ? { trace_id: clean.traceId } : {}),
        },
        exception: {
          values: [
            {
              type: clean.error?.name || 'Error',
              value: clean.error?.message || clean.message || 'Unhandled error',
            },
          ],
        },
      };
      void this.postNonBlocking(this.sentry.storeUrl, sentryEvent, {
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${this.sentry.publicKey}, sentry_client=vouchflow-backend/1.0`,
      });
    }
  }

  trackProductEvent(event: string, distinctId: string, properties?: Record<string, unknown>): void {
    if (!this.posthogKey) return;
    const cleanProps = (scrubTelemetryValue(properties ?? {}) as Record<string, unknown>);
    void this.postNonBlocking(`${this.posthogHost}/capture/`, {
      api_key: this.posthogKey,
      event,
      distinct_id: distinctId,
      properties: cleanProps,
      timestamp: new Date().toISOString(),
    });
  }

  recordSpan(span: {
    traceId: string;
    spanId: string;
    name: string;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    statusCode: number;
    attributes?: Record<string, string | number | boolean>;
  }): void {
    if (!this.otlpEndpoint) return;
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'vouchflow-backend' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: span.traceId,
                  spanId: span.spanId,
                  name: span.name,
                  kind: 2,
                  startTimeUnixNano: span.startTimeUnixNano,
                  endTimeUnixNano: span.endTimeUnixNano,
                  status: { code: span.statusCode >= 500 ? 2 : 1 },
                  attributes: Object.entries(span.attributes ?? {}).map(([k, v]) => ({
                    key: k,
                    value: typeof v === 'number' ? { intValue: v } : { stringValue: String(v) },
                  })),
                },
              ],
            },
          ],
        },
      ],
    };
    void this.postNonBlocking(`${this.otlpEndpoint}/v1/traces`, otlpPayload);
  }

  private async postNonBlocking(
    url: string,
    body: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(this.logIngestToken ? { Authorization: `Bearer ${this.logIngestToken}` } : {}),
        ...(extraHeaders ?? {}),
      };

      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      // Never allow external telemetry failures to crash or stall core API work
    } finally {
      clearTimeout(timer);
    }
  }
}

export const externalTelemetry: TelemetrySink = new MultiSinkTelemetryAdapter();
