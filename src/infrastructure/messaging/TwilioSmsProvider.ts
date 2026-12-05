import twilio, { Twilio } from 'twilio';
import { logger } from '../../shared/logger/logger.js';
import {
  IMessagingProvider,
  SendMessageInput,
  SendMessageResult,
} from './MessageDispatchers.js';

export function formatAlphanumericSenderId(rawName?: string): string | null {
  if (!rawName) return null;
  const cleaned = rawName
    .replace(/[^a-zA-Z0-9 ]+/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 11)
    .trim();

  if (!cleaned || !/[a-zA-Z]/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export class TwilioSmsProvider implements IMessagingProvider {
  private readonly client: Twilio;
  private readonly fromNumber: string;

  constructor(accountSid: string, authToken: string, fromNumber: string) {
    this.client = twilio(accountSid, authToken, {
      autoRetry: true,
      maxRetries: 3,
    });
    this.fromNumber = fromNumber;
  }

  private resolveSender(to: string, senderId?: string): string {
    // North American (+1) carriers reject Alphanumeric Sender IDs
    if (to.startsWith('+1')) {
      return this.fromNumber;
    }
    return formatAlphanumericSenderId(senderId) ?? this.fromNumber;
  }

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const from = this.resolveSender(input.to, input.senderId);
    const message = await this.client.messages.create({
      to: input.to,
      from,
      body: input.body,
    });

    logger.info(
      { provider: 'twilio', sid: message.sid, from, status: message.status },
      'SMS dispatched via Twilio'
    );

    return {
      providerMessageId: message.sid,
    };
  }
}
