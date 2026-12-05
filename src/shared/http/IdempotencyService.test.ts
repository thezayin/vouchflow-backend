import { describe, expect, it } from 'vitest';
import {
  IdempotencyService,
  InMemoryIdempotencyStore,
} from './IdempotencyService.js';

describe('IdempotencyService', () => {
  it('acquires new key, blocks concurrent duplicates, and replays completed response', async () => {
    const service = new IdempotencyService(new InMemoryIdempotencyStore());

    const first = await service.acquire('biz-1', 'order-1001');
    expect(first).toEqual({ state: 'ACQUIRED' });

    const concurrent = await service.acquire('biz-1', 'order-1001');
    expect(concurrent).toEqual({ state: 'IN_PROGRESS' });

    await service.complete('biz-1', 'order-1001', 202, {
      requestId: 'req-abc',
      status: 'QUEUED',
    });

    const replay = await service.acquire('biz-1', 'order-1001');
    expect(replay).toEqual({
      state: 'REPLAY',
      statusCode: 202,
      responseBody: {
        requestId: 'req-abc',
        status: 'QUEUED',
      },
    });
  });

  it('releases lock so failed requests can be retried', async () => {
    const service = new IdempotencyService(new InMemoryIdempotencyStore());

    await service.acquire('biz-1', 'order-2002');
    await service.release('biz-1', 'order-2002');

    const retry = await service.acquire('biz-1', 'order-2002');
    expect(retry).toEqual({ state: 'ACQUIRED' });
  });
});