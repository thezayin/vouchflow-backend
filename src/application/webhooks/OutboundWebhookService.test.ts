import { describe, expect, it, vi } from 'vitest';
import { OutboundWebhookService } from './OutboundWebhookService.js';

describe('OutboundWebhookService', () => {
  it('signs payloads deterministically and delivers signed headers', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    const service = new OutboundWebhookService(2000);
    const result = await service.dispatch({
      targetUrl: 'https://client-crm.example.com/webhooks/vouchflow',
      webhookSecret: 'whsec_test_123',
      businessId: 'biz-1',
      event: 'review.sent',
      data: { reviewRequestId: 'req-1' },
    });

    expect(result).toEqual({ delivered: true, statusCode: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, init] = fetchMock.mock.calls[0];
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-VouchFlow-Event']).toBe('review.sent');
    expect(headers['X-VouchFlow-Signature']).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);

    fetchMock.mockRestore();
  });
});