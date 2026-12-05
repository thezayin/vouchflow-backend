import { AppError } from '../errors/AppError.js';

export function normalizeEmail(email?: string): string | undefined {
  if (!email) return undefined;
  const trimmed = email.trim().toLowerCase();
  return trimmed || undefined;
}

export function normalizePhoneNumber(phone?: string): string | undefined {
  if (!phone) return undefined;
  const stripped = phone.trim().replace(/[\s\-().]/g, '');
  if (!stripped) return undefined;

  const withPlus = stripped.startsWith('00')
    ? `+${stripped.slice(2)}`
    : stripped.startsWith('+')
      ? stripped
      : `+${stripped}`;

  if (!/^\+[1-9]\d{6,14}$/.test(withPlus)) {
    throw AppError.badRequest(
      'Phone number must be a valid international E.164 number (e.g. +447700900077)',
      'INVALID_PHONE_NUMBER'
    );
  }

  return withPlus;
}