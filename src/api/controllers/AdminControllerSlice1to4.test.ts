import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import { AdminController } from './AdminController.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { recordRuntimeError } from '../../shared/errors/runtimeErrorStore.js';

function createMockRes() {
  const res: Partial<Response> = {
    locals: { user: { userId: 'super-admin-1', role: 'SUPER_ADMIN' } },
  };
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

describe('AdminController Slice 1–4 Oversight Endpoints', () => {
  const controller = new AdminController();
  const next: NextFunction = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts passwordHash and sensitive fields when browsing User table', async () => {
    vi.spyOn(prisma.user, 'count').mockResolvedValue(1);
    vi.spyOn(prisma.user, 'findMany').mockResolvedValue([
      {
        id: 'u-1',
        email: 'owner@clinic.co.uk',
        name: 'Dr Smith',
        role: 'OWNER',
        passwordHash: '$2b$12$supersecrethashvalue',
      } as never,
    ]);

    const req = { params: { table: 'User' }, query: { page: '1', pageSize: '10' } } as unknown as Request;
    const res = createMockRes();

    await controller.browseTable(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.rows[0].email).toBe('owner@clinic.co.uk');
    expect(payload.rows[0].passwordHash).not.toContain('supersecrethashvalue');
  });

  it('computes active customer cooldown window in lookupCustomer', async () => {
    const recentSentAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    vi.spyOn(prisma.customer, 'findMany').mockResolvedValue([
      {
        id: 'c-1',
        name: 'Jane Doe',
        email: 'jane@example.com',
        phoneNumber: '+447700900123',
        smsOptedOut: false,
        emailOptedOut: true,
        business: { id: 'b-1', name: 'Ilford Dental', cooldownDays: 30 },
        reviewRequests: [{ id: 'rr-1', status: 'SENT', channel: 'SMS', sentAt: recentSentAt, createdAt: recentSentAt }],
      } as never,
    ]);
    vi.spyOn(prisma.contactSuppression, 'findMany').mockResolvedValue([]);

    const req = { query: { q: 'jane@example.com' } } as unknown as Request;
    const res = createMockRes();

    await controller.lookupCustomer(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.count).toBe(1);
    expect(payload.customers[0].cooldownStatus.inCooldown).toBe(true);
    expect(payload.customers[0].emailOptedOut).toBe(true);
  });

  it('returns grouped runtime 5xx errors and activity log errors', async () => {
    recordRuntimeError({
      err: new Error('Database pool timeout'),
      method: 'POST',
      path: '/api/reviews/dispatch',
      requestId: 'req-abc-123',
    });
    vi.spyOn(prisma.activityLog, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.business, 'findMany').mockResolvedValue([]);

    const req = { query: { limit: '20' } } as unknown as Request;
    const res = createMockRes();

    await controller.getRuntimeErrors(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.runtimeErrors.some((e: { message: string }) => e.message === 'Database pool timeout')).toBe(true);
  });

  it('renders review request templates and calculates SMS segment counts', async () => {
    const req = {
      body: {
        kind: 'REVIEW_REQUEST',
        businessName: 'Ilford Dental',
        customerName: 'Zain',
        reviewUrl: 'https://g.page/r/ilford-dental/review',
        template: 'Hi {{name}}, thanks for visiting {{business}}! Review us: {{link}}',
      },
    } as unknown as Request;
    const res = createMockRes();

    await controller.previewTemplate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.text).toBe('Hi Zain, thanks for visiting Ilford Dental! Review us: https://g.page/r/ilford-dental/review');
    expect(payload.smsSegmentCount).toBe(1);
  });

  it('calculates MRR, messaging spend, and >=80% quota alerts in getCostAndQuotaEstimate', async () => {
    vi.spyOn(prisma.subscription, 'findMany').mockResolvedValue([
      {
        businessId: 'b-1',
        plan: 'PRO',
        status: 'ACTIVE',
        monthlyLimit: 1000,
        usedThisPeriod: 850,
        business: { id: 'b-1', name: 'High Volume Clinic' },
      } as never,
    ]);
    vi.spyOn(prisma.reviewRequest, 'findMany').mockResolvedValue([
      { channel: 'SMS', businessId: 'b-1' } as never,
      { channel: 'EMAIL', businessId: 'b-1' } as never,
    ]);
    vi.spyOn(prisma.business, 'findMany').mockResolvedValue([{ id: 'b-1', name: 'High Volume Clinic' } as never]);

    const req = {} as Request;
    const res = createMockRes();

    await controller.getCostAndQuotaEstimate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.estimatedMrrGbp).toBe(25);
    expect(payload.highUtilizationTenants).toHaveLength(1);
    expect(payload.highUtilizationTenants[0].utilizationPct).toBe(85);
  });

  it('updates feature flags and reports observability status', async () => {
    const flagReq = {
      body: { maintenanceBanner: 'Scheduled maintenance at 02:00 UTC', signupsEnabled: false },
    } as unknown as Request;
    const flagRes = createMockRes();
    await controller.updateFeatureFlags(flagReq, flagRes, next);
    expect(flagRes.json.mock.calls[0][0].flags.maintenanceBanner).toBe('Scheduled maintenance at 02:00 UTC');
    expect(flagRes.json.mock.calls[0][0].flags.signupsEnabled).toBe(false);

    const obsRes = createMockRes();
    await controller.getObservabilityStatus({} as Request, obsRes, next);
    expect(obsRes.status).toHaveBeenCalledWith(200);
    expect(obsRes.json.mock.calls[0][0].piiRedactionEnabled).toBe(true);
  });
});
