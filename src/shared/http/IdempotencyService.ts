import { logger } from '../logger/logger.js';

export interface IdempotencyRecord<T = unknown> {
  status: 'IN_PROGRESS' | 'COMPLETED';
  statusCode?: number;
  responseBody?: T;
  createdAt: string;
}

export interface IdempotencyStore {
  get(key: string): Promise<string | null>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<
    string,
    { value: string; expiresAt: number }
  >();

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async setNx(
    key: string,
    value: string,
    ttlSeconds: number
  ): Promise<boolean> {
    const existing = await this.get(key);
    if (existing !== null) return false;
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    return true;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

export type AcquireResult<T = unknown> =
  | { state: 'ACQUIRED' }
  | { state: 'IN_PROGRESS' }
  | { state: 'REPLAY'; statusCode: number; responseBody: T };

export class IdempotencyService {
  private readonly store: IdempotencyStore;
  private readonly inProgressTtlSeconds: number;
  private readonly completedTtlSeconds: number;

  constructor(
    store: IdempotencyStore = new InMemoryIdempotencyStore(),
    options: {
      inProgressTtlSeconds?: number;
      completedTtlSeconds?: number;
    } = {}
  ) {
    this.store = store;
    this.inProgressTtlSeconds = options.inProgressTtlSeconds ?? 60;
    this.completedTtlSeconds = options.completedTtlSeconds ?? 86_400; // 24h
  }

  private buildKey(scope: string, idempotencyKey: string): string {
    return `idempotency:${scope}:${idempotencyKey.trim()}`;
  }

  async acquire<T = unknown>(
    scope: string,
    idempotencyKey: string
  ): Promise<AcquireResult<T>> {
    const storageKey = this.buildKey(scope, idempotencyKey);
    const initialRecord: IdempotencyRecord<T> = {
      status: 'IN_PROGRESS',
      createdAt: new Date().toISOString(),
    };

    try {
      const acquired = await this.store.setNx(
        storageKey,
        JSON.stringify(initialRecord),
        this.inProgressTtlSeconds
      );

      if (acquired) {
        return { state: 'ACQUIRED' };
      }

      const existingRaw = await this.store.get(storageKey);
      if (!existingRaw) {
        return { state: 'ACQUIRED' };
      }

      const parsed = JSON.parse(existingRaw) as IdempotencyRecord<T>;
      if (parsed.status === 'COMPLETED' && typeof parsed.statusCode === 'number') {
        return {
          state: 'REPLAY',
          statusCode: parsed.statusCode,
          responseBody: parsed.responseBody as T,
        };
      }

      return { state: 'IN_PROGRESS' };
    } catch (err) {
      logger.warn(
        { event: 'idempotency.acquire.fallback', scope, err },
        'Idempotency store error; failing open'
      );
      return { state: 'ACQUIRED' };
    }
  }

  async complete<T = unknown>(
    scope: string,
    idempotencyKey: string,
    statusCode: number,
    responseBody: T
  ): Promise<void> {
    const storageKey = this.buildKey(scope, idempotencyKey);
    const completedRecord: IdempotencyRecord<T> = {
      status: 'COMPLETED',
      statusCode,
      responseBody,
      createdAt: new Date().toISOString(),
    };

    try {
      await this.store.set(
        storageKey,
        JSON.stringify(completedRecord),
        this.completedTtlSeconds
      );
    } catch (err) {
      logger.warn(
        { event: 'idempotency.complete.error', scope, err },
        'Failed to persist completed idempotency record'
      );
    }
  }

  async release(scope: string, idempotencyKey: string): Promise<void> {
    const storageKey = this.buildKey(scope, idempotencyKey);
    try {
      await this.store.del(storageKey);
    } catch (err) {
      logger.warn(
        { event: 'idempotency.release.error', scope, err },
        'Failed to release idempotency lock'
      );
    }
  }
}