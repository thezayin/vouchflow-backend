import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { DispatchReviewUseCase } from '../../domain/use-cases/DispatchReviewUseCase.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  releaseQuotaSlots,
  reserveQuotaSlots,
} from '../../shared/billing/quotaService.js';
import {
  recordContactSuppression,
  removeContactSuppression,
} from '../../shared/compliance/contactSuppression.js';
import { AppError } from '../../shared/errors/AppError.js';

const updatePreferencesSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    smsOptedOut: z.boolean().optional(),
    emailOptedOut: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.smsOptedOut !== undefined ||
      data.emailOptedOut !== undefined,
    { message: 'At least one field (name, smsOptedOut, emailOptedOut) must be provided' }
  );

const bulkRecipientSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  phoneNumber: z.string().trim().optional(),
  email: z.string().trim().optional(),
  channelOverride: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
});

const bulkDispatchSchema = z.object({
  recipients: z.array(bulkRecipientSchema).min(1).max(100),
  delayMinutes: z.number().int().min(0).max(10_080).optional(),
});

export class CustomerController {
  constructor(private readonly dispatchReviewUseCase: DispatchReviewUseCase) {}

  listCustomers = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const skip = (page - 1) * limit;
      const search =
        typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const filter =
        typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';

      const andClauses: Array<Record<string, unknown>> = [];

      if (search) {
        andClauses.push({
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { phoneNumber: { contains: search } },
            { email: { contains: search, mode: 'insensitive' as const } },
          ],
        });
      }

      if (filter === 'opted_out') {
        andClauses.push({
          OR: [{ smsOptedOut: true }, { emailOptedOut: true }],
        });
      } else if (filter === 'subscribed') {
        andClauses.push({ smsOptedOut: false, emailOptedOut: false });
      }

      const where = {
        businessId,
        ...(andClauses.length > 0 ? { AND: andClauses } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.customer.findMany({
          where,
          include: {
            _count: {
              select: { reviewRequests: true },
            },
          },
          orderBy: { updatedAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.customer.count({ where }),
      ]);

      res.status(200).json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        items: items.map((c) => ({
          id: c.id,
          name: c.name,
          phoneNumber: c.phoneNumber,
          email: c.email,
          smsOptedOut: c.smsOptedOut,
          emailOptedOut: c.emailOptedOut,
          reviewRequestCount: c._count.reviewRequests,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  };

  updateCustomerPreferences = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const customerId = req.params.customerId as string;

      const parsed = updatePreferencesSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid customer preferences payload',
          'VALIDATION_ERROR'
        );
      }

      const existing = await prisma.customer.findFirst({
        where: { id: customerId, businessId },
      });

      if (!existing) {
        throw AppError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const customer = await tx.customer.update({
          where: { id: existing.id },
          data: {
            ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
            ...(parsed.data.smsOptedOut !== undefined
              ? { smsOptedOut: parsed.data.smsOptedOut }
              : {}),
            ...(parsed.data.emailOptedOut !== undefined
              ? { emailOptedOut: parsed.data.emailOptedOut }
              : {}),
          },
        });

        if (parsed.data.smsOptedOut === true && customer.phoneNumber) {
          await recordContactSuppression(
            {
              businessId,
              channel: 'SMS',
              normalizedContact: customer.phoneNumber,
              reason: 'MANUAL_OPT_OUT',
            },
            tx
          );
        } else if (parsed.data.smsOptedOut === false && customer.phoneNumber) {
          await removeContactSuppression(
            {
              businessId,
              channel: 'SMS',
              normalizedContact: customer.phoneNumber,
            },
            tx
          );
        }

        if (parsed.data.emailOptedOut === true && customer.email) {
          await recordContactSuppression(
            {
              businessId,
              channel: 'EMAIL',
              normalizedContact: customer.email,
              reason: 'MANUAL_OPT_OUT',
            },
            tx
          );
        } else if (parsed.data.emailOptedOut === false && customer.email) {
          await removeContactSuppression(
            {
              businessId,
              channel: 'EMAIL',
              normalizedContact: customer.email,
            },
            tx
          );
        }

        // Store only non-PII preference flags in ActivityLog
        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'CUSTOMER_PREFERENCES_UPDATED',
            payload: {
              customerId: customer.id,
              smsOptedOut: customer.smsOptedOut,
              emailOptedOut: customer.emailOptedOut,
              nameUpdated: parsed.data.name !== undefined,
              requestId: req.header('x-request-id') ?? null,
            },
          },
        });

        return customer;
      });

      res.status(200).json({ customer: updated });
    } catch (err) {
      next(err);
    }
  };

  bulkDispatchReviews = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const correlationId = req.header('x-request-id');

      const parsed = bulkDispatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid bulk dispatch payload',
          'VALIDATION_ERROR'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const totalRequested = parsed.data.recipients.length;
      await reserveQuotaSlots(business.id, totalRequested);

      const results: Array<{
        index: number;
        status: 'QUEUED' | 'SKIPPED_COOLDOWN' | 'FAILED';
        requestId?: string;
        code?: string;
        message?: string;
      }> = [];

      let queued = 0;
      let skippedCooldown = 0;
      let failed = 0;

      for (let i = 0; i < totalRequested; i++) {
        const recipient = parsed.data.recipients[i];
        try {
          const dispatched = await this.dispatchReviewUseCase.execute({
            businessId: business.id,
            customerName: recipient.name,
            phoneNumber: recipient.phoneNumber,
            email: recipient.email,
            channelOverride: recipient.channelOverride,
            delayMinutes: parsed.data.delayMinutes,
            requestId: correlationId,
            quotaAlreadyReserved: true,
          });
          queued++;
          results.push({
            index: i,
            status: 'QUEUED',
            requestId: dispatched.requestId,
          });
        } catch (err) {
          const appErr = err as { code?: string; message?: string };
          if (appErr.code === 'CUSTOMER_IN_COOLDOWN_PERIOD') {
            skippedCooldown++;
            results.push({
              index: i,
              status: 'SKIPPED_COOLDOWN',
              code: appErr.code,
              message: appErr.message,
            });
          } else {
            failed++;
            results.push({
              index: i,
              status: 'FAILED',
              code: appErr.code || 'DISPATCH_ERROR',
              message: appErr.message || 'Failed to dispatch recipient',
            });
          }
        }
      }

      const unusedSlots = skippedCooldown + failed;
      if (unusedSlots > 0) {
        await releaseQuotaSlots(business.id, unusedSlots).catch(
          () => undefined
        );
      }

      res.status(200).json({
        summary: {
          total: totalRequested,
          queued,
          skippedCooldown,
          failed,
        },
        results,
      });
    } catch (err) {
      next(err);
    }
  };
}