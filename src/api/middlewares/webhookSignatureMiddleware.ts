import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import twilio from 'twilio';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';

export type RawBodyRequest = Request & { rawBody?: string };

const REPLAY_TOLERANCE_SECONDS = 300; // 5 minutes

export function verifyTwilioSignature(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!authToken) {
    if (process.env.NODE_ENV === 'production') {
      return next(
        AppError.unauthorized(
          'Twilio webhook verification is not configured',
          'TWILIO_SIGNATURE_MISCONFIGURED'
        )
      );
    }
    logger.warn(
      'TWILIO_AUTH_TOKEN not set; skipping Twilio signature check in development'
    );
    return next();
  }

  const signature = req.header('x-twilio-signature');
  if (!signature) {
    return next(
      AppError.unauthorized(
        'Missing X-Twilio-Signature header',
        'MISSING_TWILIO_SIGNATURE'
      )
    );
  }

  const protocol = req.header('x-forwarded-proto') || req.protocol;
  const host = req.header('x-forwarded-host') || req.get('host');
  const fullUrl = `${protocol}://${host}${req.originalUrl}`;

  const isValid = twilio.validateRequest(
    authToken,
    signature,
    fullUrl,
    req.body || {}
  );

  if (!isValid) {
    return next(
      AppError.unauthorized(
        'Invalid Twilio webhook signature',
        'INVALID_TWILIO_SIGNATURE'
      )
    );
  }

  next();
}

export function verifyResendSignature(
  req: RawBodyRequest,
  _res: Response,
  next: NextFunction
): void {
  const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;

  if (!webhookSecret) {
    if (process.env.NODE_ENV === 'production') {
      return next(
        AppError.unauthorized(
          'Resend webhook verification is not configured',
          'RESEND_SIGNATURE_MISCONFIGURED'
        )
      );
    }
    logger.warn(
      'RESEND_WEBHOOK_SECRET not set; skipping Resend signature check in development'
    );
    return next();
  }

  const svixId = req.header('svix-id');
  const svixTimestamp = req.header('svix-timestamp');
  const svixSignature = req.header('svix-signature');

  if (!svixId || !svixTimestamp || !svixSignature) {
    return next(
      AppError.unauthorized(
        'Missing Svix signature headers',
        'MISSING_RESEND_SIGNATURE'
      )
    );
  }

  const timestampSec = Number(svixTimestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    Number.isNaN(timestampSec) ||
    Math.abs(nowSec - timestampSec) > REPLAY_TOLERANCE_SECONDS
  ) {
    return next(
      AppError.unauthorized(
        'Webhook timestamp outside tolerance window',
        'EXPIRED_RESEND_SIGNATURE'
      )
    );
  }

  const rawBody = req.rawBody ?? '';
  const secretKey = webhookSecret.startsWith('whsec_')
    ? Buffer.from(webhookSecret.slice('whsec_'.length), 'base64')
    : Buffer.from(webhookSecret, 'utf8');

  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expectedSignature = crypto
    .createHmac('sha256', secretKey)
    .update(signedContent)
    .digest('base64');

  const candidateSignatures = svixSignature
    .split(' ')
    .map((entry) => entry.split(',')[1])
    .filter((sig): sig is string => Boolean(sig));

  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  const isValid = candidateSignatures.some((sig) => {
    const candidateBuf = Buffer.from(sig, 'utf8');
    return (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    );
  });

  if (!isValid) {
    return next(
      AppError.unauthorized(
        'Invalid Resend webhook signature',
        'INVALID_RESEND_SIGNATURE'
      )
    );
  }

  next();
}