import { Prisma, SubscriptionPlan, SubscriptionStatus } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import Stripe from 'stripe';
import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  createDefaultTrialPeriod,
  getMonthlyLimitForPlan,
  getPlanFromStripePriceId,
  getStripePriceIdForPlan,
  PLAN_CATALOG,
} from '../../shared/billing/planConfig.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';
import { RawBodyRequest } from '../middlewares/webhookSignatureMiddleware.js';

const checkoutSchema = z.object({
  plan: z.enum(['INDIVIDUAL', 'STARTER', 'PRO', 'AGENCY']),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
});

function mapStripeStatus(status: string): SubscriptionStatus {
  switch (status) {
    case 'active':
      return 'ACTIVE';
    case 'trialing':
      return 'TRIALING';
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
      return 'PAST_DUE';
    default:
      return 'CANCELED';
  }
}

function extractSubscriptionPeriod(sub: Stripe.Subscription): {
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
} {
  const firstItem = sub.items?.data?.[0] as
    | { current_period_start?: number; current_period_end?: number }
    | undefined;
  const legacySub = sub as unknown as {
    current_period_start?: number;
    current_period_end?: number;
  };

  const startSec =
    firstItem?.current_period_start ?? legacySub.current_period_start;
  const endSec = firstItem?.current_period_end ?? legacySub.current_period_end;

  const fallback = createDefaultTrialPeriod();
  return {
    currentPeriodStart: startSec
      ? new Date(startSec * 1000)
      : fallback.currentPeriodStart,
    currentPeriodEnd: endSec
      ? new Date(endSec * 1000)
      : fallback.currentPeriodEnd,
  };
}

export class BillingController {
  private readonly stripe: Stripe | null;

  constructor() {
    this.stripe = process.env.STRIPE_SECRET_KEY
      ? new Stripe(process.env.STRIPE_SECRET_KEY)
      : null;
  }

  getPlans = (_req: Request, res: Response): void => {
    res.status(200).json({
      plans: Object.values(PLAN_CATALOG),
    });
  };

