import { redisConnection } from '../../infrastructure/queues/redisConnection.js';

const READ_ONLY_REDIS_COMMANDS = new Set([
  'PING',
  'INFO',
  'DBSIZE',
  'TYPE',
  'TTL',
  'PTTL',
  'GET',
  'MGET',
  'EXISTS',
  'STRLEN',
  'LLEN',
  'LRANGE',
  'LINDEX',
  'SCARD',
  'SMEMBERS',
  'SISMEMBER',
  'ZCARD',
  'ZRANGE',
  'ZSCORE',
  'HGETALL',
  'HGET',
  'HLEN',
  'HKEYS',
  'SCAN',
  'SLOWLOG',
  'CLIENT',
  'CONFIG',
  'ACL',
  'MEMORY',
  'TIME',
]);

const WRITE_REDIS_COMMANDS = new Set([
  'SET',
  'SETEX',
  'DEL',
  'UNLINK',
  'EXPIRE',
  'PEXPIRE',
  'PERSIST',
  'INCR',
  'DECR',
  'LPUSH',
  'RPUSH',
  'LPOP',
  'RPOP',
  'SADD',
  'SREM',
  'HSET',
  'HDEL',
]);

const BANNED_REDIS_COMMANDS = new Set([
  'FLUSHALL',
  'FLUSHDB',
  'SHUTDOWN',
  'DEBUG',
  'EVAL',
  'EVALSHA',
  'SCRIPT',
  'SLAVEOF',
  'REPLICAOF',
  'MODULE',
  'SAVE',
  'BGSAVE',
]);

const ALLOWED_EVICTION_POLICIES = [
  'noeviction',
  'volatile-lru',
  'allkeys-lru',
  'volatile-lfu',
  'allkeys-lfu',
  'volatile-ttl',
  'volatile-random',
  'allkeys-random',
] as const;

function parseRedisInfo(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = trimmed.indexOf(':');
    if (sep > 0) {
      map[trimmed.slice(0, sep)] = trimmed.slice(sep + 1);
    }
  }
  return map;
}

