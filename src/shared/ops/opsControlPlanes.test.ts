import { describe, expect, it, vi, beforeEach } from 'vitest';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { redisConnection } from '../../infrastructure/queues/redisConnection.js';
import {
  applyMaskingToRow,
  executeAdminSql,
  issueScopedDataToken,
} from './postgresControlService.js';
import {
  executeRedisCliCommand,
  updateRedisEvictionPolicy,
} from './redisControlService.js';

describe('Postgres & Redis Ops Control Planes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks mutating SQL statements when SQL Editor is in Read-Only mode', async () => {
    await expect(
      executeAdminSql({ sql: 'DELETE FROM "Customer";', allowWrite: false })
    ).rejects.toThrow(/Blocked mutating statement \(DELETE\)/);

    await expect(
      executeAdminSql({ sql: 'DROP TABLE "Business";', allowWrite: false })
    ).rejects.toThrow(/Blocked mutating statement \(DROP\)/);
  });

  it('executes SELECT queries in Read-Only mode and mutating SQL when allowWrite is true', async () => {
    const querySpy = vi
      .spyOn(prisma, '$queryRawUnsafe')
      .mockResolvedValueOnce([{ count: BigInt(42) }] as never);
    const execSpy = vi
      .spyOn(prisma, '$executeRawUnsafe')
      .mockResolvedValueOnce(3 as never);

    const readRes = await executeAdminSql({ sql: 'SELECT COUNT(*) AS count FROM "Business"' });
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(readRes.mode).toBe('READ');
    expect(readRes.rows).toEqual([{ count: 42 }]);

    const writeRes = await executeAdminSql({
      sql: 'UPDATE "Business" SET "cooldownDays" = 30',
      allowWrite: true,
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(writeRes.mode).toBe('WRITE');
    expect(writeRes.rowCount).toBe(3);
  });

  it('applies column-level PII masking rules across Customer, User, and Business records', () => {
    const maskedCustomer = applyMaskingToRow('Customer', {
      id: 'cust-1',
      email: 'alice.smith@example.com',
      phoneNumber: '+447700900123',
    });
    expect(maskedCustomer.email).toBe('a***@example.com');
    expect(maskedCustomer.phoneNumber).toBe('***0123');

    const maskedUser = applyMaskingToRow('User', {
      id: 'u-1',
      passwordHash: '$2b$10$secretHashValue',
    });
    expect(maskedUser.passwordHash).toBe('[REDACTED]');
  });

  it('issues scoped read-only Data API tokens restricted to valid Prisma models', () => {
    const issued = issueScopedDataToken({
      label: 'BI Warehouse',
      allowedTables: ['Business', 'NonExistentTable', 'ReviewRequest'],
      ttlDays: 14,
    });
    expect(issued.token.startsWith('vf_data_')).toBe(true);
    expect(issued.metadata.allowedTables).toEqual(['Business', 'ReviewRequest']);
    expect(issued.metadata.readOnly).toBe(true);
  });

  it('blocks destructive and unapproved mutating commands in redis-cli', async () => {
    await expect(
      executeRedisCliCommand({ command: 'FLUSHALL', allowWrite: true })
    ).rejects.toThrow(/blocked for platform safety/i);

    await expect(
      executeRedisCliCommand({ command: 'DEL bull:review-dispatch-queue:id', allowWrite: false })
    ).rejects.toThrow(/Blocked mutating Redis command \(DEL\)/);
  });

  it('executes allowlisted read-only redis-cli commands and validates eviction policies', async () => {
    const callSpy = vi.spyOn(redisConnection, 'call').mockResolvedValueOnce('PONG' as never);
    const configSpy = vi.spyOn(redisConnection, 'config').mockResolvedValueOnce('OK' as never);

    const cliRes = await executeRedisCliCommand({ command: 'PING', allowWrite: false });
    expect(callSpy).toHaveBeenCalledWith('PING');
    expect(cliRes.result).toBe('PONG');
    expect(cliRes.mode).toBe('READ');

    await expect(updateRedisEvictionPolicy('invalid-policy')).rejects.toThrow(
      /Unsupported maxmemory-policy/
    );
    const cfgRes = await updateRedisEvictionPolicy('noeviction');
    expect(configSpy).toHaveBeenCalledWith('SET', 'maxmemory-policy', 'noeviction');
    expect(cfgRes.evictionPolicy).toBe('noeviction');
  });
});
