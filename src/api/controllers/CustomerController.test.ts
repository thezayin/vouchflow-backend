import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DispatchReviewUseCase } from '../../domain/use-cases/DispatchReviewUseCase.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  releaseQuotaSlots,
  reserveQuotaSlots,
} from '../../shared/billing/quotaService.js';
import { AppError } from '../../shared/errors/AppError.js';
import { CustomerController } from './CustomerController.js';

vi.mock('../../infrastructure/database/prismaClient.js', () => ({
  prisma: {
    business: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('../../shared/billing/quotaService.js', () => ({
  reserveQuotaSlots: vi.fn(),
  releaseQuotaSlots: vi.fn(),
}));

describe('CustomerController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects bulk dispatch when atomic quota reservation fails', async () => {
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
    } as never);
    vi.mocked(reserveQuotaSlots).mockRejectedValue(
      AppError.paymentRequired(
        'Monthly quota exceeded',
        'MONTHLY_QUOTA_EXCEEDED'
      )
    );

    const executeMock = vi.fn();
    const controller = new CustomerController({
      execute: executeMock,
    } as unknown as DispatchReviewUseCase);

    const req = {
      params: { businessId: 'biz-1' },
      header: () => undefined,
      body: {
        recipients: [
          { name: 'A', phoneNumber: '+447700900001' },
          { name: 'B', phoneNumber: '+447700900002' },
        ],
      },
    } as unknown as Request;
    const res = {} as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.bulkDispatchReviews(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    const err = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(err.statusCode).toBe(402);
    expect(err.code).toBe('MONTHLY_QUOTA_EXCEEDED');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('reserves batch slots, isolates cooldown skips, and releases unused slots', async () => {
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
    } as never);
    vi.mocked(reserveQuotaSlots).mockResolvedValue(undefined);
    vi.mocked(releaseQuotaSlots).mockResolvedValue(undefined);

    const executeMock = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: 'req-1',
        status: 'QUEUED',
        scheduledFor: new Date(),
      })
      .mockRejectedValueOnce(
        AppError.conflict(
          'Customer in cooldown',
          'CUSTOMER_IN_COOLDOWN_PERIOD'
        )
      );

    const controller = new CustomerController({
      execute: executeMock,
    } as unknown as DispatchReviewUseCase);

    const req = {
      params: { businessId: 'biz-1' },
      header: () => 'req-trace-1',
      body: {
        recipients: [
          { name: 'Alice', phoneNumber: '+447700900001' },
          { name: 'Bob', phoneNumber: '+447700900002' },
        ],
      },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.bulkDispatchReviews(req, res, next);

    expect(reserveQuotaSlots).toHaveBeenCalledWith('biz-1', 2);
    expect(releaseQuotaSlots).toHaveBeenCalledWith('biz-1', 1);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: {
          total: 2,
          queued: 1,
          skippedCooldown: 1,
          failed: 0,
        },
      })
    );
  });
});