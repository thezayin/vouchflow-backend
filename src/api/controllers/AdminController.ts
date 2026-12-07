import {
  executeRedisCliCommand,
  getRedisOverviewAndMetrics,
  getRedisSecurityAndClients,
  getRedisSlowlog,
  inspectRedisKey,
  mutateRedisKey,
  resetRedisSlowlog,
  scanRedisKeys,
  updateRedisEvictionPolicy,
} from "../../shared/ops/redisControlService.js";
import {
  cancelPostgresBackend,
  executeAdminSql,
  exportDatabaseSnapshot,
  getDataApiAndMaskingConfig,
  getDatabaseRoles,
  getPostgresMonitoring,
  getSchemasAndMigrations,
  issueScopedDataToken,
  runDatabaseMaintenance,
  updateDataMaskingConfig,
} from "../../shared/ops/postgresControlService.js";
import { getPlatformFeatureFlags, getReviewQueueStats, runReviewQueueAction, updatePlatformFeatureFlags } from '../../shared/ops/opsConfigStore.js';
import { PLAN_CATALOG } from '../../shared/billing/planConfig.js';
import { listRuntimeErrors } from '../../shared/errors/runtimeErrorStore.js';
import { getProviderPauseState, setProviderPauseState } from '../../shared/ops/providerControlStore.js';
import { renderMessageTemplate } from '../../infrastructure/messaging/MessageDispatchers.js';
import { redisConnection } from '../../infrastructure/queues/redisConnection.js';
import crypto from 'node:crypto';
import {
  RequestStatus,
  SubscriptionPlan,
  SubscriptionStatus,
} from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { JwtUserPayload, maskSecret } from '../../shared/auth/authUtils.js';
import {
  createDefaultTrialPeriod,
  getMonthlyLimitForPlan,
} from '../../shared/billing/planConfig.js';
import { AppError } from '../../shared/errors/AppError.js';

const PLAN_VALUES = ['INDIVIDUAL', 'STARTER', 'PRO', 'AGENCY'] as const;

const updateSubscriptionSchema = z
  .object({
    plan: z.enum(PLAN_VALUES).optional(),
    status: z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED']).optional(),
    monthlyLimit: z.number().int().min(0).max(1_000_000).optional(),
    resetCustomLimit: z.boolean().optional(),
    extendDays: z.number().int().min(1).max(365).optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .refine(
    (data) =>
      data.plan !== undefined ||
      data.status !== undefined ||
      data.monthlyLimit !== undefined ||
      data.resetCustomLimit !== undefined ||
      data.extendDays !== undefined,
    { message: 'At least one subscription field must be provided' }
  );

const bulkUpdateLimitsSchema = z
  .object({
    businessIds: z.array(z.string().uuid()).min(1).max(500).optional(),
    plan: z.enum(PLAN_VALUES).optional(),
    monthlyLimit: z.number().int().min(0).max(1_000_000),
    markAsCustom: z.boolean().default(true),
    preserveExistingCustomLimits: z.boolean().default(false),
    reason: z.string().trim().max(300).optional(),
  })
  .refine(
    (data) => Boolean(data.businessIds?.length || data.plan),
    { message: 'Provide either businessIds or a target plan' }
  );

const SENSITIVE_AUDIT_KEYS = new Set([
  'email',
  'adminEmail',
  'phoneNumber',
  'password',
  'passwordHash',
  'token',
  'secret',
  'apiKey',
  'webhookSecret',
  'code',
]);

export function sanitizeAuditPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeAuditPayload);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_AUDIT_KEYS.has(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeAuditPayload(val);
      }
    }
    return out;
  }
  return value;
}

export class AdminController {
  getPlatformOverview = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const [
        totalBusinesses,
        totalUsers,
        totalCustomers,
        subscriptionsByPlan,
        subscriptionsByStatus,
        requestsByStatus,
        recentAuthEvents,
      ] = await Promise.all([
        prisma.business.count(),
        prisma.user.count(),
        prisma.customer.count(),
        prisma.subscription.groupBy({
          by: ['plan'],
          _count: { _all: true },
        }),
        prisma.subscription.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        prisma.reviewRequest.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        prisma.activityLog.groupBy({
          by: ['eventType'],
          where: {
            createdAt: { gte: since24h },
            eventType: {
              in: [
                'OWNER_SIGNUP_INITIATED',
                'OWNER_SESSION_AUTHENTICATED',
                'OWNER_PASSWORD_RESET',
                'BUSINESS_KEYS_ROTATED',
              ],
            },
          },
          _count: { _all: true },
        }),
      ]);

      const planCounts: Record<SubscriptionPlan, number> = {
        INDIVIDUAL: 0,
        STARTER: 0,
        PRO: 0,
        AGENCY: 0,
      };
      for (const row of subscriptionsByPlan) {
        planCounts[row.plan] = row._count._all;
      }

      const subscriptionStatusCounts: Record<SubscriptionStatus, number> = {
        TRIALING: 0,
        ACTIVE: 0,
        PAST_DUE: 0,
        CANCELED: 0,
      };
      for (const row of subscriptionsByStatus) {
        subscriptionStatusCounts[row.status] = row._count._all;
      }

      const requestStatusCounts: Record<RequestStatus, number> = {
        QUEUED: 0,
        PROCESSING: 0,
        SENT: 0,
        FAILED: 0,
        DEAD_LETTER: 0,
      };
      for (const row of requestsByStatus) {
        requestStatusCounts[row.status] = row._count._all;
      }

      const totalRequests = Object.values(requestStatusCounts).reduce(
        (sum, count) => sum + count,
        0
      );
      const completedAttempts =
        requestStatusCounts.SENT +
        requestStatusCounts.FAILED +
        requestStatusCounts.DEAD_LETTER;
      const deliveryRatePercent =
        completedAttempts > 0
          ? Number(
              ((requestStatusCounts.SENT / completedAttempts) * 100).toFixed(2)
            )
          : 0;

