import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { signAccessToken } from '../../shared/auth/authUtils.js';
import {
  requireAuth,
  requireJwtAuth,
  requireSuperAdmin,
} from './authMiddleware.js';

vi.mock('../../infrastructure/database/prismaClient.js', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
    },
    business: {
      findUnique: vi.fn(),
    },
  },
}));

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('requireJwtAuth', () => {
    it('passes 401 MISSING_JWT to next when Authorization header is absent', async () => {
      const req = { header: () => undefined } as unknown as Request;
      const res = { locals: {} } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      await requireJwtAuth(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401, code: 'MISSING_JWT' })
      );
    });

    it('attaches verified user to res.locals when Bearer JWT and tokenVersion match', async () => {
      const token = signAccessToken({
        userId: 'user-1',
        email: 'owner@test.com',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 2,
      });

      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        id: 'user-1',
        email: 'owner@test.com',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 2,
      } as never);

      const req = {
        header: (name: string) =>
          name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined,
      } as unknown as Request;
      const res = { locals: {} } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      await requireJwtAuth(req, res, next);

      expect(next).toHaveBeenCalledWith();
      expect(res.locals.user).toMatchObject({
        userId: 'user-1',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 2,
      });
    });

    it('rejects revoked JWTs when User.tokenVersion has been incremented', async () => {
      const staleToken = signAccessToken({
        userId: 'user-1',
        email: 'owner@test.com',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 1,
      });

      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        id: 'user-1',
        email: 'owner@test.com',
        role: 'STAFF',
        businessId: 'biz-1',
        tokenVersion: 2,
      } as never);

      const req = {
        header: (name: string) =>
          name.toLowerCase() === 'authorization'
            ? `Bearer ${staleToken}`
            : undefined,
      } as unknown as Request;
      const res = { locals: {} } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      await requireJwtAuth(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401, code: 'TOKEN_REVOKED' })
      );
    });
  });

  describe('requireSuperAdmin', () => {
    it('blocks OWNER role with 403 SUPER_ADMIN_REQUIRED', () => {
      const req = {} as Request;
      const res = {
        locals: {
          user: {
            userId: 'user-1',
            email: 'owner@test.com',
            role: 'OWNER',
            businessId: 'biz-1',
          },
        },
      } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      requireSuperAdmin(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          code: 'SUPER_ADMIN_REQUIRED',
        })
      );
    });

    it('allows SUPER_ADMIN role through', () => {
      const req = {} as Request;
      const res = {
        locals: {
          user: {
            userId: 'admin-1',
            email: 'admin@vouchflow.io',
            role: 'SUPER_ADMIN',
            businessId: null,
          },
        },
      } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      requireSuperAdmin(req, res, next);

      expect(next).toHaveBeenCalledWith();
    });
  });

  describe('requireAuth', () => {
    it('blocks cross-tenant access with 403 TENANT_MISMATCH for OWNER JWT', async () => {
      const token = signAccessToken({
        userId: 'user-1',
        email: 'owner@test.com',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 0,
      });

      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        id: 'user-1',
        email: 'owner@test.com',
        role: 'OWNER',
        businessId: 'biz-1',
        tokenVersion: 0,
      } as never);

      const req = {
        params: { businessId: 'biz-other' },
        originalUrl: '/api/businesses/biz-other/analytics',
        header: (name: string) =>
          name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined,
      } as unknown as Request;
      const res = { locals: {} } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      await requireAuth(req, res, next);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 403, code: 'TENANT_MISMATCH' })
      );
    });

    it('authenticates valid x-api-key for matching business', async () => {
      vi.mocked(prisma.business.findUnique).mockResolvedValue({
        id: 'biz-1',
      } as never);

      const req = {
        params: { businessId: 'biz-1' },
        originalUrl: '/api/businesses/biz-1/analytics',
        header: (name: string) =>
          name.toLowerCase() === 'x-api-key' ? 'vf_live_secret_key' : undefined,
      } as unknown as Request;
      const res = { locals: {} } as unknown as Response;
      const next = vi.fn() as unknown as NextFunction;

      await requireAuth(req, res, next);

      expect(next).toHaveBeenCalledWith();
      expect(res.locals.businessId).toBe('biz-1');
    });
  });
});