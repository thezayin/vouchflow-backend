import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const webhookRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const businessId = req.params.businessId;
    return typeof businessId === 'string' && businessId.length > 0
      ? `webhook:biz:${businessId}`
      : `webhook:ip:${ipKeyGenerator(req.ip ?? '127.0.0.1')}`;
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many inbound webhook requests for this business.',
    });
  },
});

export async function verifyWebhookSecret(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const businessId = req.params.businessId as string;
    const providedSecret = req.header('x-webhook-secret');

    if (!providedSecret) {
      throw AppError.unauthorized(
        'Missing x-webhook-secret header',
        'INVALID_WEBHOOK_SECRET'
      );
    }

    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, webhookSecret: true },
    });

    if (!business || !constantTimeEquals(providedSecret, business.webhookSecret)) {
      logger.warn(
        {
          event: 'webhook.auth.invalid_secret',
          businessId,
          ip: req.ip,
        },
        'Rejected inbound webhook with invalid secret'
      );
      throw AppError.unauthorized(
        'Invalid x-webhook-secret',
        'INVALID_WEBHOOK_SECRET'
      );
    }

    next();
  } catch (err) {
    next(err);
  }
}