      const authActivity24h = {
        signupsInitiated: 0,
        sessionsAuthenticated: 0,
        passwordResets: 0,
        keyRotations: 0,
      };
      for (const row of recentAuthEvents) {
        if (row.eventType === 'OWNER_SIGNUP_INITIATED') {
          authActivity24h.signupsInitiated = row._count._all;
        } else if (row.eventType === 'OWNER_SESSION_AUTHENTICATED') {
          authActivity24h.sessionsAuthenticated = row._count._all;
        } else if (row.eventType === 'OWNER_PASSWORD_RESET') {
          authActivity24h.passwordResets = row._count._all;
        } else if (row.eventType === 'BUSINESS_KEYS_ROTATED') {
          authActivity24h.keyRotations = row._count._all;
        }
      }

      res.status(200).json({
        totals: {
          businesses: totalBusinesses,
          users: totalUsers,
          customers: totalCustomers,
          reviewRequests: totalRequests,
          deliveryRatePercent,
        },
        subscriptions: {
          byPlan: planCounts,
          byStatus: subscriptionStatusCounts,
        },
        reviewRequestsByStatus: requestStatusCounts,
        authActivity24h,
      });
    } catch (err) {
      next(err);
    }
  };

  listBusinesses = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const skip = (page - 1) * limit;
      const search =
        typeof req.query.search === 'string' ? req.query.search.trim() : '';

      const where = search
        ? {
            name: {
              contains: search,
              mode: 'insensitive' as const,
            },
          }
        : {};

      const [businesses, total] = await Promise.all([
        prisma.business.findMany({
          where,
          include: {
            subscription: true,
            users: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                isSuspended: true,
                suspendedReason: true,
                lastLoginAt: true,
                lastLoginIp: true,
                lastLoginCountry: true,
                lastLoginCity: true,
                lastLoginUserAgent: true,
                createdAt: true,
              },
            },
            _count: {
              select: {
                customers: true,
                reviewRequests: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.business.count({ where }),
      ]);

      const items = businesses.map((business) => ({
        id: business.id,
        name: business.name,
        reviewUrl: business.reviewUrl,
        defaultChannel: business.defaultChannel,
        cooldownDays: business.cooldownDays,
        isSuspended: business.isSuspended,
        suspendedReason: business.suspendedReason,
        suspendedAt: business.suspendedAt,
        apiKeyMasked: maskSecret(business.apiKey),
        webhookSecretMasked: maskSecret(business.webhookSecret),
        createdAt: business.createdAt,
        users: business.users,
        subscription: business.subscription
          ? {
              plan: business.subscription.plan,
              status: business.subscription.status,
              monthlyLimit: business.subscription.monthlyLimit,
              usedThisPeriod: business.subscription.usedThisPeriod,
              isCustomLimit: business.subscription.isCustomLimit,
              currentPeriodStart: business.subscription.currentPeriodStart,
              currentPeriodEnd: business.subscription.currentPeriodEnd,
              stripeCustomerId: business.subscription.stripeCustomerId,
            }
          : null,
        counts: business._count,
      }));

      res.status(200).json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        items,
      });
    } catch (err) {
      next(err);
    }
  };

  updateBusinessSubscription = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const parsed = updateSubscriptionSchema.safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid subscription update payload',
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

      const {
        plan,
        status,
        monthlyLimit,
        resetCustomLimit,
        extendDays,
        reason,
      } = parsed.data;
      const defaultPeriod = createDefaultTrialPeriod();

      const nextPlan: SubscriptionPlan =
        plan ?? business.subscription?.plan ?? 'STARTER';
      const nextStatus: SubscriptionStatus =
        status ?? business.subscription?.status ?? 'ACTIVE';

      let nextIsCustomLimit = business.subscription?.isCustomLimit ?? false;
      let nextLimit: number;

      if (monthlyLimit !== undefined) {
        nextLimit = monthlyLimit;
        nextIsCustomLimit = true;
      } else if (resetCustomLimit) {
        nextLimit = getMonthlyLimitForPlan(nextPlan);
        nextIsCustomLimit = false;
      } else if (plan && !nextIsCustomLimit) {
        nextLimit = getMonthlyLimitForPlan(plan);
      } else {
        nextLimit =
          business.subscription?.monthlyLimit ??
          getMonthlyLimitForPlan(nextPlan);
      }

      const now = new Date();
      const basePeriodEnd =
        business.subscription?.currentPeriodEnd &&
        business.subscription.currentPeriodEnd > now
          ? business.subscription.currentPeriodEnd
          : now;

      const nextPeriodEnd = extendDays
        ? new Date(basePeriodEnd.getTime() + extendDays * 24 * 60 * 60 * 1000)
        : (business.subscription?.currentPeriodEnd ??
          defaultPeriod.currentPeriodEnd);

      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const previousLimit = business.subscription?.monthlyLimit ?? null;

      const updatedSubscription = await prisma.$transaction(async (tx) => {
        const sub = await tx.subscription.upsert({
          where: { businessId: business.id },
          update: {
            plan: nextPlan,
            status: nextStatus,
            monthlyLimit: nextLimit,
            isCustomLimit: nextIsCustomLimit,
            ...(extendDays
              ? {
                  currentPeriodStart: now,
                  currentPeriodEnd: nextPeriodEnd,
                  usedThisPeriod: 0,
                }
              : { currentPeriodEnd: nextPeriodEnd }),
          },
          create: {
            businessId: business.id,
            plan: nextPlan,
            status: nextStatus,
            monthlyLimit: nextLimit,
            usedThisPeriod: 0,
            isCustomLimit: nextIsCustomLimit,
            currentPeriodStart: defaultPeriod.currentPeriodStart,
            currentPeriodEnd: nextPeriodEnd,
          },
        });

        await tx.activityLog.create({
          data: {
            businessId: business.id,
            eventType: 'ADMIN_SUBSCRIPTION_UPDATED',
            payload: {
              adminUserId: adminUser?.userId ?? null,
              adminEmail: adminUser?.email ?? null,
              previousLimit,
              newLimit: nextLimit,
              isCustomLimit: nextIsCustomLimit,
              quotaReset: Boolean(extendDays),
              reason: reason ?? null,
              changes: parsed.data,
            },
          },
        });

        return sub;
      });

      res.status(200).json({
        businessId: business.id,
        subscription: updatedSubscription,
      });
    } catch (err) {
      next(err);
    }
  };

  bulkUpdateLimits = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = bulkUpdateLimitsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid bulk limit update payload',
          'VALIDATION_ERROR'
        );
      }

      const {
        businessIds,
        plan,
        monthlyLimit,
        markAsCustom,
        preserveExistingCustomLimits,
        reason,
      } = parsed.data;

      const targets = await prisma.subscription.findMany({
        where: {
          ...(businessIds ? { businessId: { in: businessIds } } : {}),
          ...(plan ? { plan } : {}),
          ...(preserveExistingCustomLimits ? { isCustomLimit: false } : {}),
        },
        select: {
          businessId: true,
          plan: true,
          monthlyLimit: true,
          isCustomLimit: true,
        },
      });

      if (targets.length === 0) {
        res.status(200).json({
          updatedCount: 0,
          monthlyLimit,
          businessIds: [],
        });
        return;
      }

      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const targetBusinessIds = targets.map((t) => t.businessId);

      await prisma.$transaction(async (tx) => {
        await tx.subscription.updateMany({
          where: { businessId: { in: targetBusinessIds } },
          data: {
            monthlyLimit,
            isCustomLimit: markAsCustom,
          },
        });

        await tx.activityLog.createMany({
          data: targets.map((target) => ({
            businessId: target.businessId,
            eventType: 'ADMIN_BULK_LIMIT_UPDATED',
            payload: {
              adminUserId: adminUser?.userId ?? null,
              adminEmail: adminUser?.email ?? null,
              previousLimit: target.monthlyLimit,
              newLimit: monthlyLimit,
              isCustomLimit: markAsCustom,
              reason: reason ?? null,
            },
          })),
        });
      });

      res.status(200).json({
        updatedCount: targets.length,
        monthlyLimit,
        isCustomLimit: markAsCustom,
        businessIds: targetBusinessIds,
      });
    } catch (err) {
      next(err);
    }
  };

  listGlobalDeadLetters = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const skip = (page - 1) * limit;

      const where = {
        status: {
          in: ['DEAD_LETTER', 'FAILED'] as RequestStatus[],
        },
      };

      const [items, total] = await Promise.all([
        prisma.reviewRequest.findMany({
          where,
          include: {
            business: {
              select: {
                id: true,
                name: true,
              },
            },
            customer: {
              select: {
                id: true,
                name: true,
                phoneNumber: true,
                email: true,
                smsOptedOut: true,
                emailOptedOut: true,
              },
            },
          },
          orderBy: { updatedAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.reviewRequest.count({ where }),
      ]);

      res.status(200).json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        items,
      });
    } catch (err) {
      next(err);
    }
  };

  listAuditLogs = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
      const skip = (page - 1) * limit;
      const eventType =
        typeof req.query.eventType === 'string'
          ? req.query.eventType.trim()
          : '';
      const businessId =
        typeof req.query.businessId === 'string'
          ? req.query.businessId.trim()
          : '';

      const where = {
        ...(eventType ? { eventType } : {}),
        ...(businessId ? { businessId } : {}),
      };

      const [logs, total] = await Promise.all([
        prisma.activityLog.findMany({
          where,
          include: {
            business: {
              select: {
                id: true,
                name: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.activityLog.count({ where }),
      ]);

      res.status(200).json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        items: logs.map((entry) => ({
          id: entry.id,
          businessId: entry.businessId,
          businessName: entry.business?.name ?? 'Unknown Tenant',
          eventType: entry.eventType,
          payload: sanitizeAuditPayload(entry.payload),
          createdAt: entry.createdAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  };

  updateBusinessSuspension = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const parsed = z
        .object({
          isSuspended: z.boolean(),
          reason: z.string().trim().max(300).optional(),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid business suspension payload',
          'VALIDATION_ERROR'
        );
      }

      const existing = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true, name: true },
      });
      if (!existing) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const { isSuspended, reason } = parsed.data;

      const updated = await prisma.$transaction(async (tx) => {
        const biz = await tx.business.update({
          where: { id: businessId },
          data: {
            isSuspended,
            suspendedReason: isSuspended ? (reason ?? 'Suspended by platform administrator') : null,
            suspendedAt: isSuspended ? new Date() : null,
          },
          select: {
            id: true,
            name: true,
            isSuspended: true,
            suspendedReason: true,
            suspendedAt: true,
          },
        });

        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'ADMIN_BUSINESS_SUSPENSION_UPDATED',
            payload: {
              adminUserId: adminUser?.userId ?? null,
              isSuspended,
              reason: biz.suspendedReason,
            },
          },
        });

        return biz;
      });

      res.status(200).json({ business: updated });
    } catch (err) {
      next(err);
    }
  };

  updateUserSuspension = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.params.userId as string;
      const parsed = z
        .object({
          isSuspended: z.boolean(),
          reason: z.string().trim().max(300).optional(),
          revokeSessions: z.boolean().optional(),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid user suspension payload',
          'VALIDATION_ERROR'
        );
      }

      const targetUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, role: true, businessId: true },
      });
      if (!targetUser) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }
      if (targetUser.role === 'SUPER_ADMIN') {
        throw AppError.forbidden(
          'Super-Admin accounts cannot be suspended via this endpoint',
          'CANNOT_SUSPEND_SUPER_ADMIN'
        );
      }

      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const { isSuspended, reason, revokeSessions } = parsed.data;

      const updated = await prisma.$transaction(async (tx) => {
        const user = await tx.user.update({
          where: { id: userId },
          data: {
            isSuspended,
            suspendedReason: isSuspended
              ? (reason ?? 'Suspended by platform administrator')
              : null,
            suspendedAt: isSuspended ? new Date() : null,
            ...(revokeSessions ? { tokenVersion: { increment: 1 } } : {}),
          },
          select: {
            id: true,
            email: true,
            name: true,
            isSuspended: true,
            suspendedReason: true,
            suspendedAt: true,
          },
        });

        if (targetUser.businessId) {
          await tx.activityLog.create({
            data: {
              businessId: targetUser.businessId,
              eventType: 'ADMIN_USER_SUSPENSION_UPDATED',
              payload: {
                adminUserId: adminUser?.userId ?? null,
                targetUserId: user.id,
                targetUserEmail: user.email,
                isSuspended,
                reason: user.suspendedReason,
                sessionsRevoked: Boolean(revokeSessions),
              },
            },
          });
        }

        return user;
      });

      res.status(200).json({ user: updated });
    } catch (err) {
      next(err);
    }
  };

  listAccessRules = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const rules = await prisma.accessBlockRule.findMany({
        orderBy: { createdAt: 'desc' },
      });
      res.status(200).json({ items: rules });
    } catch (err) {
      next(err);
    }
  };

  upsertAccessRule = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = z
        .object({
          type: z.enum(['COUNTRY', 'CITY', 'IP']),
          value: z.string().trim().min(2).max(120),
          countryCode: z.string().trim().length(2).optional(),
          reason: z.string().trim().max(300).optional(),
          expiresInHours: z.number().int().min(1).max(8760).optional(),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid access block rule payload',
          'VALIDATION_ERROR'
        );
      }

      const normalizedValue =
        parsed.data.type === 'COUNTRY'
          ? parsed.data.value.toUpperCase()
          : parsed.data.value;
      const normalizedCountryCode = parsed.data.countryCode
        ? parsed.data.countryCode.toUpperCase()
        : null;
      const expiresAt = parsed.data.expiresInHours
        ? new Date(Date.now() + parsed.data.expiresInHours * 60 * 60 * 1000)
        : null;
      const adminUser = res.locals.user as JwtUserPayload | undefined;

      const rule = await prisma.accessBlockRule.upsert({
        where: {
          type_value: {
            type: parsed.data.type,
            value: normalizedValue,
          },
        },
        update: {
          countryCode: normalizedCountryCode,
          reason: parsed.data.reason ?? null,
          expiresAt,
          createdByAdminId: adminUser?.userId ?? null,
        },
        create: {
          type: parsed.data.type,
          value: normalizedValue,
          countryCode: normalizedCountryCode,
          reason: parsed.data.reason ?? null,
          expiresAt,
          createdByAdminId: adminUser?.userId ?? null,
        },
      });

      res.status(201).json({ rule });
    } catch (err) {
      next(err);
    }
  };

  deleteAccessRule = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const ruleId = req.params.ruleId as string;
      const existing = await prisma.accessBlockRule.findUnique({
        where: { id: ruleId },
      });
      if (!existing) {
        throw AppError.notFound('Access rule not found', 'ACCESS_RULE_NOT_FOUND');
      }

      await prisma.accessBlockRule.delete({
        where: { id: ruleId },
      });

      res.status(200).json({ deletedId: ruleId });
    } catch (err) {
      next(err);
    }
  };

  browseTable = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const table = String(req.params.table || '').trim();
      const q = String(req.query.q || '').trim();
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 25)));
      const skip = (page - 1) * pageSize;

      const sanitizeRows = (rows: Record<string, unknown>[]) =>
        rows.map((row) => {
          const copy = { ...row };
          if ('passwordHash' in copy) copy.passwordHash = '[REDACTED]';
          if ('codeHash' in copy) copy.codeHash = '[REDACTED]';
          if (typeof copy.apiKey === 'string') copy.apiKey = maskSecret(copy.apiKey);
          if (typeof copy.webhookSecret === 'string') copy.webhookSecret = maskSecret(copy.webhookSecret);
          return copy;
        });

      switch (table) {
        case 'Business': {
          const where = q
            ? { OR: [{ id: { contains: q, mode: 'insensitive' as const } }, { name: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.business.count({ where }),
            prisma.business.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'Subscription': {
          const where = q
            ? { OR: [{ businessId: { contains: q, mode: 'insensitive' as const } }, { stripeCustomerId: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.subscription.count({ where }),
            prisma.subscription.findMany({ where, orderBy: { updatedAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'User': {
          const where = q
            ? { OR: [{ email: { contains: q, mode: 'insensitive' as const } }, { name: { contains: q, mode: 'insensitive' as const } }, { id: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.user.count({ where }),
            prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'AuthVerificationCode': {
          const where = q ? { email: { contains: q, mode: 'insensitive' as const } } : {};
          const [total, rows] = await Promise.all([
            prisma.authVerificationCode.count({ where }),
            prisma.authVerificationCode.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'Customer': {
          const where = q
            ? { OR: [{ email: { contains: q, mode: 'insensitive' as const } }, { phoneNumber: { contains: q, mode: 'insensitive' as const } }, { name: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.customer.count({ where }),
            prisma.customer.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'ContactSuppression': {
          const where = q
            ? { OR: [{ businessId: { contains: q, mode: 'insensitive' as const } }, { reason: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.contactSuppression.count({ where }),
            prisma.contactSuppression.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'ProcessedStripeEvent': {
          const where = q
            ? { OR: [{ id: { contains: q, mode: 'insensitive' as const } }, { eventType: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.processedStripeEvent.count({ where }),
            prisma.processedStripeEvent.findMany({ where, orderBy: { processedAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'ReviewRequest': {
          const where = q
            ? { OR: [{ id: { contains: q, mode: 'insensitive' as const } }, { businessId: { contains: q, mode: 'insensitive' as const } }, { customerId: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.reviewRequest.count({ where }),
            prisma.reviewRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'ActivityLog': {
          const where = q
            ? { OR: [{ eventType: { contains: q, mode: 'insensitive' as const } }, { errorMessage: { contains: q, mode: 'insensitive' as const } }, { businessId: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.activityLog.count({ where }),
            prisma.activityLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        case 'AccessBlockRule': {
          const where = q
            ? { OR: [{ value: { contains: q, mode: 'insensitive' as const } }, { reason: { contains: q, mode: 'insensitive' as const } }] }
            : {};
          const [total, rows] = await Promise.all([
            prisma.accessBlockRule.count({ where }),
            prisma.accessBlockRule.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: pageSize }),
          ]);
          res.status(200).json({ table, page, pageSize, total, rows: sanitizeRows(rows) });
          return;
        }
        default:
          throw AppError.badRequest(`Unsupported table: ${table}`, 'INVALID_TABLE_NAME');
      }
    } catch (err) {
      next(err);
    }
  };

  lookupCustomer = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q) {
        throw AppError.badRequest('Query parameter q is required', 'MISSING_QUERY');
      }

      const normalizedEmail = q.toLowerCase();
      const emailHash = crypto.createHash('sha256').update(normalizedEmail).digest('hex');
      const phoneHash = crypto.createHash('sha256').update(q).digest('hex');

      const [customers, suppressions] = await Promise.all([
        prisma.customer.findMany({
          where: {
            OR: [
              { email: { contains: q, mode: 'insensitive' } },
              { phoneNumber: { contains: q, mode: 'insensitive' } },
              { name: { contains: q, mode: 'insensitive' } },
            ],
          },
          include: {
            business: { select: { id: true, name: true, cooldownDays: true } },
            reviewRequests: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            },
          },
          take: 25,
        }),
        prisma.contactSuppression.findMany({
          where: { contactHash: { in: [emailHash, phoneHash] } },
          include: { business: { select: { id: true, name: true } } },
        }),
      ]);

      const nowMs = Date.now();
      const results = customers.map((c) => {
        const lastSent = c.reviewRequests.find((r) => r.status === 'SENT' && r.sentAt);
        const cooldownMs = (c.business.cooldownDays || 30) * 86_400_000;
        const cooldownEndsAt = lastSent?.sentAt
          ? new Date(new Date(lastSent.sentAt).getTime() + cooldownMs)
          : null;
        const inCooldown = cooldownEndsAt ? cooldownEndsAt.getTime() > nowMs : false;

        return {
          ...c,
          cooldownStatus: {
            inCooldown,
            cooldownEndsAt,
            cooldownDays: c.business.cooldownDays,
          },
        };
      });

      res.status(200).json({ query: q, count: results.length, customers: results, suppressions });
    } catch (err) {
      next(err);
    }
  };

  revokeUserSessions = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = String(req.params.userId || '').trim();
      const adminUser = res.locals.user as JwtUserPayload | undefined;

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }

      const updated = await prisma.user.update({
        where: { id: userId },
        data: { tokenVersion: { increment: 1 } },
        select: { id: true, email: true, tokenVersion: true, businessId: true },
      });

      if (updated.businessId) {
        await prisma.activityLog.create({
          data: {
            businessId: updated.businessId,
            eventType: 'ADMIN_SESSIONS_REVOKED',
            payload: {
              targetUserId: updated.id,
              targetEmail: updated.email,
              newTokenVersion: updated.tokenVersion,
              actorAdminId: adminUser?.userId ?? null,
            },
          },
        });
      }

      res.status(200).json({ user: updated });
    } catch (err) {
      next(err);
    }
  };

  runRetentionCleanup = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const dryRun = req.body?.dryRun !== false;
      const olderThanDays = Math.min(3650, Math.max(1, Number(req.body?.olderThanDays || 30)));
      const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);
      const now = new Date();

      const [expiredOtpCount, staleStripeCount, staleLogCount] = await Promise.all([
        prisma.authVerificationCode.count({ where: { expiresAt: { lt: now } } }),
        prisma.processedStripeEvent.count({ where: { processedAt: { lt: cutoff } } }),
        prisma.activityLog.count({ where: { createdAt: { lt: cutoff } } }),
      ]);

      if (!dryRun) {
        await Promise.all([
          prisma.authVerificationCode.deleteMany({ where: { expiresAt: { lt: now } } }),
          prisma.processedStripeEvent.deleteMany({ where: { processedAt: { lt: cutoff } } }),
          prisma.activityLog.deleteMany({ where: { createdAt: { lt: cutoff } } }),
        ]);
      }

      res.status(200).json({
        dryRun,
        olderThanDays,
        cutoff,
        counts: {
          expiredVerificationCodes: expiredOtpCount,
          staleStripeEvents: staleStripeCount,
          staleActivityLogs: staleLogCount,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getRuntimeErrors = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
      const [dbErrors, businesses] = await Promise.all([
        prisma.activityLog.findMany({
          where: { errorMessage: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: limit,
        }),
        prisma.business.findMany({ select: { id: true, name: true } }),
      ]);
      const bizMap = new Map(businesses.map((b) => [b.id, b.name]));

      res.status(200).json({
        runtimeErrors: listRuntimeErrors().slice(0, limit),
        activityErrors: dbErrors.map((log) => ({
          ...log,
          businessName: bizMap.get(log.businessId) ?? log.businessId,
        })),
      });
    } catch (err) {
      next(err);
    }
  };

  getAuthTimeline = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const q = String(req.query.q || '').trim();
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 40)));

      const [otps, recentLogins, securityLogs] = await Promise.all([
        prisma.authVerificationCode.findMany({
          where: q ? { email: { contains: q, mode: 'insensitive' } } : {},
          orderBy: { createdAt: 'desc' },
          take: limit,
          select: {
            id: true,
            email: true,
            purpose: true,
            attempts: true,
            expiresAt: true,
            consumedAt: true,
            createdAt: true,
          },
        }),
        prisma.user.findMany({
          where: {
            lastLoginAt: { not: null },
            ...(q ? { email: { contains: q, mode: 'insensitive' } } : {}),
          },
          orderBy: { lastLoginAt: 'desc' },
          take: limit,
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            isVerified: true,
            isSuspended: true,
            tokenVersion: true,
            lastLoginAt: true,
            lastLoginIp: true,
            lastLoginCountry: true,
            lastLoginCity: true,
            lastLoginUserAgent: true,
          },
        }),
        prisma.activityLog.findMany({
          where: {
            eventType: { in: ['ADMIN_SESSIONS_REVOKED', 'USER_SUSPENDED', 'USER_UNSUSPENDED'] },
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        }),
      ]);

      res.status(200).json({
        otps,
        recentLogins,
        securityLogs,
      });
    } catch (err) {
      next(err);
    }
  };

  listDispatches = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const status = String(req.query.status || '').trim();
      const channel = String(req.query.channel || '').trim();
      const q = String(req.query.q || '').trim();
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 40)));

      const where: Record<string, unknown> = {};
      if (status && ['QUEUED', 'PROCESSING', 'SENT', 'FAILED', 'DEAD_LETTER'].includes(status)) {
        where.status = status;
      }
      if (channel && ['SMS', 'EMAIL', 'BOTH'].includes(channel)) {
        where.channel = channel;
      }
      if (q) {
        where.OR = [
          { id: { contains: q, mode: 'insensitive' } },
          { business: { name: { contains: q, mode: 'insensitive' } } },
          { customer: { email: { contains: q, mode: 'insensitive' } } },
          { customer: { phoneNumber: { contains: q, mode: 'insensitive' } } },
        ];
      }

      const dispatches = await prisma.reviewRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          business: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, email: true, phoneNumber: true } },
          logs: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { eventType: true, errorMessage: true, createdAt: true },
          },
        },
      });

      res.status(200).json({
        dispatches: dispatches.map((d) => ({
          ...d,
          latestLog: d.logs[0] ?? null,
        })),
      });
    } catch (err) {
      next(err);
    }
  };

  previewTemplate = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const kind = String(req.body?.kind || 'REVIEW_REQUEST');
      const businessName = String(req.body?.businessName || 'Acme Dental Studio');
      const customerName = String(req.body?.customerName || 'Sarah Jenkins');
      const reviewUrl = String(req.body?.reviewUrl || 'https://g.page/r/acme-dental/review');
      const rawTemplate = String(
        req.body?.template ||
          "Hi {{name}}, thanks for choosing {{business}}! We'd love your feedback: {{link}}"
      );

      if (kind === 'OTP_VERIFY') {
        const otpCode = '482910';
        const purpose = String(req.body?.purpose || 'LOGIN_VERIFY');
        const subject = `Your VouchFlow verification code: ${otpCode}`;
        const text = `Your VouchFlow ${purpose} verification code is ${otpCode}. It expires in 10 minutes.`;
        const html = `<div style="font-family:sans-serif;padding:24px;max-width:480px;border:1px solid #e5e7eb;border-radius:12px;"><h2>Verify your sign-in</h2><p>Use the code below to complete <strong>${purpose}</strong>:</p><div style="font-size:28px;font-weight:700;letter-spacing:6px;padding:12px 16px;background:#f3f4f6;border-radius:8px;display:inline-block;">${otpCode}</div><p style="color:#6b7280;font-size:12px;margin-top:16px;">Expires in 10 minutes.</p></div>`;
        res.status(200).json({ kind, subject, text, html });
        return;
      }

      const renderedBody = renderMessageTemplate(rawTemplate, {
        customerName,
        businessName,
        reviewUrl,
      });
      const subject = `${businessName} would love your feedback!`;
      const html = `<div style="font-family:sans-serif;padding:24px;max-width:520px;border:1px solid #e5e7eb;border-radius:12px;"><h2 style="margin-top:0;">${businessName}</h2><p style="font-size:15px;line-height:1.5;">${renderedBody}</p><a href="${reviewUrl}" style="display:inline-block;margin-top:12px;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:999px;font-weight:600;">Leave a Review</a></div>`;

      res.status(200).json({
        kind: 'REVIEW_REQUEST',
        subject,
        text: renderedBody,
        html,
        smsSegmentCount: Math.max(1, Math.ceil(renderedBody.length / 160)),
        characterCount: renderedBody.length,
      });
    } catch (err) {
      next(err);
    }
  };

  getProvidersHealth = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const dbStart = Date.now();
      let dbOk = false;
      let dbLatencyMs = 0;
      try {
        await prisma.$queryRaw`SELECT 1`;
        dbOk = true;
        dbLatencyMs = Date.now() - dbStart;
      } catch {
        dbOk = false;
      }

      let redisOk = false;
      try {
        const pong = await redisConnection.ping();
        redisOk = pong === 'PONG';
      } catch {
        redisOk = false;
      }

      const resendConfigured = Boolean(process.env.RESEND_API_KEY);
      const twilioConfigured = Boolean(
        process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN &&
          process.env.TWILIO_FROM_NUMBER
      );

      res.status(200).json({
        checkedAt: new Date().toISOString(),
        pauseState: getProviderPauseState(),
        services: {
          database: { ok: dbOk, latencyMs: dbLatencyMs },
          redis: { ok: redisOk },
          resend: {
            configured: resendConfigured,
            fromAddress: process.env.RESEND_FROM_EMAIL || 'not-set',
          },
          twilio: {
            configured: twilioConfigured,
            fromNumber: process.env.TWILIO_FROM_NUMBER ? maskSecret(process.env.TWILIO_FROM_NUMBER) : 'not-set',
          },
        },
      });
    } catch (err) {
      next(err);
    }
  };

  updateProvidersPause = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const smsPaused = typeof req.body?.smsPaused === 'boolean' ? req.body.smsPaused : undefined;
      const emailPaused = typeof req.body?.emailPaused === 'boolean' ? req.body.emailPaused : undefined;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;

      const updated = setProviderPauseState({
        smsPaused,
        emailPaused,
        reason,
        adminId: adminUser?.userId ?? null,
      });

      res.status(200).json({ pauseState: updated });
    } catch (err) {
      next(err);
    }
  };

  getTimeSeriesMetrics = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const days = Math.min(90, Math.max(7, Number(req.query.days || 14)));
      const now = new Date();
      const start = new Date(now.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
      start.setUTCHours(0, 0, 0, 0);

      const [requests, businesses, customers] = await Promise.all([
        prisma.reviewRequest.findMany({
          where: { createdAt: { gte: start } },
          select: { status: true, channel: true, createdAt: true },
        }),
        prisma.business.findMany({
          where: { createdAt: { gte: start } },
          select: { createdAt: true },
        }),
        prisma.customer.findMany({
          where: { createdAt: { gte: start } },
          select: { createdAt: true },
        }),
      ]);

      const buckets = new Map<
        string,
        {
          date: string;
          sent: number;
          failed: number;
          deadLetter: number;
          smsCount: number;
          emailCount: number;
          newBusinesses: number;
          newCustomers: number;
        }
      >();

      for (let i = 0; i < days; i++) {
        const d = new Date(start.getTime() + i * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10);
        buckets.set(d, {
          date: d,
          sent: 0,
          failed: 0,
          deadLetter: 0,
          smsCount: 0,
          emailCount: 0,
          newBusinesses: 0,
          newCustomers: 0,
        });
      }

      for (const r of requests) {
        const key = r.createdAt.toISOString().slice(0, 10);
        const b = buckets.get(key);
        if (!b) continue;
        if (r.status === 'SENT') b.sent += 1;
        if (r.status === 'FAILED') b.failed += 1;
        if (r.status === 'DEAD_LETTER') b.deadLetter += 1;
        if (r.channel === 'SMS' || r.channel === 'BOTH') b.smsCount += 1;
        if (r.channel === 'EMAIL' || r.channel === 'BOTH') b.emailCount += 1;
      }

      for (const biz of businesses) {
        const key = biz.createdAt.toISOString().slice(0, 10);
        const b = buckets.get(key);
        if (b) b.newBusinesses += 1;
      }

      for (const cust of customers) {
        const key = cust.createdAt.toISOString().slice(0, 10);
        const b = buckets.get(key);
        if (b) b.newCustomers += 1;
      }

      res.status(200).json({
        days,
        series: Array.from(buckets.values()),
      });
    } catch (err) {
      next(err);
    }
  };

  getCostAndQuotaEstimate = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const smsUnitCostGbp = Number(process.env.TWILIO_SMS_UNIT_COST_GBP || 0.032);
      const emailUnitCostGbp = Number(process.env.RESEND_EMAIL_UNIT_COST_GBP || 0.0008);

      const [subscriptions, recentDispatches, allBusinesses] = await Promise.all([
        prisma.subscription.findMany({
          include: { business: { select: { id: true, name: true } } },
        }),
        prisma.reviewRequest.findMany({
          where: { createdAt: { gte: thirtyDaysAgo }, status: 'SENT' },
          select: { channel: true, businessId: true },
        }),
        prisma.business.findMany({ select: { id: true, name: true } }),
      ]);

      let estimatedMrrGbp = 0;
      const highUtilizationTenants: Array<{
        businessId: string;
        businessName: string;
        plan: string;
        used: number;
        limit: number;
        utilizationPct: number;
      }> = [];

      for (const sub of subscriptions) {
        const meta = PLAN_CATALOG[sub.plan];
        if (sub.status === 'ACTIVE') {
          estimatedMrrGbp += meta.priceGbp;
        }
        const pct = sub.monthlyLimit > 0 ? Math.round((sub.usedThisPeriod / sub.monthlyLimit) * 100) : 0;
        if (pct >= 80) {
          highUtilizationTenants.push({
            businessId: sub.businessId,
            businessName: sub.business.name,
            plan: sub.plan,
            used: sub.usedThisPeriod,
            limit: sub.monthlyLimit,
            utilizationPct: pct,
          });
        }
      }

      let smsSent30d = 0;
      let emailSent30d = 0;
      for (const d of recentDispatches) {
        if (d.channel === 'SMS' || d.channel === 'BOTH') smsSent30d += 1;
        if (d.channel === 'EMAIL' || d.channel === 'BOTH') emailSent30d += 1;
      }

      const estimatedSmsCostGbp = Number((smsSent30d * smsUnitCostGbp).toFixed(2));
      const estimatedEmailCostGbp = Number((emailSent30d * emailUnitCostGbp).toFixed(2));
      const totalMessagingCostGbp = Number((estimatedSmsCostGbp + estimatedEmailCostGbp).toFixed(2));
      const grossMarginGbp = Number((estimatedMrrGbp - totalMessagingCostGbp).toFixed(2));

      res.status(200).json({
        totalTenants: allBusinesses.length,
        estimatedMrrGbp,
        smsSent30d,
        emailSent30d,
        smsUnitCostGbp,
        emailUnitCostGbp,
        estimatedSmsCostGbp,
        estimatedEmailCostGbp,
        totalMessagingCostGbp,
        grossMarginGbp,
        highUtilizationTenants: highUtilizationTenants.sort((a, b) => b.utilizationPct - a.utilizationPct),
      });
    } catch (err) {
      next(err);
    }
  };

  getQueuesStatus = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const stats = await getReviewQueueStats();
      res.status(200).json(stats);
    } catch (err) {
      next(err);
    }
  };

  controlQueues = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const action = String(req.body?.action || '') as 'pause' | 'resume' | 'retry-failed' | 'clean-failed';
      if (!['pause', 'resume', 'retry-failed', 'clean-failed'].includes(action)) {
        res.status(400).json({ error: 'INVALID_QUEUE_ACTION', message: 'Unsupported queue action' });
        return;
      }
      const stats = await runReviewQueueAction(action);
      res.status(200).json(stats);
    } catch (err) {
      next(err);
    }
  };

  getFeatureFlags = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      res.status(200).json({ flags: getPlatformFeatureFlags() });
    } catch (err) {
      next(err);
    }
  };

  updateFeatureFlags = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const updated = updatePlatformFeatureFlags(req.body ?? {}, adminUser?.userId ?? null);
      res.status(200).json({ flags: updated });
    } catch (err) {
      next(err);
    }
  };

  getObservabilityStatus = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      res.status(200).json({
        piiRedactionEnabled: true,
        sinks: {
          sentry: {
            configured: Boolean(process.env.SENTRY_DSN),
            mode: 'PII-scrubbed HTTP Store',
          },
          posthog: {
            configured: Boolean(process.env.POSTHOG_API_KEY),
            host: process.env.POSTHOG_HOST || 'https://eu.i.posthog.com',
          },
          openTelemetry: {
            configured: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT),
            w3cTracePropagation: true,
          },
          telemetryLogIngest: {
            configured: Boolean(process.env.TELEMETRY_LOG_URL),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getPostgresMonitoring = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const windowParam = typeof req.query.window === "string" ? req.query.window : "1h";
      const data = await getPostgresMonitoring(windowParam);
      res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  };

  cancelPostgresQuery = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const pid = Number(req.params.pid);
      const terminate = Boolean(req.body?.terminate);
      const result = await cancelPostgresBackend(pid, terminate, adminUser?.email ?? "super-admin");
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  executePostgresSql = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const sql = String(req.body?.sql ?? "");
      const allowWrite = Boolean(req.body?.allowWrite);
      const explain = Boolean(req.body?.explain);
      const result = await executeAdminSql({ sql, allowWrite, explain });
      res.status(200).json(result);
    } catch (err) {
      res.status(400).json({
        error: "SQL_EXECUTION_ERROR",
        message: err instanceof Error ? err.message : "Failed to execute SQL query",
      });
    }
  };

  exportPostgresSnapshot = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const tables = Array.isArray(req.body?.tables) ? req.body.tables.map(String) : undefined;
      const maskPii = req.body?.maskPii !== false;
      const snapshot = await exportDatabaseSnapshot({ tables, maskPii });
      res.status(200).json(snapshot);
    } catch (err) {
      next(err);
    }
  };

  runPostgresMaintenance = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const adminUser = res.locals.user as JwtUserPayload | undefined;
      const action = req.body?.action === "ANALYZE" ? "ANALYZE" : "VACUUM_ANALYZE";
      const tableName = typeof req.body?.tableName === "string" && req.body.tableName ? req.body.tableName : undefined;
      const record = await runDatabaseMaintenance(action, tableName, adminUser?.email ?? "super-admin");
      res.status(200).json({ operation: record });
    } catch (err) {
      res.status(400).json({
        error: "MAINTENANCE_ERROR",
        message: err instanceof Error ? err.message : "Maintenance operation failed",
      });
    }
  };

  getPostgresSchemas = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getSchemasAndMigrations());
    } catch (err) {
      next(err);
    }
  };

  getPostgresRoles = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getDatabaseRoles());
    } catch (err) {
      next(err);
    }
  };

  getPostgresConfig = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(getDataApiAndMaskingConfig());
    } catch (err) {
      next(err);
    }
  };

  updatePostgresMasking = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const updated = updateDataMaskingConfig({
        dataApiEnabled: typeof req.body?.dataApiEnabled === "boolean" ? req.body.dataApiEnabled : undefined,
        rules: Array.isArray(req.body?.rules) ? req.body.rules : undefined,
      });
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  };

  createPostgresDataApiToken = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const issued = issueScopedDataToken({
        label: String(req.body?.label ?? "Scoped Reader"),
        allowedTables: Array.isArray(req.body?.allowedTables) ? req.body.allowedTables.map(String) : [],
        readOnly: req.body?.readOnly !== false,
        ttlDays: Number(req.body?.ttlDays ?? 7),
      });
      res.status(201).json(issued);
    } catch (err) {
      next(err);
    }
  };

  getRedisOverview = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getRedisOverviewAndMetrics());
    } catch (err) {
      next(err);
    }
  };

  updateRedisConfig = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const policy = String(req.body?.evictionPolicy ?? "");
      res.status(200).json(await updateRedisEvictionPolicy(policy));
    } catch (err) {
      res.status(400).json({
        error: "REDIS_CONFIG_ERROR",
        message: err instanceof Error ? err.message : "Failed to update Redis config",
      });
    }
  };

  getRedisSlowlog = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const limit = Number(req.query.limit ?? 25);
      res.status(200).json(await getRedisSlowlog(limit));
    } catch (err) {
      next(err);
    }
  };

  resetRedisSlowlog = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await resetRedisSlowlog());
    } catch (err) {
      next(err);
    }
  };

  scanRedisKeys = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const pattern = typeof req.query.pattern === "string" ? req.query.pattern : "*";
      const limit = Number(req.query.limit ?? 60);
      res.status(200).json(await scanRedisKeys(pattern, limit));
    } catch (err) {
      next(err);
    }
  };

  inspectRedisKey = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const key = String(req.body?.key ?? "");
      res.status(200).json(await inspectRedisKey(key));
    } catch (err) {
      res.status(400).json({
        error: "REDIS_KEY_ERROR",
        message: err instanceof Error ? err.message : "Failed to inspect Redis key",
      });
    }
  };

  mutateRedisKey = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const key = String(req.body?.key ?? "");
      const action = String(req.body?.action ?? "") as "DEL" | "EXPIRE" | "PERSIST";
      const ttlSeconds = req.body?.ttlSeconds !== undefined ? Number(req.body.ttlSeconds) : undefined;
      res.status(200).json(await mutateRedisKey({ key, action, ttlSeconds }));
    } catch (err) {
      res.status(400).json({
        error: "REDIS_MUTATE_ERROR",
        message: err instanceof Error ? err.message : "Failed to mutate Redis key",
      });
    }
  };

  executeRedisCli = async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      const command = String(req.body?.command ?? "");
      const allowWrite = Boolean(req.body?.allowWrite);
      res.status(200).json(await executeRedisCliCommand({ command, allowWrite }));
    } catch (err) {
      res.status(400).json({
        error: "REDIS_CLI_ERROR",
        message: err instanceof Error ? err.message : "Failed to execute Redis command",
      });
    }
  };

  getRedisSecurity = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getRedisSecurityAndClients());
    } catch (err) {
      next(err);
    }
  };
}
