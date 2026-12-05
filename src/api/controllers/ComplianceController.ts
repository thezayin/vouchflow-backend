import { NextFunction, Request, Response } from 'express';
import Stripe from 'stripe';
import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  JwtUserPayload,
  maskSecret,
  verifyPassword,
} from '../../shared/auth/authUtils.js';
import { recordContactSuppression } from '../../shared/compliance/contactSuppression.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';

const deleteBusinessSchema = z.object({
  confirmBusinessName: z.string().trim().min(1),
  password: z.string().min(1).optional(),
});

export class ComplianceController {
  private readonly stripe: Stripe | null;

  constructor() {
    this.stripe = process.env.STRIPE_SECRET_KEY
      ? new Stripe(process.env.STRIPE_SECRET_KEY)
      : null;
  }

  exportBusinessData = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;

      if (actor && actor.role === 'STAFF') {
        throw AppError.forbidden(
          'Only business owners or Super-Admins can export full tenant data',
          'OWNER_ROLE_REQUIRED'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        include: {
          subscription: true,
          users: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              createdAt: true,
              updatedAt: true,
            },
          },
          customers: {
            orderBy: { createdAt: 'asc' },
          },
          reviewRequests: {
            orderBy: { createdAt: 'asc' },
          },
          activityLogs: {
            orderBy: { createdAt: 'desc' },
            take: 1000,
          },
        },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      await prisma.activityLog.create({
        data: {
          businessId,
          eventType: 'GDPR_DATA_EXPORTED',
          payload: {
            actorUserId: actor?.userId ?? null,
            actorRole: actor?.role ?? 'API_KEY',
            customerCount: business.customers.length,
            requestCount: business.reviewRequests.length,
          },
        },
      });

