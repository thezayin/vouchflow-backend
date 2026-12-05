import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { verifyWebhookSecret } from './webhookAuthMiddleware.js';

vi.mock('../../infrastructure/database/prismaClient.js', () => ({
  prisma: {
    business: {
      findUnique: vi.fn(),
    },
  },
}));

describe('verifyWebhookSecret middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects requests missing x-webhook-secret before touching subscriptions', async () => {
    const req = {
      params: { businessId: 'biz-1' },
      header: () => undefined,
      ip: '127.0.0.1',
    } as unknown as Request;
    const next = vi.fn() as unknown as NextFunction;

    await verifyWebhookSecret(req, {} as Response, next);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 401,
        code: 'INVALID_WEBHOOK_SECRET',
      })
    );
    expect(prisma.business.findUnique).not.toHaveBeenCalled();
  });

  it('allows requests with matching x-webhook-secret', async () => {
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
      webhookSecret: 'vf_whsec_super_secret_123',
    } as never);

    const req = {
      params: { businessId: 'biz-1' },
      header: (name: string) =>
        name.toLowerCase() === 'x-webhook-secret'
          ? 'vf_whsec_super_secret_123'
          : undefined,
      ip: '127.0.0.1',
    } as unknown as Request;
    const next = vi.fn() as unknown as NextFunction;

    await verifyWebhookSecret(req, {} as Response, next);

    expect(next).toHaveBeenCalledWith();
  });
});