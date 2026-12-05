import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  createDefaultTrialPeriod,
  getMonthlyLimitForPlan,
} from './planConfig.js';
import { AppError } from '../errors/AppError.js';

export async function ensureActiveSubscription(businessId: string) {
  let sub = await prisma.subscription.findUnique({
    where: { businessId },
  });

  if (!sub) {
    const period = createDefaultTrialPeriod();
    sub = await prisma.subscription.create({
      data: {
        businessId,
        plan: 'STARTER',
        status: 'TRIALING',
        monthlyLimit: getMonthlyLimitForPlan('STARTER'),
        usedThisPeriod: 0,
        currentPeriodStart: period.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd,
      },
    });
  }

  return sub;
}

export async function reserveQuotaSlots(
  businessId: string,
  slots = 1
): Promise<void> {
  if (slots <= 0) return;

  const sub = await ensureActiveSubscription(businessId);
  const now = new Date();
  const isStatusAllowed = sub.status === 'TRIALING' || sub.status === 'ACTIVE';

  if (!isStatusAllowed || sub.currentPeriodEnd < now) {
    throw AppError.paymentRequired(
      'Business subscription is inactive or expired. Please update billing to continue sending requests.',
      'SUBSCRIPTION_INACTIVE'
    );
  }

  const updatedRows = await prisma.$executeRaw`
    UPDATE "Subscription"
    SET "usedThisPeriod" = "usedThisPeriod" + ${slots},
        "updatedAt" = NOW()
    WHERE "businessId" = ${businessId}
      AND "status" IN ('TRIALING', 'ACTIVE')
      AND "currentPeriodEnd" >= NOW()
      AND ("usedThisPeriod" + ${slots}) <= "monthlyLimit"
  `;

  if (updatedRows === 0) {
    throw AppError.paymentRequired(
      `Monthly quota of ${sub.monthlyLimit} review requests reached or insufficient remaining quota for ${slots} request(s).`,
      'MONTHLY_QUOTA_EXCEEDED'
    );
  }
}

export async function releaseQuotaSlots(
  businessId: string,
  slots = 1
): Promise<void> {
  if (slots <= 0) return;

  await prisma.$executeRaw`
    UPDATE "Subscription"
    SET "usedThisPeriod" = GREATEST(0, "usedThisPeriod" - ${slots}),
        "updatedAt" = NOW()
    WHERE "businessId" = ${businessId}
  `;
}