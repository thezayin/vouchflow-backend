import crypto from 'node:crypto';
import { logger } from '../../shared/logger/logger.js';

export interface SendMessageInput {
  to: string;
  body: string;
  senderId?: string;
  subject?: string;
  html?: string;
  idempotencyKey?: string;
}

export interface SendMessageResult {
  providerMessageId: string;
}

export interface IMessagingProvider {
  send(input: SendMessageInput): Promise<SendMessageResult>;
}

export class MockSmsProvider implements IMessagingProvider {
  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const providerMessageId = `mock_sms_${crypto.randomUUID()}`;
    logger.info(
      {
        provider: 'mock_sms',
        providerMessageId,
        idempotencyKey: input.idempotencyKey,
      },
      'Simulated SMS dispatch'
    );
    return { providerMessageId };
  }
}

export class MockEmailProvider implements IMessagingProvider {
  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const providerMessageId = `mock_email_${crypto.randomUUID()}`;
    logger.info(
      {
        provider: 'mock_email',
        providerMessageId,
        subject: input.subject,
        idempotencyKey: input.idempotencyKey,
      },
      'Simulated Email dispatch'
    );
    return { providerMessageId };
  }
}

export function renderMessageTemplate(
  template: string,
  variables: {
    customerName?: string | null;
    businessName: string;
    reviewUrl: string;
  }
): string {
  return template
    .replace(/\{\{name\}\}/g, variables.customerName?.trim() || 'there')
    .replace(/\{\{business\}\}/g, variables.businessName)
    .replace(/\{\{link\}\}/g, variables.reviewUrl);
}