      res.setHeader(
        'Content-Disposition',
        `attachment; filename="vouchflow-export-${business.id}.json"`
      );
      res.status(200).json({
        exportedAt: new Date().toISOString(),
        business: {
          id: business.id,
          name: business.name,
          reviewUrl: business.reviewUrl,
          defaultChannel: business.defaultChannel,
          cooldownDays: business.cooldownDays,
          messageTemplate: business.messageTemplate,
          apiKeyMasked: maskSecret(business.apiKey),
          webhookSecretMasked: maskSecret(business.webhookSecret),
          createdAt: business.createdAt,
          updatedAt: business.updatedAt,
        },
        subscription: business.subscription,
        users: business.users,
        customers: business.customers,
        reviewRequests: business.reviewRequests,
        activityLogs: business.activityLogs,
      });
    } catch (err) {
      next(err);
    }
  };

  exportCustomerData = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const customerId = req.params.customerId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;

      const customer = await prisma.customer.findFirst({
        where: { id: customerId, businessId },
        include: {
          reviewRequests: {
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      if (!customer) {
        throw AppError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
      }

      await prisma.activityLog.create({
        data: {
          businessId,
          eventType: 'GDPR_CUSTOMER_EXPORTED',
          payload: {
            customerId: customer.id,
            actorUserId: actor?.userId ?? null,
            actorRole: actor?.role ?? 'API_KEY',
          },
        },
      });

      res.status(200).json({
        exportedAt: new Date().toISOString(),
        customer: {
          id: customer.id,
          businessId: customer.businessId,
          name: customer.name,
          phoneNumber: customer.phoneNumber,
          email: customer.email,
          smsOptedOut: customer.smsOptedOut,
          emailOptedOut: customer.emailOptedOut,
          createdAt: customer.createdAt,
          updatedAt: customer.updatedAt,
        },
        reviewRequests: customer.reviewRequests,
      });
    } catch (err) {
      next(err);
    }
  };

  eraseCustomerData = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const customerId = req.params.customerId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;

      const customer = await prisma.customer.findFirst({
        where: { id: customerId, businessId },
        select: {
          id: true,
          phoneNumber: true,
          email: true,
        },
      });

      if (!customer) {
        throw AppError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
      }

      await prisma.$transaction(async (tx) => {
        if (customer.phoneNumber) {
          await recordContactSuppression(
            {
              businessId,
              channel: 'SMS',
              normalizedContact: customer.phoneNumber,
              reason: 'GDPR_ERASED',
            },
            tx
          );
        }

        if (customer.email) {
          await recordContactSuppression(
            {
              businessId,
              channel: 'EMAIL',
              normalizedContact: customer.email,
              reason: 'GDPR_ERASED',
            },
            tx
          );
        }

        // Scrub any historical ActivityLog payloads referencing this customer
        await tx.$executeRaw`
          UPDATE "ActivityLog"
          SET "payload" = jsonb_build_object(
            'customerId', ${customer.id},
            'anonymized', true
          )
          WHERE "businessId" = ${businessId}
            AND "payload"->>'customerId' = ${customer.id}
        `;

        await tx.reviewRequest.deleteMany({
          where: { customerId: customer.id, businessId },
        });
        await tx.customer.delete({
          where: { id: customer.id },
        });
        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'GDPR_CUSTOMER_ERASED',
            payload: {
              erasedCustomerId: customer.id,
              actorUserId: actor?.userId ?? null,
              actorRole: actor?.role ?? 'API_KEY',
            },
          },
        });
      });

      res.status(200).json({
        deleted: true,
        customerId: customer.id,
        message: 'Customer personal data and request history permanently erased.',
      });
    } catch (err) {
      next(err);
    }
  };

  deleteBusinessAccount = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;

      if (!actor || (actor.role !== 'OWNER' && actor.role !== 'SUPER_ADMIN')) {
        throw AppError.forbidden(
          'Only the business owner or a Super-Admin can permanently delete a business account',
          'OWNER_ROLE_REQUIRED'
        );
      }

      const parsed = deleteBusinessSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'confirmBusinessName is required to delete a business',
          'VALIDATION_ERROR'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        include: { subscription: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      if (parsed.data.confirmBusinessName !== business.name) {
        throw AppError.badRequest(
          'Confirmation business name does not match',
          'CONFIRMATION_NAME_MISMATCH'
        );
      }

      if (actor.role === 'OWNER') {
        if (!parsed.data.password) {
          throw AppError.badRequest(
            'Current password is required to confirm business deletion',
            'PASSWORD_REQUIRED'
          );
        }

        const ownerRecord = await prisma.user.findUnique({
          where: { id: actor.userId },
          select: { passwordHash: true, businessId: true },
        });

        if (!ownerRecord || ownerRecord.businessId !== business.id) {
          throw AppError.forbidden(
            'Credentials do not have access to this business',
            'TENANT_MISMATCH'
          );
        }

        const validPassword = await verifyPassword(
          parsed.data.password,
          ownerRecord.passwordHash
        );
        if (!validPassword) {
          throw AppError.unauthorized(
            'Invalid password confirmation',
            'INVALID_CREDENTIALS'
          );
        }
      }

      // Abort deletion if active Stripe subscription cancellation fails
      if (this.stripe && business.subscription?.stripeSubscriptionId) {
        try {
          await this.stripe.subscriptions.cancel(
            business.subscription.stripeSubscriptionId
          );
        } catch (stripeErr) {
          logger.error(
            {
              event: 'compliance.business.stripe_cancel_failed',
              businessId: business.id,
              stripeSubscriptionId: business.subscription.stripeSubscriptionId,
              err: stripeErr,
            },
            'Aborting business deletion because Stripe subscription cancellation failed'
          );
          throw new AppError(
            'Unable to cancel active Stripe subscription. Business deletion aborted so billing does not continue.',
            502,
            'STRIPE_CANCEL_FAILED'
          );
        }
      }

      await prisma.business.delete({
        where: { id: business.id },
      });

      logger.warn(
        {
          event: 'compliance.business.deleted',
          deletedBusinessId: business.id,
          actorUserId: actor.userId,
          actorRole: actor.role,
        },
        'Business and all associated tenant records permanently deleted'
      );

      res.status(200).json({
        deleted: true,
        businessId: business.id,
        message: 'Business, users, customers, and all associated records permanently deleted.',
      });
    } catch (err) {
      next(err);
    }
  };
}