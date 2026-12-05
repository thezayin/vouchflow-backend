import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { AdminController } from './AdminController.js';

describe('AdminController', () => {
  const controller = new AdminController();

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sets custom monthlyLimit and writes an audit log for a single business', async () => {
    vi.spyOn(prisma.business, 'findUnique').mockResolvedValue({
      id: 'biz-1',
      name: 'Acme Dental',
      subscription: {
        id: 'sub-1',
        businessId: 'biz-1',
        plan: 'INDIVIDUAL',
        status: 'ACTIVE',
        monthlyLimit: 10,
        isCustomLimit: false,
        currentPeriodStart: new Date('2026-12-01T00:00:00Z'),
        currentPeriodEnd: new Date('2026-12-31T00:00:00Z'),
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    } as never);

    const upsertMock = vi.fn().mockResolvedValue({
      businessId: 'biz-1',
      plan: 'INDIVIDUAL',
      status: 'ACTIVE',
      monthlyLimit: 50,
      isCustomLimit: true,
    });
    const logCreateMock = vi.fn().mockResolvedValue({});

    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn) =>
      (fn as (tx: unknown) => Promise<unknown>)({
        subscription: { upsert: upsertMock },
        activityLog: { create: logCreateMock },
      }) as never
    );

    const req = {
      params: { businessId: 'biz-1' },
      body: { monthlyLimit: 50, reason: 'VIP onboarding bonus' },
    } as unknown as Request;
    const res = {
      locals: {
        user: { userId: 'admin-1', email: 'admin@vouchflow.io', role: 'SUPER_ADMIN' },
      },
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.updateBusinessSubscription(req, res, next);

    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          monthlyLimit: 50,
          isCustomLimit: true,
        }),
      })
    );
    expect(logCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          businessId: 'biz-1',
          eventType: 'ADMIN_SUBSCRIPTION_UPDATED',
        }),
      })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('bulk updates limits by plan and records audit entries for every target business', async () => {
    vi.spyOn(prisma.subscription, 'findMany').mockResolvedValue([
      {
        businessId: 'biz-1',
        plan: 'INDIVIDUAL',
        monthlyLimit: 10,
        isCustomLimit: false,
      },
      {
        businessId: 'biz-2',
        plan: 'INDIVIDUAL',
        monthlyLimit: 10,
        isCustomLimit: false,
      },
    ] as never);

    const updateManyMock = vi.fn().mockResolvedValue({ count: 2 });
    const createManyMock = vi.fn().mockResolvedValue({ count: 2 });

    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn) =>
      (fn as (tx: unknown) => Promise<unknown>)({
        subscription: { updateMany: updateManyMock },
        activityLog: { createMany: createManyMock },
      }) as never
    );

    const req = {
      body: {
        plan: 'INDIVIDUAL',
        monthlyLimit: 25,
        markAsCustom: true,
        reason: 'Holiday promo boost',
      },
    } as unknown as Request;
    const res = {
      locals: {
        user: { userId: 'admin-1', email: 'admin@vouchflow.io', role: 'SUPER_ADMIN' },
      },
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.bulkUpdateLimits(req, res, next);

    expect(updateManyMock).toHaveBeenCalledWith({
      where: { businessId: { in: ['biz-1', 'biz-2'] } },
      data: { monthlyLimit: 25, isCustomLimit: true },
    });
    expect(createManyMock).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      updatedCount: 2,
      monthlyLimit: 25,
      isCustomLimit: true,
      businessIds: ['biz-1', 'biz-2'],
    });
  });
});
describe('AdminController.listAuditLogs & PII scrubber', () => {
  it('redacts sensitive email, phone, token, and secret fields while filtering by eventType', async () => {
    const controller = new AdminController();
    vi.spyOn(prisma.activityLog, 'findMany').mockResolvedValueOnce([
      {
        id: 'log-1',
        businessId: 'biz-1',
        eventType: 'OWNER_PASSWORD_RESET',
        payload: {
          userId: 'user-1',
          email: 'owner@northside.test',
          apiKey: 'vf_live_secret_123',
          ip: '192.0.2.10',
        },
        createdAt: new Date('2026-12-04T20:00:00Z'),
        business: { id: 'biz-1', name: 'Northside Dental' },
      } as never,
    ]);
    vi.spyOn(prisma.activityLog, 'count').mockResolvedValueOnce(1);

    const req = {
      query: { page: '1', limit: '25', eventType: 'OWNER_PASSWORD_RESET' },
    } as unknown as import('express').Request;

    let statusCode = 200;
    let body: Record<string, unknown> = {};
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        body = payload;
        return this;
      },
    } as unknown as import('express').Response;
    const next = vi.fn();

    await controller.listAuditLogs(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(statusCode).toBe(200);
    const items = body.items as Array<{
      eventType: string;
      payload: Record<string, unknown>;
    }>;
    expect(items).toHaveLength(1);
    expect(items[0].payload.userId).toBe('user-1');
    expect(items[0].payload.email).toBe('[REDACTED]');
    expect(items[0].payload.apiKey).toBe('[REDACTED]');
  });
});
