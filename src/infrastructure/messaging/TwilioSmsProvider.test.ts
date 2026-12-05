import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatAlphanumericSenderId,
  TwilioSmsProvider,
} from './TwilioSmsProvider.js';

const createMessageMock = vi.fn();

vi.mock('twilio', () => ({
  default: vi.fn(() => ({
    messages: {
      create: createMessageMock,
    },
  })),
}));

describe('formatAlphanumericSenderId', () => {
  it('strips special characters and collapses repeated whitespace', () => {
    expect(formatAlphanumericSenderId('  Acme & Co.!   ')).toBe('Acme Co');
  });

  it('truncates company names to the 11-character carrier limit', () => {
    expect(formatAlphanumericSenderId('Ilford Dental & Orthodontics Ltd')).toBe(
      'Ilford Dent'
    );
  });

  it('returns null when the input is empty or contains no letters', () => {
    expect(formatAlphanumericSenderId('')).toBeNull();
    expect(formatAlphanumericSenderId('---')).toBeNull();
    expect(formatAlphanumericSenderId('123456')).toBeNull();
  });
});

describe('TwilioSmsProvider', () => {
  const fallbackNumber = '+447700900000';

  beforeEach(() => {
    createMessageMock.mockReset();
    createMessageMock.mockResolvedValue({
      sid: 'SM1234567890abcdef',
      status: 'queued',
    });
  });

  it('uses the sanitized company name as sender ID for non-+1 recipients', async () => {
    const provider = new TwilioSmsProvider('AC_test', 'token_test', fallbackNumber);

    const result = await provider.send({
      to: '+447911123456',
      body: 'Leave us a review!',
      senderId: 'Ilford Dental & Orthodontics',
    });

    expect(result.providerMessageId).toBe('SM1234567890abcdef');
    expect(createMessageMock).toHaveBeenCalledWith({
      to: '+447911123456',
      from: 'Ilford Dent',
      body: 'Leave us a review!',
    });
  });

  it('falls back to the E.164 phone number for +1 North American recipients', async () => {
    const provider = new TwilioSmsProvider('AC_test', 'token_test', fallbackNumber);

    await provider.send({
      to: '+14155552671',
      body: 'Leave us a review!',
      senderId: 'VouchFlow',
    });

    expect(createMessageMock).toHaveBeenCalledWith({
      to: '+14155552671',
      from: fallbackNumber,
      body: 'Leave us a review!',
    });
  });

  it('falls back to the E.164 phone number when senderId has no valid letters', async () => {
    const provider = new TwilioSmsProvider('AC_test', 'token_test', fallbackNumber);

    await provider.send({
      to: '+447911123456',
      body: 'Leave us a review!',
      senderId: '999-888',
    });

    expect(createMessageMock).toHaveBeenCalledWith({
      to: '+447911123456',
      from: fallbackNumber,
      body: 'Leave us a review!',
    });
  });
});
