import { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { redisConnection } from '../../infrastructure/queues/redisConnection.js';

export function buildAuthRateLimitKey(req: Request): string {
  const ipKey = ipKeyGenerator(req.ip || '127.0.0.1');
  const rawEmail =
    typeof req.body?.email === 'string'
      ? req.body.email.trim().toLowerCase()
      : '';
  return rawEmail ? `${ipKey}:${rawEmail}` : ipKey;
}

export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 120, // 120 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: {
    error: 'TOO_MANY_REQUESTS',
    message: 'Rate limit exceeded. Please try again shortly.',
  },
  store: new RedisStore({
    // @ts-expect-error ioredis call signature compatibility
    sendCommand: (...args: string[]) => redisConnection.call(...args),
  }),
});

export const authRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 10, // 10 auth/OTP attempts per 10 minutes per IP + email
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: buildAuthRateLimitKey,
  message: {
    error: 'AUTH_RATE_LIMIT_EXCEEDED',
    code: 'AUTH_RATE_LIMIT_EXCEEDED',
    message: 'Too many authentication attempts. Please wait 10 minutes and try again.',
  },
  store: new RedisStore({
    prefix: 'rl:auth:',
    // @ts-expect-error ioredis call signature compatibility
    sendCommand: (...args: string[]) => redisConnection.call(...args),
  }),
});

export const webhookRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300, // 300 webhooks per minute per business or IPv6-safe IP
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req) =>
    (req.params.businessId as string) || ipKeyGenerator(req.ip || '127.0.0.1'),
  message: {
    error: 'WEBHOOK_RATE_LIMIT_EXCEEDED',
    message: 'Too many webhook events triggered for this business.',
  },
  store: new RedisStore({
    // @ts-expect-error ioredis call signature compatibility
    sendCommand: (...args: string[]) => redisConnection.call(...args),
  }),
});
