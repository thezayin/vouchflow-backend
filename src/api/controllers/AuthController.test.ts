import { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { AuthOtpService } from '../../shared/auth/authOtpService.js';
import { hashPassword } from '../../shared/auth/authUtils.js';
import { buildAuthRateLimitKey } from '../middlewares/rateLimiter.js';
import { AuthController } from './AuthController.js';

function createMockReq(body: Record<string, unknown>, ip = '192.0.2.10'): Request {
  return {
    body,
    ip,
    header: vi.fn().mockReturnValue('vitest-agent'),
  } as unknown as Request;
}

function createMockRes() {
  const res = {
    statusCode: 200,
    jsonPayload: null as unknown,
    locals: {},
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.jsonPayload = payload;
      return res;
    },
  };
  return res as unknown as Response & {
    statusCode: number;
    jsonPayload: Record<string, unknown>;
  };
}

describe('AuthController & authRateLimiter security hardening', () => {
  const mockOtpService = {
    issueAndSendOtp: vi.fn().mockResolvedValue(undefined),
    verifyAndConsumeOtp: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthOtpService;

  const controller = new AuthController(mockOtpService);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('scopes authRateLimiter keys by both normalized IP and lowercased email', () => {
    const reqWithEmail = createMockReq({ email: '  Alex@NorthsideDental.CO.UK ' }, '203.0.113.5');
    expect(buildAuthRateLimitKey(reqWithEmail)).toBe(
      '203.0.113.5:alex@northsidedental.co.uk'
    );

    const reqWithoutEmail = createMockReq({}, '203.0.113.5');
    expect(buildAuthRateLimitKey(reqWithoutEmail)).toBe('203.0.113.5');
  });

  it('returns an enumeration-safe 200 response on forgotPassword for unknown emails without sending an OTP', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(null);

    const req = createMockReq({ email: 'nonexistent@example.com' });
    const res = createMockRes();
    const next = vi.fn();

    await controller.forgotPassword(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(mockOtpService.issueAndSendOtp).not.toHaveBeenCalled();
    expect(String(res.jsonPayload.message)).toContain(
      'If an account exists for that email address'
    );
  });

  it('increments tokenVersion and revokes prior sessions upon resetPassword', async () => {
    const existingHash = await hashPassword('OldPassword123!');
    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce({
        id: 'user-1',
        email: 'owner@northside.test',
        name: 'Alex',
        role: 'OWNER',
        isVerified: true,
        businessId: 'biz-1',
        passwordHash: existingHash,
        tokenVersion: 2,
        isSuspended: false,
        suspendedReason: null,
        suspendedAt: null,
        lastLoginAt: null,
        lastLoginIp: null,
        lastLoginCountry: null,
        lastLoginCity: null,
        lastLoginUserAgent: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .mockResolvedValueOnce({
        id: 'user-1',
        email: 'owner@northside.test',
        name: 'Alex',
        role: 'OWNER',
        isVerified: true,
        businessId: 'biz-1',
        passwordHash: existingHash,
        tokenVersion: 3,
        createdAt: new Date(),
        updatedAt: new Date(),
        business: null,
      } as never);

    const updateSpy = vi.fn().mockResolvedValue({ id: 'user-1', tokenVersion: 3 });
    const logSpy = vi.fn().mockResolvedValue({ id: 'log-1' });
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb) =>
      cb({
        user: { update: updateSpy },
        activityLog: { create: logSpy },
      } as never)
    );

    const req = createMockReq({
      email: 'owner@northside.test',
      code: '123456',
      newPassword: 'NewStrongPassword123!',
    });
    const res = createMockRes();
    const next = vi.fn();

    await controller.resetPassword(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          tokenVersion: { increment: 1 },
        }),
      })
    );
  });
});
