import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../../shared/logger/logger.js';

const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_THRESHOLD_MS || 200);
const LOG_ALL_QUERIES = process.env.LOG_ALL_QUERIES === 'true';

export const prisma = new PrismaClient({
  log: [
    { emit: 'event', level: 'query' },
    { emit: 'event', level: 'warn' },
    { emit: 'event', level: 'error' },
  ],
});

prisma.$on('query', (e: Prisma.QueryEvent) => {
  if (LOG_ALL_QUERIES || e.duration >= SLOW_QUERY_MS) {
    const level = e.duration >= SLOW_QUERY_MS ? 'warn' : 'debug';
    logger[level](
      {
        event: e.duration >= SLOW_QUERY_MS ? 'db.query.slow' : 'db.query',
        durationMs: e.duration,
        query: e.query,
        target: e.target,
      },
      e.duration >= SLOW_QUERY_MS
        ? `Slow SQL query detected (${e.duration}ms)`
        : `SQL query executed (${e.duration}ms)`
    );
  }
});

prisma.$on('warn', (e: Prisma.LogEvent) => {
  logger.warn({ event: 'db.warning', target: e.target }, e.message);
});

prisma.$on('error', (e: Prisma.LogEvent) => {
  logger.error({ event: 'db.error', target: e.target }, e.message);
});