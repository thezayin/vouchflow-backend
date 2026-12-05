import { describe, expect, it } from 'vitest';
import {
  normalizeEmail,
  normalizePhoneNumber,
} from './contactNormalizer.js';

describe('contactNormalizer', () => {
  it('normalizes phone numbers to E.164 and emails to lowercase', () => {
    expect(normalizePhoneNumber(' +44 (7700) 900-077 ')).toBe('+447700900077');
    expect(normalizePhoneNumber('00447700900077')).toBe('+447700900077');
    expect(normalizeEmail('  Customer@Example.COM  ')).toBe(
      'customer@example.com'
    );
  });

  it('rejects malformed phone numbers with INVALID_PHONE_NUMBER', () => {
    expect(() => normalizePhoneNumber('123')).toThrow(
      'Phone number must be a valid international E.164 number'
    );
  });
});