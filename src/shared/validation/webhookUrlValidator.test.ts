import { afterEach, describe, expect, it } from 'vitest';
import {
  isBlockedIpAddress,
  validateOutboundWebhookUrl,
} from './webhookUrlValidator.js';

describe('webhookUrlValidator', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('blocks localhost, private IPv4, and private/mapped IPv6 addresses in production', () => {
    process.env.NODE_ENV = 'production';

    expect(() =>
      validateOutboundWebhookUrl('https://localhost/webhook')
    ).toThrow(/SSRF_BLOCKED_URL|private network/i);
    expect(() =>
      validateOutboundWebhookUrl('https://169.254.169.254/latest/meta-data')
    ).toThrow(/SSRF_BLOCKED_URL|private network/i);
    expect(() =>
      validateOutboundWebhookUrl('https://[fd00::1]/webhook')
    ).toThrow(/SSRF_BLOCKED_URL|private network/i);
    expect(() =>
      validateOutboundWebhookUrl('https://[::ffff:a9fe:a9fe]/webhook')
    ).toThrow(/SSRF_BLOCKED_URL|private network/i);

    expect(isBlockedIpAddress('100.64.0.1')).toBe(true);
    expect(isBlockedIpAddress('fe80::1')).toBe(true);
    expect(isBlockedIpAddress('8.8.8.8')).toBe(false);

    expect(validateOutboundWebhookUrl('https://crm.example.com/hook')).toBe(
      'https://crm.example.com/hook'
    );
  });
});