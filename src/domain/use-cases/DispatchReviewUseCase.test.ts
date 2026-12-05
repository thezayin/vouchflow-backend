import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  releaseQuotaSlots,
  reserveQuotaSlots,
} from '../../shared/billing/quotaService.js';
import { isContactSuppressed } from '../../shared/compliance/contactSuppression.js';
import {
  IReviewQueue,
  IReviewRepository,
} from '../repositories/IReviewRepository.js';
import { DispatchReviewUseCase } from './DispatchReviewUseCase.js';

vi.mock('../../shared/billing/quotaService.js', () => ({
  reserveQuotaSlots: vi.fn(),
  releaseQuotaSlots: vi.fn(),
}));

vi.mock('../../shared/compliance/contactSuppression.js', () => ({
  isContactSuppressed: vi.fn(),
}));

function createMockRepository(): IReviewRepository {
  return {
    findBusinessById: vi.fn(),
    findOrCreateCustomer: vi.fn(),
    hasRecentRequest: vi.fn(),
    createReviewRequest: vi.fn(),
    updateRequestStatus: vi.fn(),
    logActivity: vi.fn(),
  };
}

describe('DispatchReviewUseCase', () => {
  let repo: IReviewRepository;
  let queue: IReviewQueue;
  let useCase: DispatchReviewUseCase;

  const sampleBusiness = {
    id: 'biz-1',
    name: 'Apex Auto',
    apiKey: 'api-key-1',
    webhookSecret: 'whsec-123456',
    reviewUrl: 'https://g.page/r/apex/review',
    defaultChannel: 'SMS' as const,
    cooldownDays: 30,
    messageTemplate: 'Hi {{name}}, review {{business}}: {{link}}',
    outboundWebhookUrl: null,
    outboundWebhookEvents: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isContactSuppressed).mockResolvedValue(false);
    vi.mocked(reserveQuotaSlots).mockResolvedValue(undefined);
    vi.mocked(releaseQuotaSlots).mockResolvedValue(undefined);
    repo = createMockRepository();
    queue = { enqueueDispatch: vi.fn().mockResolvedValue(undefined) };
    useCase = new DispatchReviewUseCase(repo, queue);
  });

  it('throws 404 when business does not exist', async () => {
    vi.mocked(repo.findBusinessById).mockResolvedValue(null);

    await expect(
      useCase.execute({
        businessId: 'missing-biz',
        phoneNumber: '+447700900001',
      })
    ).rejects.toMatchObject({ statusCode: 404, code: 'BUSINESS_NOT_FOUND' });
  });

  it('throws 401 when webhookSecret does not match', async () => {
    vi.mocked(repo.findBusinessById).mockResolvedValue(sampleBusiness);

    await expect(
      useCase.execute({
        businessId: 'biz-1',
        webhookSecret: 'wrong-secret',
        phoneNumber: '+447700900001',
      })
    ).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_WEBHOOK_SECRET',
    });
  });

  it('throws 409 CUSTOMER_OPTED_OUT when contact hash is in suppression list', async () => {
    vi.mocked(repo.findBusinessById).mockResolvedValue(sampleBusiness);
    vi.mocked(isContactSuppressed).mockResolvedValue(true);

    await expect(
      useCase.execute({
        businessId: 'biz-1',
        phoneNumber: '+447700900001',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'CUSTOMER_OPTED_OUT',
    });
    expect(reserveQuotaSlots).not.toHaveBeenCalled();
  });

  it('throws 409 when customer is within the cooldown period', async () => {
    vi.mocked(repo.findBusinessById).mockResolvedValue(sampleBusiness);
    vi.mocked(repo.findOrCreateCustomer).mockResolvedValue({
      id: 'cust-1',
      businessId: 'biz-1',
      name: 'Alice',
      phoneNumber: '+447700900001',
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.mocked(repo.hasRecentRequest).mockResolvedValue(true);

    await expect(
      useCase.execute({
        businessId: 'biz-1',
        phoneNumber: '+447700900001',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'CUSTOMER_IN_COOLDOWN_PERIOD',
    });
    expect(reserveQuotaSlots).not.toHaveBeenCalled();
  });

  it('reserves quota, creates a review request, and enqueues a job when valid', async () => {
    vi.mocked(repo.findBusinessById).mockResolvedValue(sampleBusiness);
    vi.mocked(repo.findOrCreateCustomer).mockResolvedValue({
      id: 'cust-1',
      businessId: 'biz-1',
      name: 'Alice',
      phoneNumber: '+447700900001',
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.mocked(repo.hasRecentRequest).mockResolvedValue(false);
    vi.mocked(repo.createReviewRequest).mockResolvedValue({
      id: 'req-1',
      businessId: 'biz-1',
      customerId: 'cust-1',
      channel: 'SMS',
      status: 'QUEUED',
      retryCount: 0,
      scheduledFor: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const result = await useCase.execute({
      businessId: 'biz-1',
      customerName: 'Alice',
      phoneNumber: '+447700900001',
    });

    expect(reserveQuotaSlots).toHaveBeenCalledWith('biz-1', 1);
    expect(result.requestId).toBe('req-1');
    expect(result.status).toBe('QUEUED');
    expect(queue.enqueueDispatch).toHaveBeenCalledTimes(1);
  });
});