  getSubscription = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        include: { subscription: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      let subscription = business.subscription;
      if (!subscription) {
        const { currentPeriodStart, currentPeriodEnd } =
          createDefaultTrialPeriod();

        subscription = await prisma.subscription.create({
          data: {
            businessId: business.id,
            plan: 'STARTER',
            status: 'TRIALING',
            monthlyLimit: getMonthlyLimitForPlan('STARTER'),
            usedThisPeriod: 0,
            isCustomLimit: false,
            currentPeriodStart,
            currentPeriodEnd,
          },
        });
      }

      res.status(200).json({
        businessId: business.id,
        plan: subscription.plan,
        status: subscription.status,
        monthlyLimit: subscription.monthlyLimit,
        isCustomLimit: subscription.isCustomLimit,
        usedThisPeriod: subscription.usedThisPeriod,
        remainingThisPeriod: Math.max(
          0,
          subscription.monthlyLimit - subscription.usedThisPeriod
        ),
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        stripeCustomerId: subscription.stripeCustomerId,
      });
    } catch (err) {
      next(err);
    }
  };

  createCheckoutSession = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const parsed = checkoutSchema.safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid checkout payload',
          'VALIDATION_ERROR'
        );
      }

      if (!this.stripe) {
        throw AppError.badRequest(
          'Stripe is not configured on this server (missing STRIPE_SECRET_KEY)',
          'STRIPE_NOT_CONFIGURED'
        );
      }

      const priceId = getStripePriceIdForPlan(parsed.data.plan);
      if (!priceId) {
        throw AppError.badRequest(
          `Stripe price ID is not configured for plan ${parsed.data.plan}`,
          'STRIPE_PRICE_NOT_CONFIGURED'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        include: { subscription: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const session = await this.stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: business.subscription?.stripeCustomerId ?? undefined,
        line_items: [{ price: priceId, quantity: 1 }],
        success_url: parsed.data.successUrl,
        cancel_url: parsed.data.cancelUrl,
        client_reference_id: business.id,
        metadata: {
          businessId: business.id,
          plan: parsed.data.plan,
        },
        subscription_data: {
          metadata: {
            businessId: business.id,
            plan: parsed.data.plan,
          },
        },
      });

      res.status(200).json({
        checkoutUrl: session.url,
        sessionId: session.id,
      });
    } catch (err) {
      next(err);
    }
  };

  handleStripeWebhook = async (
    req: RawBodyRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
      let event: Stripe.Event;

      if (webhookSecret && this.stripe) {
        const signature = req.header('stripe-signature');
        if (!signature || !req.rawBody) {
          throw AppError.unauthorized(
            'Missing Stripe signature header or raw body',
            'MISSING_STRIPE_SIGNATURE'
          );
        }

        try {
          event = this.stripe.webhooks.constructEvent(
            req.rawBody,
            signature,
            webhookSecret
          );
        } catch {
          throw AppError.unauthorized(
            'Invalid Stripe webhook signature',
            'INVALID_STRIPE_SIGNATURE'
          );
        }
      } else {
        if (process.env.NODE_ENV === 'production') {
          throw AppError.unauthorized(
            'Stripe webhook verification is not configured',
            'STRIPE_SIGNATURE_MISCONFIGURED'
          );
        }
        logger.warn(
          'STRIPE_WEBHOOK_SECRET not set; accepting unsigned Stripe event in development'
        );
        event = req.body as Stripe.Event;
      }

      // 1. Idempotency deduplication by Stripe event.id
      if (event.id) {
        try {
          await prisma.processedStripeEvent.create({
            data: {
              id: event.id,
              eventType: event.type,
            },
          });
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
          ) {
            logger.info(
              { eventId: event.id, eventType: event.type },
              'Duplicate Stripe event ignored'
            );
            res.status(200).json({ received: true, duplicate: true });
            return;
          }
          throw err;
        }
      }

      const eventCreatedAt =
        typeof event.created === 'number'
          ? new Date(event.created * 1000)
          : new Date();

      switch (event.type) {
        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session;
          const businessId =
            session.metadata?.businessId ?? session.client_reference_id;
          const stripeCustomerId =
            typeof session.customer === 'string'
              ? session.customer
              : session.customer?.id;
          const stripeSubscriptionId =
            typeof session.subscription === 'string'
              ? session.subscription
              : session.subscription?.id;
          const plan =
            (session.metadata?.plan as SubscriptionPlan) || 'STARTER';

          if (businessId) {
            const existing = await prisma.subscription.findUnique({
              where: { businessId },
              select: {
                isCustomLimit: true,
                monthlyLimit: true,
                status: true,
                lastStripeEventAt: true,
              },
            });

            if (
              existing?.lastStripeEventAt &&
              eventCreatedAt < existing.lastStripeEventAt
            ) {
              logger.info(
                { businessId, eventId: event.id },
                'Ignored out-of-order checkout.session.completed event'
              );
              break;
            }

            const { currentPeriodStart, currentPeriodEnd } =
              createDefaultTrialPeriod();

            const nextLimit = existing?.isCustomLimit
              ? existing.monthlyLimit
              : getMonthlyLimitForPlan(plan);

            await prisma.subscription.upsert({
              where: { businessId },
              update: {
                stripeCustomerId,
                stripeSubscriptionId,
                plan,
                status: 'ACTIVE',
                monthlyLimit: nextLimit,
                usedThisPeriod: 0,
                lastStripeEventAt: eventCreatedAt,
              },
              create: {
                businessId,
                stripeCustomerId,
                stripeSubscriptionId,
                plan,
                status: 'ACTIVE',
                monthlyLimit: getMonthlyLimitForPlan(plan),
                usedThisPeriod: 0,
                isCustomLimit: false,
                lastStripeEventAt: eventCreatedAt,
                currentPeriodStart,
                currentPeriodEnd,
              },
            });

            logger.info(
              { businessId, plan, stripeSubscriptionId },
              'Stripe checkout completed; subscription activated'
            );
          }
          break;
        }

        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          const sub = event.data.object as Stripe.Subscription;
          const businessId = sub.metadata?.businessId;
          const stripeCustomerId =
            typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
          const priceId = sub.items?.data?.[0]?.price?.id;
          const plan = getPlanFromStripePriceId(priceId);
          const status =
            event.type === 'customer.subscription.deleted'
              ? 'CANCELED'
              : mapStripeStatus(sub.status);
          const { currentPeriodStart, currentPeriodEnd } =
            extractSubscriptionPeriod(sub);

          const existing = businessId
            ? await prisma.subscription.findUnique({
                where: { businessId },
              })
            : await prisma.subscription.findUnique({
                where: { stripeSubscriptionId: sub.id },
              });

          if (
            existing?.lastStripeEventAt &&
            eventCreatedAt < existing.lastStripeEventAt
          ) {
            logger.info(
              {
                businessId: existing.businessId,
                stripeSubscriptionId: sub.id,
                eventId: event.id,
              },
              'Ignored out-of-order Stripe subscription event'
            );
            break;
          }

          const isNewBillingPeriod =
            existing &&
            currentPeriodStart.getTime() >
              existing.currentPeriodStart.getTime();

          if (businessId) {
            const nextLimit = existing?.isCustomLimit
              ? existing.monthlyLimit
              : getMonthlyLimitForPlan(plan);

            await prisma.subscription.upsert({
              where: { businessId },
              update: {
                stripeCustomerId,
                stripeSubscriptionId: sub.id,
                plan,
                status,
                monthlyLimit: nextLimit,
                ...(isNewBillingPeriod ? { usedThisPeriod: 0 } : {}),
                lastStripeEventAt: eventCreatedAt,
                currentPeriodStart,
                currentPeriodEnd,
              },
              create: {
                businessId,
                stripeCustomerId,
                stripeSubscriptionId: sub.id,
                plan,
                status,
                monthlyLimit: getMonthlyLimitForPlan(plan),
                usedThisPeriod: 0,
                isCustomLimit: false,
                lastStripeEventAt: eventCreatedAt,
                currentPeriodStart,
                currentPeriodEnd,
              },
            });
          } else if (existing) {
            await prisma.subscription.update({
              where: { id: existing.id },
              data: {
                plan,
                status,
                ...(existing.isCustomLimit
                  ? {}
                  : { monthlyLimit: getMonthlyLimitForPlan(plan) }),
                ...(isNewBillingPeriod ? { usedThisPeriod: 0 } : {}),
                lastStripeEventAt: eventCreatedAt,
                currentPeriodStart,
                currentPeriodEnd,
              },
            });
          }

          logger.info(
            { businessId, stripeSubscriptionId: sub.id, plan, status },
            'Stripe subscription synchronized'
          );
          break;
        }

        case 'invoice.payment_failed': {
          const invoice = event.data.object as unknown as {
            subscription?: string | { id: string } | null;
            parent?: {
              subscription_details?: {
                subscription?: string | { id: string } | null;
              };
            };
          };

          const rawSub =
            invoice.parent?.subscription_details?.subscription ??
            invoice.subscription;
          const stripeSubscriptionId =
            typeof rawSub === 'string' ? rawSub : rawSub?.id;

          if (stripeSubscriptionId) {
            await prisma.subscription.updateMany({
              where: {
                stripeSubscriptionId,
                OR: [
                  { lastStripeEventAt: null },
                  { lastStripeEventAt: { lte: eventCreatedAt } },
                ],
              },
              data: {
                status: 'PAST_DUE',
                lastStripeEventAt: eventCreatedAt,
              },
            });

            logger.warn(
              { stripeSubscriptionId },
              'Stripe invoice payment failed; subscription marked PAST_DUE'
            );
          }
          break;
        }

        default:
          logger.info(
            { eventType: event.type },
            'Unhandled Stripe webhook event'
          );
      }

      res.status(200).json({ received: true });
    } catch (err) {
      next(err);
    }
  };
}