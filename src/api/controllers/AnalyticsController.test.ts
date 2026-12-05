import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  MockEmailProvider,
  MockSmsProvider,
} from '../../infrastructure/messaging/MessageDispatchers.js';
import { AnalyticsController } from './AnalyticsController.js';

describe('AnalyticsController', () => {
  const controller = new AnalyticsController(
    new MockSmsProvider(),
    new MockEmailProvider()
  );

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('computes funnel conversion metrics, latency, and daily series', async () => {
    vi.spyOn(prisma.business, 'findUnique').mockResolvedValue({
      id: 'biz-1',
      name: 'Acme Dental',
    } as never);
    vi.spyOn(prisma.reviewRequest, 'findMany').mockResolvedValue([
      {
        status: 'SENT',
        channel: 'SMS',
        scheduledFor: new Date('2026-12-03T10:00:00Z'),
        sentAt: new Date('2026-12-03T10:00:05Z'),
        createdAt: new Date('2026-12-03T10:00:00Z'),
      },
      {
        status: 'DEAD_LETTER',
        channel: 'EMAIL',
        scheduledFor: new Date('2026-12-03T11:00:00Z'),
        sentAt: null,
        createdAt: new Date('2026-12-03T11:00:00Z'),
      },
    ] as never);
    vi.spyOn(prisma.customer, 'count').mockResolvedValue(1);

    const req = {
      params: { businessId: 'biz-1' },
      query: { days: '30' },
    } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.getFunnelAnalytics(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        funnel: expect.objectContaining({
          totalDispatched: 2,
          delivered: 1,
          failedOrDeadLetter: 1,
          optedOutCustomers: 1,
          deliveryConversionPercent: 50,
          averageLatencySeconds: 5,
        }),
      })
    );
  });

  it('exports review requests as downloadable CSV and records audit log', async () => {
    vi.spyOn(prisma.business, 'findUnique').mockResolvedValue({
      id: 'biz-1',
    } as never);
    vi.spyOn(prisma.reviewRequest, 'findMany').mockResolvedValue([
      {
        id: 'req-1',
        status: 'SENT',
        channel: 'SMS',
        retryCount: 0,
        scheduledFor: new Date('2026-12-03T10:00:00Z'),
        sentAt: new Date('2026-12-03T10:00:02Z'),
        createdAt: new Date('2026-12-03T10:00:00Z'),
        customer: {
          name: 'Jane Doe',
          phoneNumber: '+447700900001',
          email: null,
        },
      },
    ] as never);
    const logSpy = vi
      .spyOn(prisma.activityLog, 'create')
      .mockResolvedValue({} as never);

    const req = {
      params: { businessId: 'biz-1' },
      query: {},
    } as unknown as Request;
    const res = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await controller.exportRequestsCsv(req, res, next);

    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          businessId: 'biz-1',
          eventType: 'REPORT_CSV_EXPORTED',
        }),
      })
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/csv; charset=utf-8'
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });
});