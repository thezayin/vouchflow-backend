import { Redis } from 'ioredis';
import { redisConnection } from '../../infrastructure/queues/redisConnection.js';
import {
  IdempotencyService,
  IdempotencyStore,
} from './IdempotencyService.js';

export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(private readonly client: Redis = redisConnection) {}

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async setNx(
    key: string,
    value: string,
    ttlSeconds: number
  ): Promise<boolean> {
    const result = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(key, value, 'EX', ttlSeconds);
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }
}

export const idempotencyService = new IdempotencyService(
  new RedisIdempotencyStore()
);