import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  JwtUserPayload,
  verifyAccessToken,
} from '../../shared/auth/authUtils.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';
import { SuspensionState } from './accessControlMiddleware.js';

function enforceTenantAccess(
  req: Request,
  authenticatedBusinessId: string | null,
  isSuperAdmin: boolean
): void {
  if (isSuperAdmin) {
    return;
  }

  const paramBusinessId = req.params?.businessId as string | undefined;
  const bodyBusinessId = req.body?.businessId as string | undefined;
  const queryBusinessId =
    typeof req.query?.businessId === 'string'
      ? req.query.businessId
      : undefined;

  if (
    (paramBusinessId && paramBusinessId !== authenticatedBusinessId) ||
    (bodyBusinessId && bodyBusinessId !== authenticatedBusinessId) ||
    (queryBusinessId && queryBusinessId !== authenticatedBusinessId)
  ) {
    logger.warn(
      {
        event: 'auth.tenant_mismatch',
        authenticatedBusinessId,
        targetBusinessId: paramBusinessId || bodyBusinessId || queryBusinessId,
        path: req.originalUrl,
      },
      'Blocked cross-tenant access attempt'
    );
    throw AppError.forbidden(
      'Credentials do not have access to this business',
      'TENANT_MISMATCH'
    );
  }
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice('Bearer '.length).trim() || null;
}

async function resolveVerifiedJwtUser(token: string): Promise<JwtUserPayload> {
  let payload: JwtUserPayload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw AppError.unauthorized('Invalid or expired token', 'INVALID_JWT');
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: {
      id: true,
      email: true,
      role: true,
      businessId: true,
      tokenVersion: true,
      isSuspended: true,
      suspendedReason: true,
      business: {
        select: {
          isSuspended: true,
          suspendedReason: true,
        },
      },
    },
  });

  if (!dbUser || dbUser.tokenVersion !== (payload.tokenVersion ?? 0)) {
    throw AppError.unauthorized(
      'Session has been revoked or user no longer exists',
      'TOKEN_REVOKED'
    );
  }

  const isSuspended = Boolean(dbUser.isSuspended || dbUser.business?.isSuspended);
  const reason =
    dbUser.suspendedReason ?? dbUser.business?.suspendedReason ?? null;

  return {
    userId: dbUser.id,
    email: dbUser.email,
    role: dbUser.role,
    businessId: dbUser.businessId,
    tokenVersion: dbUser.tokenVersion,
    suspension: { isSuspended, reason },
  } as JwtUserPayload & { suspension: SuspensionState };
}

export async function requireJwtAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      throw AppError.unauthorized(
        'Missing Authorization Bearer token',
        'MISSING_JWT'
      );
    }

    const verifiedUser = (await resolveVerifiedJwtUser(
      token
    )) as JwtUserPayload & { suspension?: SuspensionState };
    res.locals.user = verifiedUser;
    res.locals.businessId = verifiedUser.businessId;
    res.locals.suspension = verifiedUser.suspension ?? {
      isSuspended: false,
      reason: null,
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireSuperAdmin(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  try {
    const user = res.locals.user as JwtUserPayload | undefined;

    if (!user || user.role !== 'SUPER_ADMIN') {
      throw AppError.forbidden(
        'Super-Admin privileges are required for this endpoint',
        'SUPER_ADMIN_REQUIRED'
      );
    }

    next();
  } catch (err) {
    next(err);
  }
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req);

    if (token) {
      const verifiedUser = await resolveVerifiedJwtUser(token);

      enforceTenantAccess(
        req,
        verifiedUser.businessId,
        verifiedUser.role === 'SUPER_ADMIN'
      );

      const withSuspension = verifiedUser as JwtUserPayload & {
        suspension?: SuspensionState;
      };
      res.locals.user = verifiedUser;
      res.locals.businessId = verifiedUser.businessId;
      res.locals.suspension = withSuspension.suspension ?? {
        isSuspended: false,
        reason: null,
      };
      return next();
    }

    const apiKey = req.header('x-api-key');
    if (!apiKey) {
      throw AppError.unauthorized(
        'Missing Authorization Bearer token or x-api-key header',
        'MISSING_AUTHENTICATION'
      );
    }

    const business = await prisma.business.findUnique({
      where: { apiKey },
      select: { id: true, isSuspended: true, suspendedReason: true },
    });

    if (!business) {
      logger.warn(
        { event: 'auth.invalid_api_key', path: req.originalUrl },
        'Rejected request with invalid x-api-key'
      );
      throw AppError.unauthorized('Invalid API key', 'INVALID_API_KEY');
    }

    enforceTenantAccess(req, business.id, false);

    res.locals.businessId = business.id;
    res.locals.suspension = {
      isSuspended: Boolean(business.isSuspended),
      reason: business.suspendedReason ?? null,
    };
    next();
  } catch (err) {
    next(err);
  }
}