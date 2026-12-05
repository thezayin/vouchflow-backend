import crypto from 'node:crypto';
import { Prisma, SuppressionChannel } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { logger } from '../logger/logger.js';

const DEV_SUPPRESSION_SECRET = 'vouchflow-dev-suppression-hmac-secret-change-in-prod';

function getSuppressionSecret(): string {
  const secret = process.env.SUPPRESSION_HMAC_SECRET || process.env.JWT_SECRET;
  if (secret) return secret;

  if (process.env.NODE_ENV === 'production') {
    throw new Error('SUPPRESSION_HMAC_SECRET must be set in production');
  }

  logger.warn('SUPPRESSION_HMAC_SECRET not set; using development fallback');
  return DEV_SUPPRESSION_SECRET;
}

export function computeContactHmac(
  businessId: string,
  channel: SuppressionChannel,
  normalizedContact: string
): string {
  return crypto
    .createHmac('sha256', getSuppressionSecret())
    .update(`${businessId}:${channel}:${normalizedContact.trim().toLowerCase()}`)
    .digest('hex');
}

export async function recordContactSuppression(
  params: {
    businessId: string;
    channel: SuppressionChannel;
    normalizedContact: string;
    reason?: string;
  },
  tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> {
  const contactHash = computeContactHmac(
    params.businessId,
    params.channel,
    params.normalizedContact
  );

  await tx.contactSuppression.upsert({
    where: {
      businessId_channel_contactHash: {
        businessId: params.businessId,
        channel: params.channel,
        contactHash,
      },
    },
    update: {
      reason: params.reason ?? 'OPT_OUT',
    },
    create: {
      businessId: params.businessId,
      channel: params.channel,
      contactHash,
      reason: params.reason ?? 'OPT_OUT',
    },
  });
}

export async function removeContactSuppression(
  params: {
    businessId: string;
    channel: SuppressionChannel;
    normalizedContact: string;
  },
  tx: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> {
  const contactHash = computeContactHmac(
    params.businessId,
    params.channel,
    params.normalizedContact
  );

  await tx.contactSuppression.deleteMany({
    where: {
      businessId: params.businessId,
      channel: params.channel,
      contactHash,
    },
  });
}

export async function isContactSuppressed(params: {
  businessId: string;
  channel: SuppressionChannel;
  normalizedContact: string;
}): Promise<boolean> {
  const contactHash = computeContactHmac(
    params.businessId,
    params.channel,
    params.normalizedContact
  );

  const found = await prisma.contactSuppression.findUnique({
    where: {
      businessId_channel_contactHash: {
        businessId: params.businessId,
        channel: params.channel,
        contactHash,
      },
    },
    select: { id: true },
  });

  return Boolean(found);
}