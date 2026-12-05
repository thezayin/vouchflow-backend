import { SubscriptionPlan } from '@prisma/client';

const TRIAL_DAYS = 14;

export interface PlanMetadata {
  plan: SubscriptionPlan;
  label: string;
  priceGbp: number;
  monthlyLimit: number;
}

export const PLAN_LIMITS: Record<SubscriptionPlan, number> = {
  INDIVIDUAL: 10,
  STARTER: 100,
  PRO: 1000,
  AGENCY: 5000,
};

export const PLAN_CATALOG: Record<SubscriptionPlan, PlanMetadata> = {
  INDIVIDUAL: {
    plan: 'INDIVIDUAL',
    label: 'Individual',
    priceGbp: 10,
    monthlyLimit: 10,
  },
  STARTER: {
    plan: 'STARTER',
    label: 'Starter',
    priceGbp: 10,
    monthlyLimit: 100,
  },
  PRO: {
    plan: 'PRO',
    label: 'Pro',
    priceGbp: 25,
    monthlyLimit: 1000,
  },
  AGENCY: {
    plan: 'AGENCY',
    label: 'Agency',
    priceGbp: 45,
    monthlyLimit: 5000,
  },
};

export function getMonthlyLimitForPlan(plan: SubscriptionPlan): number {
  return PLAN_LIMITS[plan];
}

export function getStripePriceIdForPlan(
  plan: SubscriptionPlan
): string | undefined {
  switch (plan) {
    case 'INDIVIDUAL':
      return process.env.STRIPE_PRICE_INDIVIDUAL;
    case 'STARTER':
      return process.env.STRIPE_PRICE_STARTER;
    case 'PRO':
      return process.env.STRIPE_PRICE_PRO;
    case 'AGENCY':
      return process.env.STRIPE_PRICE_AGENCY;
  }
}

export function getPlanFromStripePriceId(
  priceId?: string
): SubscriptionPlan {
  if (!priceId) return 'STARTER';
  if (priceId === process.env.STRIPE_PRICE_AGENCY) return 'AGENCY';
  if (priceId === process.env.STRIPE_PRICE_PRO) return 'PRO';
  if (priceId === process.env.STRIPE_PRICE_INDIVIDUAL) return 'INDIVIDUAL';
  return 'STARTER';
}

export function createDefaultTrialPeriod(): {
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
} {
  const currentPeriodStart = new Date();
  const currentPeriodEnd = new Date(
    currentPeriodStart.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000
  );
  return { currentPeriodStart, currentPeriodEnd };
}