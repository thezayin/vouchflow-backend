import crypto from 'node:crypto';
import { logger } from '../../shared/logger/logger.js';
import { resolveAndPinWebhookTarget } from '../../shared/validation/webhookUrlValidator.js';

export type OutboundWebhookEventType =
  | 'review.sent'
  | 'review.failed'
  | 'review.dead_letter'
  | 'customer.opted_out';

export interface OutboundWebhookPayload {
  id: string;
  event: OutboundWebhookEventType;
  timestamp: string;
  businessId: string;
  data: Record<string, unknown>;
}

export class OutboundWebhookService {
  private readonly timeoutMs: number;

  constructor(
    timeoutMs = Number(process.env.OUTBOUND_WEBHOOK_TIMEOUT_MS || 5000)
  ) {
    this.timeoutMs = timeoutMs;
  }

  signPayload(rawBody: string, secret: string, timestampSec: number): string {
    const signedContent = `${timestampSec}.${rawBody}`;
    const digest = crypto
      .createHmac('sha256', secret)
      .update(signedContent)
      .digest('hex');
    return `t=${timestampSec},v1=${digest}`;
  }

  async dispatch(params: {
    targetUrl?: string | null;
    webhookSecret: string;
    businessId: string;
    event: OutboundWebhookEventType;
    data: Record<string, unknown>;
    requestId?: string;
  }): Promise<{ delivered: boolean; statusCode?: number }> {
    if (!params.targetUrl) {
      return { delivered: false };
    }

    let target: Awaited<ReturnType<typeof resolveAndPinWebhookTarget>>;
    try {
      target = await resolveAndPinWebhookTarget(params.targetUrl);
    } catch (err) {
      logger.warn(
        {
          event: 'outbound_webhook.ssrf_blocked',
          businessId: params.businessId,
          webhookEvent: params.event,
          requestId: params.requestId,
          err,
        },
        'Blocked outbound webhook failing send-time SSRF validation'
      );
      return { delivered: false };
    }

    const envelope: OutboundWebhookPayload = {
      id: crypto.randomUUID(),
      event: params.event,
      timestamp: new Date().toISOString(),
      businessId: params.businessId,
      data: params.data,
    };

    const rawBody = JSON.stringify(envelope);
    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = this.signPayload(
      rawBody,
      params.webhookSecret,
      timestampSec
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(target.validatedUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'X-VouchFlow-Event': params.event,
          'X-VouchFlow-Delivery-Id': envelope.id,
          'X-VouchFlow-Timestamp': String(timestampSec),
          'X-VouchFlow-Signature': signature,
        },
        body: rawBody,
        signal: controller.signal,
        ...(target.dispatcher ? { dispatcher: target.dispatcher } : {}),
      } as RequestInit);

      if (response.status >= 300 && response.status < 400) {
        logger.warn(
          {
            event: 'outbound_webhook.redirect_blocked',
            businessId: params.businessId,
            webhookEvent: params.event,
            statusCode: response.status,
            requestId: params.requestId,
          },
          'Blocked HTTP redirect from outbound webhook endpoint'
        );
        return { delivered: false, statusCode: response.status };
      }

      if (!response.ok) {
        logger.warn(
          {
            event: 'outbound_webhook.non_2xx',
            businessId: params.businessId,
            webhookEvent: params.event,
            statusCode: response.status,
            requestId: params.requestId,
          },
          'Outbound business webhook returned non-2xx status'
        );
        return { delivered: false, statusCode: response.status };
      }

      return { delivered: true, statusCode: response.status };
    } catch (err) {
      logger.warn(
        {
          event: 'outbound_webhook.failed',
          businessId: params.businessId,
          webhookEvent: params.event,
          requestId: params.requestId,
          err,
        },
        'Outbound business webhook delivery failed'
      );
      return { delivered: false };
    } finally {
      clearTimeout(timer);
      if (target.dispatcher) {
        await target.dispatcher.close().catch(() => undefined);
      }
    }
  }
}

export const outboundWebhookService = new OutboundWebhookService();