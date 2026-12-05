import { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  enforceGeoAndIpBlocklist,
  enforceReadOnlyIfSuspended,
} from './accessControlMiddleware.js';

function createReq(overrides: Partial<Request> & { headers?: Record<string, string> } = {}): Request {
  const headers = overrides.headers ?? {};
  return {
    ip: overrides.ip ?? '203.0.113.50',
    method: overrides.method ?? 'GET',
    path: overrides.path ?? '/api/auth/login',
    originalUrl: overrides.originalUrl ?? '/api/auth/login',
    header(name: string) {
      return headers[name.toLowerCase()] ?? headers[name];
    },
    ...overrides,
  } as unknown as Request;
}

describe('accessControlMiddleware', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks requests matching an active COUNTRY or CITY blocklist rule with ACCESS_BLOCKED', async () => {
    vi.spyOn(prisma.accessBlockRule, 'findMany').mockResolvedValueOnce([
      {
        id: 'rule-1',
        type: 'CITY',
        value: 'London',
        countryCode: 'GB',
        reason: 'Regional abuse block',
        createdByAdminId: 'admin-1',
        expiresAt: null,
        createdAt: new Date(),
      },
    ]);

    const req = createReq({
      headers: {
        'cf-ipcountry': 'GB',
        'cf-ipcity': 'London',
      },
    });
    const res = { locals: {} } as unknown as Response;
    const next = vi.fn() as unknown as NextFunction;

    await enforceGeoAndIpBlocklist(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    const err = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe('ACCESS_BLOCKED');
  });

  it('allows GET and DELETE for suspended accounts while blocking POST/PATCH writes', () => {
    const res = {
      locals: {
        user: { userId: 'u-1', role: 'OWNER', businessId: 'b-1' },
        businessId: 'b-1',
        suspension: { isSuspended: true, reason: 'Policy review' },
      },
    } as unknown as Response;

    const getNext = vi.fn();
    enforceReadOnlyIfSuspended(createReq({ method: 'GET' }), res, getNext);
    expect(getNext).toHaveBeenCalledWith();

    const deleteNext = vi.fn();
    enforceReadOnlyIfSuspended(createReq({ method: 'DELETE' }), res, deleteNext);
    expect(deleteNext).toHaveBeenCalledWith();

    const postNext = vi.fn();
    enforceReadOnlyIfSuspended(createReq({ method: 'POST' }), res, postNext);
    const err = postNext.mock.calls[0][0];
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe('ACCOUNT_SUSPENDED_READ_ONLY');
  });
});
