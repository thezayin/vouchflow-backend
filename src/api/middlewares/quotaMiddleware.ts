import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { ensureActiveSubscription } from '../../shared/billing/quotaService.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';

export async function enforceSubscriptionQuota(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const businessId =
      (res.locals.businessId as string | undefined) ||
      (req.params.businessId as string | undefined) ||
      (req.body?.businessId as string | undefined);

    if (!businessId) {
      return next();
    }

    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });

    if (!business) {
      return next();
    }

    const subscription = await ensureActiveSubscription(business.id);
    const now = new Date();
    const isStatusAllowed =
      subscription.status === 'TRIALING' || subscription.status === 'ACTIVE';

    if (!isStatusAllowed || subscription.currentPeriodEnd < now) {
      logger.warn(
        {
          event: 'quota.subscription.inactive',
          businessId: business.id,
          status: subscription.status,
        },
        'Blocked request due to inactive or expired subscription'
      );
      throw AppError.paymentRequired(
        'Business subscription is inactive or expired. Please update billing to continue sending requests.',
        'SUBSCRIPTION_INACTIVE'
      );
    }

    if (subscription.usedThisPeriod >= subscription.monthlyLimit) {
      logger.warn(
        {
          event: 'quota.limit.exceeded',
          businessId: business.id,
          usedThisPeriod: subscription.usedThisPeriod,
          monthlyLimit: subscription.monthlyLimit,
        },
        'Blocked request due to monthly quota limit'
      );
      throw AppError.paymentRequired(
        `Monthly quota of ${subscription.monthlyLimit} review requests reached. Upgrade your plan to send more.`,
        'MONTHLY_QUOTA_EXCEEDED'
      );
    }

    res.locals.subscription = subscription;
    next();
  } catch (err) {
    next(err);
  }
}