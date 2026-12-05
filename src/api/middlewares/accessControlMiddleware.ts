import { getPlatformFeatureFlags } from '../../shared/ops/opsConfigStore.js';
import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { JwtUserPayload } from '../../shared/auth/authUtils.js';
import { AppError } from '../../shared/errors/AppError.js';
import { logger } from '../../shared/logger/logger.js';
import { extractRequestForensics } from '../../shared/security/requestGeoResolver.js';

export interface SuspensionState {
  isSuspended: boolean;
  reason: string | null;
}

export async function enforceGeoAndIpBlocklist(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (req.path.startsWith('/callbacks/')) {
      return next();
    }

    const forensics = extractRequestForensics(req);
    const now = new Date();

    const orClauses: Array<Record<string, unknown>> = [];
    if (forensics.ip && forensics.ip !== 'unknown') {
      orClauses.push({ type: 'IP', value: forensics.ip });
    }
    if (forensics.country) {
      orClauses.push({ type: 'COUNTRY', value: forensics.country.toUpperCase() });
    }
    if (forensics.city) {
      orClauses.push({
        type: 'CITY',
        value: { equals: forensics.city, mode: 'insensitive' },
      });
    }

    if (orClauses.length === 0) {
      return next();
    }

    const matchingRules = await prisma.accessBlockRule.findMany({
      where: {
        AND: [
          { OR: orClauses },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
    });

    const strictGeo = getPlatformFeatureFlags().strictGeoBlockEnabled;
    const matched = matchingRules.find((rule) => {
      if (!strictGeo && (rule.type === 'COUNTRY' || rule.type === 'CITY')) {
        return false;
      }
      if (rule.type === 'CITY' && rule.countryCode && forensics.country) {
        return rule.countryCode.toUpperCase() === forensics.country.toUpperCase();
      }
      if (rule.type === 'CITY' && rule.countryCode && !forensics.country) {
        return false;
      }
      return true;
    });

    if (matched) {
      logger.warn(
        {
          event: 'security.access_blocklist_hit',
          ruleId: matched.id,
          ruleType: matched.type,
          ruleValue: matched.value,
          ip: forensics.ip,
          country: forensics.country,
          city: forensics.city,
          path: req.originalUrl,
        },
        'Blocked request matching Super-Admin IP/Country/City access rule'
      );
      throw AppError.forbidden(
        matched.reason
          ? `Access restricted: ${matched.reason}`
          : 'Access from your IP address or region is restricted by platform policy.',
        'ACCESS_BLOCKED'
      );
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function enforceReadOnlyIfSuspended(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  try {
    const user = res.locals.user as JwtUserPayload | undefined;
    if (user?.role === 'SUPER_ADMIN') {
      return next();
    }

    const suspension = res.locals.suspension as SuspensionState | undefined;
    if (!suspension?.isSuspended) {
      return next();
    }

    const method = req.method.toUpperCase();
    // Suspended users/businesses retain full read (GET/HEAD/OPTIONS) and permanent data erasure (DELETE) rights
    if (
      method === 'GET' ||
      method === 'HEAD' ||
      method === 'OPTIONS' ||
      method === 'DELETE'
    ) {
      return next();
    }

    logger.warn(
      {
        event: 'security.suspended_write_blocked',
        userId: user?.userId ?? null,
        businessId: (res.locals.businessId as string | null) ?? null,
        method,
        path: req.originalUrl,
      },
      'Blocked write operation for suspended user/business in read-only mode'
    );

    throw AppError.forbidden(
      suspension.reason
        ? `Account is suspended (${suspension.reason}). You may view, export, or delete your data, but creating or updating records is disabled.`
        : 'Account is suspended in read-only mode. You may view, export, or delete your data, but creating or updating records is disabled.',
      'ACCOUNT_SUSPENDED_READ_ONLY'
    );
  } catch (err) {
    next(err);
  }
}
