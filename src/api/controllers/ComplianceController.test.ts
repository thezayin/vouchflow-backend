import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { hashPassword } from '../../shared/auth/authUtils.js';
import { recordContactSuppression } from '../../shared/compliance/contactSuppression.js';
import { ComplianceController } from './ComplianceController.js';

vi.mock('../../infrastructure/database/prismaClient.js', () => ({
  prisma: {
    customer: {
      findFirst: vi.fn(),
    },
    business: {
      findUnique: vi.fn(),
      delete: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock('../../shared/compliance/contactSuppression.js', () => ({
  recordContactSuppression: vi.fn(),
}));

describe('ComplianceController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('erases customer PII, records keyed suppressions, and writes an anonymized audit log', async () => {
    vi.mocked(prisma.customer.findFirst).mockResolvedValue({
      id: 'cust-1',
      phoneNumber: '+447700900001',
      email: 'alice@example.com',
    } as never);

    const deleteReqsMock = vi.fn().mockResolvedValue({ count: 3 });
    const deleteCustomerMock = vi.fn().mockResolvedValue({ id: 'cust-1' });
    const createLogMock = vi.fn().mockResolvedValue({ id: 'log-1' });
    const executeRawMock = vi.fn().mockResolvedValue(1);

    vi.mocked(prisma.$transaction).mockImplementation(async (fn) => {
      return fn({
        reviewRequest: { deleteMany: deleteReqsMock },
        customer: { delete: deleteCustomerMock },
        activityLog: { create: createLogMock },
        $executeRaw: executeRawMock,
      } as never);
    });

    const controller = new ComplianceController();
    const req = {
      params: { businessId: 'biz-1', customerId: 'cust-1' },
    } as unknown as Request;
    const res = {
      locals: {
        user: {
          userId: 'user-1',
          email: 'owner@test.com',
          role: 'OWNER',
          businessId: 'biz-1',
        },
      },
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.eraseCustomerData(req, res, next);

    expect(recordContactSuppression).toHaveBeenCalledTimes(2);
    expect(deleteReqsMock).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', businessId: 'biz-1' },
    });
    expect(deleteCustomerMock).toHaveBeenCalledWith({
      where: { id: 'cust-1' },
    });
    expect(createLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'GDPR_CUSTOMER_ERASED',
        }),
      })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('deletes business account when owner provides matching name and valid password', async () => {
    const passwordHash = await hashPassword('CorrectPass123!');
    vi.mocked(prisma.business.findUnique).mockResolvedValue({
      id: 'biz-1',
      name: 'VouchFlow Garage',
      subscription: null,
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      passwordHash,
      businessId: 'biz-1',
    } as never);
    vi.mocked(prisma.business.delete).mockResolvedValue({
      id: 'biz-1',
    } as never);

    const controller = new ComplianceController();
    const req = {
      params: { businessId: 'biz-1' },
      body: {
        confirmBusinessName: 'VouchFlow Garage',
        password: 'CorrectPass123!',
      },
    } as unknown as Request;
    const res = {
      locals: {
        user: {
          userId: 'user-1',
          email: 'owner@test.com',
          role: 'OWNER',
          businessId: 'biz-1',
        },
      },
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.deleteBusinessAccount(req, res, next);

    expect(prisma.business.delete).toHaveBeenCalledWith({
      where: { id: 'biz-1' },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });
});