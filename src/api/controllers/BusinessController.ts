import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { outboundWebhookService } from '../../application/webhooks/OutboundWebhookService.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { hashPassword, JwtUserPayload } from '../../shared/auth/authUtils.js';
import { AppError } from '../../shared/errors/AppError.js';
import { validateOutboundWebhookUrl } from '../../shared/validation/webhookUrlValidator.js';

const OUTBOUND_EVENTS = [
  'review.sent',
  'review.failed',
  'review.dead_letter',
  'customer.opted_out',
] as const;

const updateBusinessSettingsSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    reviewUrl: z.string().url().optional(),
    defaultChannel: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
    cooldownDays: z.number().int().min(1).max(365).optional(),
    messageTemplate: z
      .string()
      .trim()
      .min(10)
      .max(1000)
      .refine((tpl) => tpl.includes('{{link}}'), {
        message: 'messageTemplate must include the {{link}} placeholder',
      })
      .optional(),
    outboundWebhookUrl: z.string().trim().nullable().optional(),
    outboundWebhookEvents: z.array(z.enum(OUTBOUND_EVENTS)).min(1).optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.reviewUrl !== undefined ||
      data.defaultChannel !== undefined ||
      data.cooldownDays !== undefined ||
      data.messageTemplate !== undefined ||
      data.outboundWebhookUrl !== undefined ||
      data.outboundWebhookEvents !== undefined,
    { message: 'At least one setting field must be provided' }
  );

const rotateKeysSchema = z.object({
  target: z.enum(['apiKey', 'webhookSecret', 'both']).default('both'),
});

const testWebhookSchema = z.object({
  url: z.string().trim().optional(),
  event: z.enum(OUTBOUND_EVENTS).default('review.sent'),
});

function maskSecret(secret: string): string {
  if (secret.length <= 6) {
    return '••••••';
  }
  return `••••••${secret.slice(-6)}`;
}

function generatePrefixedKey(prefix: 'vf_live' | 'vf_whsec'): string {
  return `${prefix}_${crypto.randomBytes(24).toString('hex')}`;
}

function assertOwnerOrApiKey(res: Response): void {
  const user = res.locals.user as JwtUserPayload | undefined;
  if (user && user.role === 'STAFF') {
    throw Object.assign(
      AppError.unauthorized(
        'Only business owners or Super-Admins can modify settings or rotate keys',
        'OWNER_ROLE_REQUIRED'
      ),
      { statusCode: 403 }
    );
  }
}

export class BusinessController {
  getSettings = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;

      const business = await prisma.business.findUnique({
        where: { id: businessId },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      res.status(200).json({
        business: {
          id: business.id,
          name: business.name,
          reviewUrl: business.reviewUrl,
          defaultChannel: business.defaultChannel,
          cooldownDays: business.cooldownDays,
          messageTemplate: business.messageTemplate,
          outboundWebhookUrl: business.outboundWebhookUrl,
          outboundWebhookEvents: business.outboundWebhookEvents,
          apiKeyMasked: maskSecret(business.apiKey),
          webhookSecretMasked: maskSecret(business.webhookSecret),
          createdAt: business.createdAt,
          updatedAt: business.updatedAt,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  updateSettings = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      assertOwnerOrApiKey(res);

      const businessId = req.params.businessId as string;
      const parsed = updateBusinessSettingsSchema.safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          parsed.error.issues[0]?.message || 'Invalid business settings payload',
          'VALIDATION_ERROR'
        );
      }

      let validatedWebhookUrl: string | null | undefined =
        parsed.data.outboundWebhookUrl;
      if (typeof validatedWebhookUrl === 'string') {
        validatedWebhookUrl =
          validatedWebhookUrl === ''
            ? null
            : validateOutboundWebhookUrl(validatedWebhookUrl);
      }

      const existing = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });

      if (!existing) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const actor = res.locals.user as JwtUserPayload | undefined;
      const updatePayload = {
        ...parsed.data,
        ...(validatedWebhookUrl !== undefined
          ? { outboundWebhookUrl: validatedWebhookUrl }
          : {}),
      };

      const updated = await prisma.$transaction(async (tx) => {
        const business = await tx.business.update({
          where: { id: businessId },
          data: updatePayload,
        });

        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'BUSINESS_SETTINGS_UPDATED',
            payload: {
              updatedFields: Object.keys(updatePayload),
              actorUserId: actor?.userId ?? null,
              actorRole: actor?.role ?? 'API_KEY',
            },
          },
        });

