import { Resend } from 'resend';
import { logger } from '../../shared/logger/logger.js';
import {
  IMessagingProvider,
  SendMessageInput,
  SendMessageResult,
} from './MessageDispatchers.js';

export class ResendEmailProvider implements IMessagingProvider {
  private readonly client: Resend;
  private readonly fromAddress: string;

  constructor(apiKey: string, fromAddress: string) {
    this.client = new Resend(apiKey);
    this.fromAddress = fromAddress;
  }

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const { data, error } = await this.client.emails.send(
      {
        from: this.fromAddress,
        to: input.to,
        subject: input.subject || 'We would love your feedback!',
        text: input.body,
        ...(input.html ? { html: input.html } : {}),
      },
      input.idempotencyKey
        ? { idempotencyKey: input.idempotencyKey }
        : undefined
    );

    if (error || !data) {
      throw new Error(`RESEND_DELIVERY_FAILED: ${error?.message ?? 'Unknown error'}`);
    }

    logger.info(
      { provider: 'resend', emailId: data.id },
      'Email dispatched via Resend'
    );

    return {
      providerMessageId: data.id,
    };
  }
}