export async function getRedisOverviewAndMetrics() {
  const pingStart = Date.now();
  await redisConnection.ping();
  const pingLatencyMs = Date.now() - pingStart;

  const rawInfo = await redisConnection.info();
  const info = parseRedisInfo(rawInfo);

  let evictionPolicy = info.maxmemory_policy || 'unknown';
  let maxmemoryBytes = Number(info.maxmemory || 0);
  try {
    const cfgPolicy = (await redisConnection.config('GET', 'maxmemory-policy')) as string[];
    if (Array.isArray(cfgPolicy) && cfgPolicy[1]) evictionPolicy = cfgPolicy[1];
    const cfgMax = (await redisConnection.config('GET', 'maxmemory')) as string[];
    if (Array.isArray(cfgMax) && cfgMax[1]) maxmemoryBytes = Number(cfgMax[1]);
  } catch {
    // Managed Redis providers may disable CONFIG GET; fall back to INFO fields
  }

  const usedMemoryBytes = Number(info.used_memory || 0);
  const usedMemoryRssBytes = Number(info.used_memory_rss || 0);
  const keyspaceHits = Number(info.keyspace_hits || 0);
  const keyspaceMisses = Number(info.keyspace_misses || 0);
  const hitRatePercent =
    keyspaceHits + keyspaceMisses > 0
      ? Number(((keyspaceHits / (keyspaceHits + keyspaceMisses)) * 100).toFixed(2))
      : 100;

  let totalKeys = 0;
  const databases: Array<{ db: string; keys: number; expires: number; avgTtlMs: number }> = [];
  for (const [k, v] of Object.entries(info)) {
    if (/^db\d+$/.test(k)) {
      const parts = Object.fromEntries(
        v.split(',').map((pair) => pair.split('='))
      );
      const keys = Number(parts.keys || 0);
      totalKeys += keys;
      databases.push({
        db: k,
        keys,
        expires: Number(parts.expires || 0),
        avgTtlMs: Number(parts.avg_ttl || 0),
      });
    }
  }

  const memoryUtilizationPct =
    maxmemoryBytes > 0
      ? Number(((usedMemoryBytes / maxmemoryBytes) * 100).toFixed(1))
      : null;

  const alerts: Array<{ severity: 'info' | 'warn'; title: string; detail: string }> = [];
  if (evictionPolicy !== 'noeviction' && evictionPolicy !== 'unknown') {
    alerts.push({
      severity: 'warn',
      title: `Eviction policy is "${evictionPolicy}"`,
      detail: 'BullMQ recommends "noeviction" so delayed or queued review dispatches are never evicted under memory pressure.',
    });
  }
  if (memoryUtilizationPct !== null && memoryUtilizationPct >= 80) {
    alerts.push({
      severity: 'warn',
      title: `High Redis dataset memory (${memoryUtilizationPct}%)`,
      detail: `Used ${info.used_memory_human || usedMemoryBytes} of configured maxmemory.`,
    });
  }
  if (Number(info.rejected_connections || 0) > 0) {
    alerts.push({
      severity: 'warn',
      title: `${info.rejected_connections} rejected client connection(s)`,
      detail: 'maxclients limit was reached; inspect active BullMQ worker and API connections.',
    });
  }
  if (alerts.length === 0) {
    alerts.push({
      severity: 'info',
      title: 'Redis instance health & memory thresholds nominal',
      detail: `Ping ${pingLatencyMs}ms · Hit rate ${hitRatePercent}% · ${totalKeys} total key(s).`,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    pingLatencyMs,
    server: {
      redisVersion: info.redis_version || 'unknown',
      mode: info.redis_mode || 'standalone',
      os: info.os || 'linux',
      uptimeSeconds: Number(info.uptime_in_seconds || 0),
      tcpPort: Number(info.tcp_port || 6379),
    },
    memory: {
      usedMemoryBytes,
      usedMemoryHuman: info.used_memory_human || '0B',
      usedMemoryRssBytes,
      usedMemoryPeakHuman: info.used_memory_peak_human || '0B',
      maxmemoryBytes,
      maxmemoryHuman: info.maxmemory_human || 'Unlimited',
      memoryUtilizationPct,
      evictionPolicy,
      fragmentationRatio: Number(info.mem_fragmentation_ratio || 1),
    },
    throughput: {
      instantaneousOpsPerSec: Number(info.instantaneous_ops_per_sec || 0),
      totalCommandsProcessed: Number(info.total_commands_processed || 0),
      keyspaceHits,
      keyspaceMisses,
      hitRatePercent,
      evictedKeys: Number(info.evicted_keys || 0),
      expiredKeys: Number(info.expired_keys || 0),
      netInputBytes: Number(info.total_net_input_bytes || 0),
      netOutputBytes: Number(info.total_net_output_bytes || 0),
    },
    clients: {
      connectedClients: Number(info.connected_clients || 0),
      blockedClients: Number(info.blocked_clients || 0),
      maxClients: Number(info.maxclients || 10000),
      rejectedConnections: Number(info.rejected_connections || 0),
    },
    keyspace: {
      totalKeys,
      databases,
    },
    alerts,
  };
}

export async function updateRedisEvictionPolicy(policy: string) {
  if (!ALLOWED_EVICTION_POLICIES.includes(policy as (typeof ALLOWED_EVICTION_POLICIES)[number])) {
    throw new Error(`Unsupported maxmemory-policy "${policy}"`);
  }
  await redisConnection.config('SET', 'maxmemory-policy', policy);
  return { evictionPolicy: policy };
}

export async function getRedisSlowlog(limit = 25) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const raw = (await redisConnection.slowlog('GET', safeLimit)) as Array<
    [number, number, number, string[], string?, string?]
  >;
  const entries = (Array.isArray(raw) ? raw : []).map((row) => ({
    id: Number(row[0] ?? 0),
    timestamp: new Date(Number(row[1] ?? 0) * 1000).toISOString(),
    durationMicros: Number(row[2] ?? 0),
    command: Array.isArray(row[3]) ? row[3].join(' ') : String(row[3] ?? ''),
    clientAddr: row[4] || null,
    clientName: row[5] || null,
  }));
  return { entries };
}

export async function resetRedisSlowlog() {
  await redisConnection.slowlog('RESET');
  return { reset: true };
}

export async function scanRedisKeys(pattern = '*', limit = 60) {
  const safePattern = pattern.trim() || '*';
  const maxKeys = Math.max(1, Math.min(150, Math.trunc(limit)));
  const found: string[] = [];
  let cursor = '0';
  let iterations = 0;

  do {
    const [nextCursor, batch] = await redisConnection.scan(
      cursor,
      'MATCH',
      safePattern,
      'COUNT',
      100
    );
    cursor = nextCursor;
    for (const key of batch) {
      if (!found.includes(key)) {
        found.push(key);
        if (found.length >= maxKeys) break;
      }
    }
    iterations += 1;
  } while (cursor !== '0' && found.length < maxKeys && iterations < 12);

  const items = await Promise.all(
    found.map(async (key) => {
      const [type, ttl] = await Promise.all([
        redisConnection.type(key),
        redisConnection.ttl(key),
      ]);
      return { key, type, ttlSeconds: ttl };
    })
  );

  return {
    pattern: safePattern,
    count: items.length,
    truncated: cursor !== '0',
    keys: items,
  };
}

export async function inspectRedisKey(key: string) {
  if (!key) throw new Error('Key is required');
  const [exists, type, ttlSeconds] = await Promise.all([
    redisConnection.exists(key),
    redisConnection.type(key),
    redisConnection.ttl(key),
  ]);
  if (!exists) {
    throw new Error(`Key "${key}" does not exist or has expired`);
  }

  let memoryBytes: number | null = null;
  try {
    const mem = await redisConnection.call('MEMORY', 'USAGE', key);
    if (typeof mem === 'number') memoryBytes = mem;
  } catch {
    // MEMORY USAGE may be unavailable on older engines
  }

  let preview: unknown = null;
  if (type === 'string') {
    preview = await redisConnection.get(key);
  } else if (type === 'hash') {
    preview = await redisConnection.hgetall(key);
  } else if (type === 'list') {
    preview = {
      length: await redisConnection.llen(key),
      sample: await redisConnection.lrange(key, 0, 24),
    };
  } else if (type === 'set') {
    preview = {
      cardinality: await redisConnection.scard(key),
      sample: (await redisConnection.smembers(key)).slice(0, 25),
    };
  } else if (type === 'zset') {
    preview = {
      cardinality: await redisConnection.zcard(key),
      sample: await redisConnection.zrange(key, 0, 24, 'WITHSCORES'),
    };
  } else {
    preview = `[${type} structure]`;
  }

  return { key, type, ttlSeconds, memoryBytes, preview };
}

export async function mutateRedisKey(params: {
  key: string;
  action: 'DEL' | 'EXPIRE' | 'PERSIST';
  ttlSeconds?: number;
}) {
  if (!params.key) throw new Error('Key is required');
  if (params.action === 'DEL') {
    const deleted = await redisConnection.del(params.key);
    return { key: params.key, action: 'DEL', affected: deleted };
  }
  if (params.action === 'PERSIST') {
    const persisted = await redisConnection.persist(params.key);
    return { key: params.key, action: 'PERSIST', affected: persisted };
  }
  const ttl = Math.max(1, Math.trunc(params.ttlSeconds ?? 300));
  const updated = await redisConnection.expire(params.key, ttl);
  return { key: params.key, action: 'EXPIRE', ttlSeconds: ttl, affected: updated };
}

export async function executeRedisCliCommand(params: {
  command: string;
  allowWrite?: boolean;
}) {
  const tokens =
    params.command
      .trim()
      .match(/(?:[^\s"]+|"[^"]*")+/g)
      ?.map((t) => t.replace(/^"|"$/g, '')) ?? [];

  if (tokens.length === 0) {
    throw new Error('Redis CLI command cannot be empty');
  }

  const cmd = tokens[0].toUpperCase();
  if (BANNED_REDIS_COMMANDS.has(cmd)) {
    throw new Error(`Command "${cmd}" is blocked for platform safety.`);
  }

  const isRead = READ_ONLY_REDIS_COMMANDS.has(cmd);
  const isWrite = WRITE_REDIS_COMMANDS.has(cmd);

  if (!isRead && !isWrite) {
    throw new Error(`Command "${cmd}" is not in the permitted redis-cli command set.`);
  }
  if (isWrite && !params.allowWrite) {
    throw new Error(
      `Blocked mutating Redis command (${cmd}) while redis-cli is in Read-Only mode. Unlock Write Mode first.`
    );
  }

  const startedAt = Date.now();
  const rawResult = await redisConnection.call(cmd, ...tokens.slice(1));
  return {
    command: cmd,
    mode: isWrite ? 'WRITE' : 'READ',
    durationMs: Date.now() - startedAt,
    result: rawResult,
  };
}

export async function getRedisSecurityAndClients() {
  const rawClients = String(await redisConnection.client('LIST'));
  const clients = rawClients
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const fields = Object.fromEntries(
        line.split(' ').map((pair) => {
          const idx = pair.indexOf('=');
          return idx > 0 ? [pair.slice(0, idx), pair.slice(idx + 1)] : [pair, ''];
        })
      );
      return {
        id: fields.id || '',
        addr: fields.addr || '',
        name: fields.name || 'unnamed',
        ageSeconds: Number(fields.age || 0),
        idleSeconds: Number(fields.idle || 0),
        db: Number(fields.db || 0),
        cmd: fields.cmd || '',
      };
    });

  let aclUsers: string[] = [];
  let currentUser = 'default';
  try {
    currentUser = String(await redisConnection.call('ACL', 'WHOAMI'));
    const list = await redisConnection.call('ACL', 'LIST');
    if (Array.isArray(list)) aclUsers = list.map(String);
  } catch {
    aclUsers = ['user default on sanitize-payload ~* &* +@all'];
  }

  const tlsEnabled = Boolean(
    process.env.REDIS_URL?.startsWith('rediss://') || process.env.REDIS_TLS === 'true'
  );

  return {
    tlsEnabled,
    currentUser,
    aclUsers,
    clients,
  };
}