        return business;
      });

      res.status(200).json({
        business: {
          id: updated.id,
          name: updated.name,
          reviewUrl: updated.reviewUrl,
          defaultChannel: updated.defaultChannel,
          cooldownDays: updated.cooldownDays,
          messageTemplate: updated.messageTemplate,
          outboundWebhookUrl: updated.outboundWebhookUrl,
          outboundWebhookEvents: updated.outboundWebhookEvents,
          apiKeyMasked: maskSecret(updated.apiKey),
          webhookSecretMasked: maskSecret(updated.webhookSecret),
          updatedAt: updated.updatedAt,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  testOutboundWebhook = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      assertOwnerOrApiKey(res);

      const businessId = req.params.businessId as string;
      const parsed = testWebhookSchema.safeParse(req.body ?? {});

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid test webhook payload',
          'VALIDATION_ERROR'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: {
          id: true,
          webhookSecret: true,
          outboundWebhookUrl: true,
        },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const rawTargetUrl = parsed.data.url || business.outboundWebhookUrl;
      if (!rawTargetUrl) {
        throw AppError.badRequest(
          'Configure an outboundWebhookUrl first or provide a target url in the request body',
          'OUTBOUND_WEBHOOK_NOT_CONFIGURED'
        );
      }

      const targetUrl = validateOutboundWebhookUrl(rawTargetUrl);
      const delivery = await outboundWebhookService.dispatch({
        targetUrl,
        webhookSecret: business.webhookSecret,
        businessId: business.id,
        event: parsed.data.event,
        data: {
          test: true,
          message: 'VouchFlow outbound webhook verification ping',
        },
        requestId: req.header('x-request-id'),
      });

      await prisma.activityLog.create({
        data: {
          businessId: business.id,
          eventType: 'OUTBOUND_WEBHOOK_TESTED',
          payload: {
            event: parsed.data.event,
            delivered: delivery.delivered,
            statusCode: delivery.statusCode ?? null,
          },
        },
      });

      res.status(200).json({
        delivered: delivery.delivered,
        statusCode: delivery.statusCode ?? null,
        event: parsed.data.event,
      });
    } catch (err) {
      next(err);
    }
  };

  rotateKeys = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      assertOwnerOrApiKey(res);

      const businessId = req.params.businessId as string;
      const parsed = rotateKeysSchema.safeParse(req.body ?? {});

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid key rotation target (use "apiKey", "webhookSecret", or "both")',
          'VALIDATION_ERROR'
        );
      }

      const existing = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });

      if (!existing) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const { target } = parsed.data;
      const updateData: { apiKey?: string; webhookSecret?: string } = {};

      if (target === 'apiKey' || target === 'both') {
        updateData.apiKey = generatePrefixedKey('vf_live');
      }

      if (target === 'webhookSecret' || target === 'both') {
        updateData.webhookSecret = generatePrefixedKey('vf_whsec');
      }

      const actor = res.locals.user as JwtUserPayload | undefined;

      const updated = await prisma.$transaction(async (tx) => {
        const business = await tx.business.update({
          where: { id: businessId },
          data: updateData,
        });

        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'BUSINESS_KEYS_ROTATED',
            payload: {
              target,
              actorUserId: actor?.userId ?? null,
              actorRole: actor?.role ?? 'API_KEY',
            },
          },
        });

        return business;
      });

      res.status(200).json({
        message: 'Store these rotated credentials securely; they are shown once.',
        rotated: target,
        ...(updateData.apiKey ? { apiKey: updated.apiKey } : {}),
        ...(updateData.webhookSecret
          ? { webhookSecret: updated.webhookSecret }
          : {}),
        apiKeyMasked: maskSecret(updated.apiKey),
        webhookSecretMasked: maskSecret(updated.webhookSecret),
      });
    } catch (err) {
      next(err);
    }
  };

  listTeamMembers = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const members = await prisma.user.findMany({
        where: { businessId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isVerified: true,
          isSuspended: true,
          suspendedReason: true,
          lastLoginAt: true,
          lastLoginIp: true,
          lastLoginCountry: true,
          lastLoginCity: true,
          createdAt: true,
        },
      });
      res.status(200).json({ items: members });
    } catch (err) {
      next(err);
    }
  };

  inviteTeamMember = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;
      if (!actor || (actor.role !== 'OWNER' && actor.role !== 'SUPER_ADMIN')) {
        throw AppError.forbidden(
          'Only business owners can invite staff members',
          'OWNER_REQUIRED'
        );
      }

      const parsed = z
        .object({
          name: z.string().trim().min(1).max(100),
          email: z.string().trim().email(),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid staff invitation payload',
          'VALIDATION_ERROR'
        );
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      const existing = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true },
      });
      if (existing) {
        throw AppError.conflict(
          'A user account with this email already exists',
          'EMAIL_ALREADY_EXISTS'
        );
      }

      const tempPasswordHash = await hashPassword(
        `Vf!${crypto.randomBytes(18).toString('base64url')}9a`
      );

      const created = await prisma.$transaction(async (tx) => {
        const staffUser = await tx.user.create({
          data: {
            name: parsed.data.name,
            email: normalizedEmail,
            passwordHash: tempPasswordHash,
            role: 'STAFF',
            businessId,
            isVerified: true,
          },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            isVerified: true,
            isSuspended: true,
            suspendedReason: true,
            lastLoginAt: true,
            lastLoginIp: true,
            lastLoginCountry: true,
            lastLoginCity: true,
            createdAt: true,
          },
        });

        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'TEAM_MEMBER_INVITED',
            payload: {
              invitedUserId: staffUser.id,
              invitedEmail: staffUser.email,
              role: 'STAFF',
              actorUserId: actor.userId,
            },
          },
        });

        return staffUser;
      });

      res.status(201).json({
        member: created,
        message: 'Staff member invited. They can set their password via Forgot Password / OTP login.',
      });
    } catch (err) {
      next(err);
    }
  };

  removeTeamMember = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const targetUserId = req.params.userId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;

      if (!actor || (actor.role !== 'OWNER' && actor.role !== 'SUPER_ADMIN')) {
        throw AppError.forbidden(
          'Only business owners can remove staff members',
          'OWNER_REQUIRED'
        );
      }

      const target = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, email: true, role: true, businessId: true },
      });

      if (!target || target.businessId !== businessId) {
        throw AppError.notFound('Team member not found', 'TEAM_MEMBER_NOT_FOUND');
      }

      if (target.role !== 'STAFF') {
        throw AppError.forbidden(
          'Only STAFF accounts can be removed from the team roster',
          'CANNOT_REMOVE_OWNER'
        );
      }

      await prisma.$transaction(async (tx) => {
        await tx.user.delete({ where: { id: targetUserId } });
        await tx.activityLog.create({
          data: {
            businessId,
            eventType: 'TEAM_MEMBER_REMOVED',
            payload: {
              removedUserId: target.id,
              removedEmail: target.email,
              actorUserId: actor.userId,
            },
          },
        });
      });

      res.status(200).json({ deletedUserId: targetUserId });
    } catch (err) {
      next(err);
    }
  };
}