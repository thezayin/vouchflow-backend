import { getPlatformFeatureFlags } from '../../shared/ops/opsConfigStore.js';
import { AuthOtpPurpose } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { AuthOtpService } from '../../shared/auth/authOtpService.js';
import {
  hashPassword,
  JwtUserPayload,
  signAccessToken,
  verifyPassword,
} from '../../shared/auth/authUtils.js';
import {
  createDefaultTrialPeriod,
  getMonthlyLimitForPlan,
} from '../../shared/billing/planConfig.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';
import { extractRequestForensics } from '../../shared/security/requestGeoResolver.js';

const strongPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .regex(/[A-Z]/, "Password must include at least one uppercase letter")
  .regex(/[0-9]/, "Password must include at least one number")
  .regex(/[^A-Za-z0-9]/, "Password must include at least one special character");

const signupSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.string().email(),
  password: strongPasswordSchema,
  businessName: z.string().min(1).max(120),
  reviewUrl: z.string().url(),
  defaultChannel: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
  cooldownDays: z.number().int().min(1).max(365).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const verifyCodeSchema = z.object({
  email: z.string().email(),
  purpose: z.enum(['SIGNUP_VERIFY', 'LOGIN_VERIFY']),
  code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits'),
});

const resendCodeSchema = z.object({
  email: z.string().email(),
  purpose: z.enum(['SIGNUP_VERIFY', 'LOGIN_VERIFY', 'PASSWORD_RESET']),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const resetPasswordSchema = z.object({
  email: z.string().email(),
  code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits'),
  newPassword: strongPasswordSchema,
});

const deleteMeSchema = z.object({
  password: z.string().min(1, 'Current password is required'),
});

function buildRequestAuditContext(req: Request) {
  return extractRequestForensics(req);
}

export class AuthController {
  constructor(private readonly otpService: AuthOtpService) {}

  private async buildAuthenticatedSession(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        business: {
          include: { subscription: true },
        },
      },
    });

    if (!user) {
      throw AppError.notFound('User not found', 'USER_NOT_FOUND');
    }

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      businessId: user.businessId,
      tokenVersion: user.tokenVersion,
    });

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        businessId: user.businessId,
        isVerified: user.isVerified,
      },
      business: user.business
        ? {
            id: user.business.id,
            name: user.business.name,
            apiKey: user.business.apiKey,
            webhookSecret: user.business.webhookSecret,
            reviewUrl: user.business.reviewUrl,
            defaultChannel: user.business.defaultChannel,
            cooldownDays: user.business.cooldownDays,
          }
        : null,
      subscription: user.business?.subscription
        ? {
            plan: user.business.subscription.plan,
            status: user.business.subscription.status,
            monthlyLimit: user.business.subscription.monthlyLimit,
            currentPeriodEnd: user.business.subscription.currentPeriodEnd,
          }
        : null,
    };
  }

  signup = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      if (!getPlatformFeatureFlags().signupsEnabled) {
        res.status(503).json({
          code: 'SIGNUPS_DISABLED',
          message: 'New account registrations are temporarily paused by the platform administrator.',
        });
        return;
      }

      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid signup payload',
          'VALIDATION_ERROR'
        );
      }

      const {
        name,
        email,
        password,
        businessName,
        reviewUrl,
        defaultChannel,
        cooldownDays,
      } = parsed.data;

      const normalizedEmail = email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);

      const existingUser = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true, isVerified: true },
      });

      if (existingUser) {
        if (!existingUser.isVerified) {
          await this.otpService.issueAndSendOtp(
            normalizedEmail,
            'SIGNUP_VERIFY'
          );
          logger.info(
            {
              event: 'auth.signup_reverification_issued',
              userId: existingUser.id,
              ...auditCtx,
            },
            'Re-issued signup verification OTP for unverified account'
          );
          res.status(200).json({
            requiresVerification: true,
            purpose: 'SIGNUP_VERIFY',
            email: normalizedEmail,
            message: `Account already pending verification. A fresh 6-digit code was sent to ${normalizedEmail}.`,
          });
          return;
        }

        throw AppError.conflict(
          'An account with this email already exists',
          'EMAIL_ALREADY_EXISTS'
        );
      }

      const passwordHash = await hashPassword(password);
      const { currentPeriodStart, currentPeriodEnd } =
        createDefaultTrialPeriod();

      const created = await prisma.$transaction(async (tx) => {
        const createdBusiness = await tx.business.create({
          data: {
            name: businessName.trim(),
            reviewUrl,
            ...(defaultChannel ? { defaultChannel } : {}),
            ...(cooldownDays ? { cooldownDays } : {}),
          },
        });

        await tx.subscription.create({
          data: {
            businessId: createdBusiness.id,
            plan: 'STARTER',
            status: 'TRIALING',
            monthlyLimit: getMonthlyLimitForPlan('STARTER'),
            usedThisPeriod: 0,
            currentPeriodStart,
            currentPeriodEnd,
          },
        });

        const createdUser = await tx.user.create({
          data: {
            name: name.trim(),
            email: normalizedEmail,
            passwordHash,
            role: 'OWNER',
            isVerified: false,
            businessId: createdBusiness.id,
          },
        });

        await tx.activityLog.create({
          data: {
            businessId: createdBusiness.id,
            eventType: 'OWNER_SIGNUP_INITIATED',
            payload: {
              userId: createdUser.id,
              userEmail: createdUser.email,
              userName: createdUser.name,
              ip: auditCtx.ip,
              country: auditCtx.country,
              city: auditCtx.city,
              userAgent: auditCtx.userAgent,
              deviceLabel: auditCtx.deviceLabel,
            },
          },
        });

        return { userId: createdUser.id, businessId: createdBusiness.id };
      });

      await this.otpService.issueAndSendOtp(normalizedEmail, 'SIGNUP_VERIFY');

      logger.info(
        {
          event: 'auth.signup_initiated',
          userId: created.userId,
          businessId: created.businessId,
          ...auditCtx,
        },
        'Owner signup initiated and verification OTP dispatched'
      );

      res.status(201).json({
        requiresVerification: true,
        purpose: 'SIGNUP_VERIFY',
        email: normalizedEmail,
        message: `Verification code sent to ${normalizedEmail}. Enter the 6-digit code to activate your workspace.`,
      });
    } catch (err) {
      next(err);
    }
  };

  login = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid login payload', 'VALIDATION_ERROR');
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (!user) {
        logger.warn(
          { event: 'auth.login_failed', reason: 'UNKNOWN_EMAIL', ...auditCtx },
          'Failed login attempt'
        );
        throw AppError.unauthorized(
          'Invalid email or password',
          'INVALID_CREDENTIALS'
        );
      }

      const isPasswordValid = await verifyPassword(
        parsed.data.password,
        user.passwordHash
      );

      if (!isPasswordValid) {
        logger.warn(
          {
            event: 'auth.login_failed',
            reason: 'INVALID_PASSWORD',
            userId: user.id,
            businessId: user.businessId,
            ...auditCtx,
          },
          'Failed login attempt'
        );
        throw AppError.unauthorized(
          'Invalid email or password',
          'INVALID_CREDENTIALS'
        );
      }

      const purpose: AuthOtpPurpose = user.isVerified
        ? 'LOGIN_VERIFY'
        : 'SIGNUP_VERIFY';

      await this.otpService.issueAndSendOtp(normalizedEmail, purpose);

      logger.info(
        {
          event: 'auth.login_challenge_issued',
          userId: user.id,
          businessId: user.businessId,
          purpose,
          ...auditCtx,
        },
        'Login OTP challenge issued'
      );

      res.status(200).json({
        requiresVerification: true,
        purpose,
        email: normalizedEmail,
        message: `A 6-digit sign-in code has been emailed to ${normalizedEmail}.`,
      });
    } catch (err) {
      next(err);
    }
  };

  verifyCode = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = verifyCodeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid verification request',
          'VALIDATION_ERROR'
        );
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);

      await this.otpService.verifyAndConsumeOtp(
        normalizedEmail,
        parsed.data.purpose,
        parsed.data.code
      );

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (!user) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }

      await prisma.user.update({
        where: { id: user.id },
        data: {
          ...(!user.isVerified ? { isVerified: true } : {}),
          lastLoginAt: new Date(),
          lastLoginIp: auditCtx.ip,
          lastLoginCountry: auditCtx.country,
          lastLoginCity: auditCtx.city,
          lastLoginUserAgent: auditCtx.userAgent,
        },
      });

      if (user.businessId) {
        await prisma.activityLog.create({
          data: {
            businessId: user.businessId,
            eventType: 'OWNER_SESSION_AUTHENTICATED',
            payload: {
              userId: user.id,
              userEmail: user.email,
              userName: user.name,
              purpose: parsed.data.purpose,
              ip: auditCtx.ip,
              country: auditCtx.country,
              city: auditCtx.city,
              userAgent: auditCtx.userAgent,
              deviceLabel: auditCtx.deviceLabel,
            },
          },
        });
      }

      logger.info(
        {
          event: 'auth.otp_verified',
          userId: user.id,
          businessId: user.businessId,
          purpose: parsed.data.purpose,
          ...auditCtx,
        },
        'OTP verified and session issued'
      );

      const session = await this.buildAuthenticatedSession(user.id);
      res.status(200).json(session);
    } catch (err) {
      next(err);
    }
  };

  resendCode = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = resendCodeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid resend payload', 'VALIDATION_ERROR');
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);
      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true, businessId: true },
      });

      if (user) {
        await this.otpService.issueAndSendOtp(
          normalizedEmail,
          parsed.data.purpose
        );
        logger.info(
          {
            event: 'auth.otp_resent',
            userId: user.id,
            businessId: user.businessId,
            purpose: parsed.data.purpose,
            ...auditCtx,
          },
          'Verification code re-sent'
        );
      } else {
        logger.info(
          {
            event: 'auth.otp_resend_ignored_unknown_email',
            purpose: parsed.data.purpose,
            ...auditCtx,
          },
          'Ignored OTP resend for unregistered email'
        );
      }

      res.status(200).json({
        message:
          'If an account exists for that email address, a fresh 6-digit verification code has been sent.',
      });
    } catch (err) {
      next(err);
    }
  };

  forgotPassword = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = forgotPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Please provide a valid email address',
          'VALIDATION_ERROR'
        );
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);
      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true, businessId: true },
      });

      if (user) {
        await this.otpService.issueAndSendOtp(
          normalizedEmail,
          'PASSWORD_RESET'
        );
        logger.info(
          {
            event: 'auth.password_reset_requested',
            userId: user.id,
            businessId: user.businessId,
            ...auditCtx,
          },
          'Password reset OTP dispatched'
        );
      } else {
        logger.info(
          {
            event: 'auth.password_reset_ignored_unknown_email',
            ...auditCtx,
          },
          'Ignored password reset request for unregistered email'
        );
      }

      res.status(200).json({
        requiresVerification: true,
        purpose: 'PASSWORD_RESET',
        email: normalizedEmail,
        message:
          'If an account exists for that email address, a 6-digit password reset code has been sent.',
      });
    } catch (err) {
      next(err);
    }
  };

  resetPassword = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid password reset request',
          'VALIDATION_ERROR'
        );
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const auditCtx = buildRequestAuditContext(req);

      await this.otpService.verifyAndConsumeOtp(
        normalizedEmail,
        'PASSWORD_RESET',
        parsed.data.code
      );

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (!user) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }

      const passwordHash = await hashPassword(parsed.data.newPassword);
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: {
            passwordHash,
            isVerified: true,
            tokenVersion: { increment: 1 },
          },
        });

        if (user.businessId) {
          await tx.activityLog.create({
            data: {
              businessId: user.businessId,
              eventType: 'OWNER_PASSWORD_RESET',
              payload: {
                userId: user.id,
                userEmail: user.email,
                userName: user.name,
                ip: auditCtx.ip,
                country: auditCtx.country,
                city: auditCtx.city,
                userAgent: auditCtx.userAgent,
                deviceLabel: auditCtx.deviceLabel,
              },
            },
          });
        }
      });

      logger.info(
        {
          event: 'auth.password_reset_completed',
          userId: user.id,
          businessId: user.businessId,
          ...auditCtx,
        },
        'Password reset completed and prior tokens revoked'
      );

      const session = await this.buildAuthenticatedSession(user.id);
      res.status(200).json(session);
    } catch (err) {
      next(err);
    }
  };

  me = async (
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const authUser = res.locals.user as JwtUserPayload | undefined;
      if (!authUser) {
        throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
      }

      const user = await prisma.user.findUnique({
        where: { id: authUser.userId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isVerified: true,
          businessId: true,
          createdAt: true,
          business: {
            select: {
              id: true,
              name: true,
              reviewUrl: true,
              defaultChannel: true,
              cooldownDays: true,
              subscription: {
                select: {
                  plan: true,
                  status: true,
                  monthlyLimit: true,
                  usedThisPeriod: true,
                  isCustomLimit: true,
                  currentPeriodEnd: true,
                },
              },
            },
          },
        },
      });

      if (!user) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }

      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  };

  deleteMe = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const authUser = res.locals.user as JwtUserPayload | undefined;
      if (!authUser) {
        throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
      }

      const parsed = deleteMeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Current password is required to delete your account',
          'VALIDATION_ERROR'
        );
      }

      const user = await prisma.user.findUnique({
        where: { id: authUser.userId },
      });

      if (!user) {
        throw AppError.notFound('User not found', 'USER_NOT_FOUND');
      }

      const isValid = await verifyPassword(
        parsed.data.password,
        user.passwordHash
      );
      if (!isValid) {
        throw AppError.unauthorized(
          'Invalid password confirmation',
          'INVALID_CREDENTIALS'
        );
      }

      if (user.role === 'OWNER' && user.businessId) {
        const otherOwnersCount = await prisma.user.count({
          where: {
            businessId: user.businessId,
            role: 'OWNER',
            id: { not: user.id },
          },
        });

        if (otherOwnersCount === 0) {
          throw AppError.conflict(
            'You are the sole owner of this business. Delete the business account via DELETE /api/businesses/:businessId instead.',
            'SOLE_OWNER_CANNOT_SELF_DELETE'
          );
        }
      }

      const auditCtx = buildRequestAuditContext(req);

      await prisma.$transaction(async (tx) => {
        await tx.user.delete({ where: { id: user.id } });
        if (user.businessId) {
          await tx.activityLog.create({
            data: {
              businessId: user.businessId,
              eventType: 'USER_ACCOUNT_DELETED',
              payload: {
                deletedUserId: user.id,
                role: user.role,
                ip: auditCtx.ip,
              },
            },
          });
        }
      });

      logger.warn(
        {
          event: 'auth.user_account_deleted',
          deletedUserId: user.id,
          businessId: user.businessId,
          ...auditCtx,
        },
        'User account permanently deleted'
      );

      res.status(200).json({
        deleted: true,
        userId: user.id,
        message: 'User account permanently deleted.',
      });
    } catch (err) {
      next(err);
    }
  };
}
