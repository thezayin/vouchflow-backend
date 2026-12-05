import { UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { logger } from '../logger/logger.js';

export interface JwtUserPayload {
  userId: string;
  email: string;
  role: UserRole;
  businessId: string | null;
  tokenVersion?: number;
}

const SALT_ROUNDS = 12;
const DEV_FALLBACK_SECRET = 'vouchflow-dev-only-jwt-secret-change-in-prod';

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret) {
    return secret;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set in production');
  }

  logger.warn('JWT_SECRET not set; using development fallback secret');
  return DEV_FALLBACK_SECRET;
}

export function maskSecret(secret: string): string {
  if (secret.length <= 6) {
    return '••••••';
  }
  return `••••••${secret.slice(-6)}`;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(
  password: string,
  passwordHash: string
): Promise<boolean> {
  return bcrypt.compare(password, passwordHash);
}

export function signAccessToken(payload: JwtUserPayload): string {
  return jwt.sign(
    {
      ...payload,
      tokenVersion: payload.tokenVersion ?? 0,
    },
    getJwtSecret(),
    {
      expiresIn: '7d',
    }
  );
}

export function verifyAccessToken(token: string): JwtUserPayload {
  const decoded = jwt.verify(token, getJwtSecret());

  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    typeof decoded.userId !== 'string' ||
    typeof decoded.email !== 'string' ||
    typeof decoded.role !== 'string'
  ) {
    throw new Error('INVALID_TOKEN_PAYLOAD');
  }

  return {
    userId: decoded.userId,
    email: decoded.email,
    role: decoded.role as UserRole,
    businessId:
      typeof decoded.businessId === 'string' ? decoded.businessId : null,
    tokenVersion:
      typeof decoded.tokenVersion === 'number' ? decoded.tokenVersion : 0,
  };
}