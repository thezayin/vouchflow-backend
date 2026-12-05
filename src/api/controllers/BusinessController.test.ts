import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessController } from './BusinessController.js';

vi.mock('../../infrastructure/database/prismaClient.js', () => ({
  prisma: {
    business: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

import { prisma } from '../../infrastructure/database/prismaClient.js';

function createMockReqRes(options?: {
  businessId?: string;
  body?: Record<string, unknown>;
  user?: {
    userId: string;
    email: string;
    role: 'OWNER' | 'STAFF' | 'SUPER_ADMIN';
    businessId: string | null;
  };
}) {
  const req = {
    params: { businessId: options?.businessId ?? 'biz-1' },
    body: options?.body ?? {},
  } as unknown as Request;

  const res = {
    locals: options?.user ? { user: options.user } : {},
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  const next = vi.fn() as unknown as NextFunction;

  return { req, res, next };
}

describe('BusinessController.rotateKeys', () => {
  const controller = new BusinessController();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks STAFF role with 403 OWNER_ROLE_REQUIRED', async () => {
    const { req, res, next } = createMockReqRes({
      body: { target: 'both' },
      user: {
        userId: 'staff-1',
        email: 'staff@vouchflow.io',
        role: 'STAFF',
        businessId: 'biz-1',
      },
    });

    await controller.rotateKeys(req, res, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        code: 'OWNER_ROLE_REQUIRED',
      })
    );
  });

  it('rotates both apiKey and webhookSecret and logs BUSINESS_KEYS_ROTATED', async () => {
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
    } as never);

    const mockActivityCreate = vi.fn().mockResolvedValue({});
    const mockBusinessUpdate = vi.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'biz-1',
        apiKey: data.apiKey,
        webhookSecret: data.webhookSecret,
      })
    );

    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        business: { update: mockBusinessUpdate },
        activityLog: { create: mockActivityCreate },
      };
      return callback(tx as never);
    });

    const { req, res, next } = createMockReqRes({
      body: { target: 'both' },
      user: {
        userId: 'owner-1',
        email: 'owner@vouchflow.io',
        role: 'OWNER',
        businessId: 'biz-1',
      },
    });

    await controller.rotateKeys(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    const jsonPayload = vi.mocked(res.json).mock.calls[0]?.[0] as Record<
      string,
      string
    >;
    expect(jsonPayload.rotated).toBe('both');
    expect(jsonPayload.apiKey).toMatch(/^vf_live_[a-f0-9]{48}$/);
    expect(jsonPayload.webhookSecret).toMatch(/^vf_whsec_[a-f0-9]{48}$/);
    expect(mockActivityCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          businessId: 'biz-1',
          eventType: 'BUSINESS_KEYS_ROTATED',
        }),
      })
    );
  });

  it('rotates only apiKey when target is "apiKey"', async () => {
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
    } as never);

    const mockBusinessUpdate = vi.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'biz-1',
        apiKey: data.apiKey,
        webhookSecret: 'existing_whsec_123456',
      })
    );

    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        business: { update: mockBusinessUpdate },
        activityLog: { create: vi.fn().mockResolvedValue({}) },
      };
      return callback(tx as never);
    });

    const { req, res, next } = createMockReqRes({
      body: { target: 'apiKey' },
      user: {
        userId: 'owner-1',
        email: 'owner@vouchflow.io',
        role: 'OWNER',
        businessId: 'biz-1',
      },
    });

    await controller.rotateKeys(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    const jsonPayload = vi.mocked(res.json).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(jsonPayload.rotated).toBe('apiKey');
    expect(jsonPayload.apiKey).toMatch(/^vf_live_[a-f0-9]{48}$/);
    expect(jsonPayload.webhookSecret).toBeUndefined();
  });
});