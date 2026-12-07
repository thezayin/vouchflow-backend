import { Redis } from 'ioredis';

function buildRedisOptions() {
  const port = Number(process.env.REDIS_PORT) || 6379;
  const fallbackHost = process.env.REDIS_HOST || '127.0.0.1';

  if (process.env.REDIS_URL) {
    try {
      const parsed = new URL(process.env.REDIS_URL);
      return {
        host: parsed.hostname || fallbackHost,
        port: Number(parsed.port) || port,
        ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
        ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
        maxRetriesPerRequest: null,
        ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
      };
    } catch {
      // Fall back to host/port env vars if REDIS_URL is not a standard URL
    }
  }

  return {
    host: fallbackHost,
    port,
    maxRetriesPerRequest: null, // Required by BullMQ
  };
}

export const redisConnection = new Redis(buildRedisOptions());
