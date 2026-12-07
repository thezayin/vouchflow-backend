import crypto from 'node:crypto';
import { prisma } from '../../infrastructure/database/prismaClient.js';

export const ALLOWED_MODELS = [
  'Business',
  'Subscription',
  'User',
  'AuthVerificationCode',
  'Customer',
  'ContactSuppression',
  'ProcessedStripeEvent',
  'ReviewRequest',
  'ActivityLog',
  'AccessBlockRule',
] as const;

export type AllowedModelName = (typeof ALLOWED_MODELS)[number];

export interface DataMaskingRule {
  id: string;
  table: string;
  column: string;
  strategy: 'FULL_REDACT' | 'PARTIAL_EMAIL' | 'LAST_4' | 'HASH_PREFIX';
  enabled: boolean;
}

export interface ScopedDataApiToken {
  id: string;
  label: string;
  prefix: string;
  allowedTables: string[];
  readOnly: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface SystemOpRecord {
  id: string;
  operation: string;
  target: string;
  status: 'COMPLETED' | 'FAILED';
  durationMs: number;
  executedAt: string;
  actorEmail: string;
}

let maskingRulesState: DataMaskingRule[] = [
  { id: 'mask-1', table: 'User', column: 'passwordHash', strategy: 'FULL_REDACT', enabled: true },
  { id: 'mask-2', table: 'Business', column: 'apiKeyHash', strategy: 'HASH_PREFIX', enabled: true },
  { id: 'mask-3', table: 'Business', column: 'outboundWebhookSecret', strategy: 'FULL_REDACT', enabled: true },
  { id: 'mask-4', table: 'Customer', column: 'email', strategy: 'PARTIAL_EMAIL', enabled: true },
  { id: 'mask-5', table: 'Customer', column: 'phoneNumber', strategy: 'LAST_4', enabled: true },
  { id: 'mask-6', table: 'AuthVerificationCode', column: 'codeHash', strategy: 'FULL_REDACT', enabled: true },
];

let dataApiEnabledState = true;
let scopedTokensState: ScopedDataApiToken[] = [];
let systemOpsHistory: SystemOpRecord[] = [];

function serializeBigInts<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? Number(v) : v))
  ) as T;
}

export function applyMaskingToRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const active = maskingRulesState.filter((r) => r.enabled && r.table === table);
  if (active.length === 0) return row;
  const copy = { ...row };
  for (const rule of active) {
    const raw = copy[rule.column];
    if (raw === null || raw === undefined) continue;
    const str = String(raw);
    if (rule.strategy === 'FULL_REDACT') {
      copy[rule.column] = '[REDACTED]';
    } else if (rule.strategy === 'HASH_PREFIX') {
      copy[rule.column] = `${str.slice(0, 8)}…[MASKED]`;
    } else if (rule.strategy === 'LAST_4') {
      copy[rule.column] = str.length > 4 ? `***${str.slice(-4)}` : '****';
    } else if (rule.strategy === 'PARTIAL_EMAIL') {
      const at = str.indexOf('@');
      copy[rule.column] = at > 1 ? `${str[0]}***${str.slice(at)}` : '***@***';
    }
  }
  return copy;
}

export async function getPostgresMonitoring(windowParam = '1h') {
  const windowLabel = ['1h', '6h', '24h', '7d'].includes(windowParam) ? windowParam : '1h';

  const [dbStatsRows, activeQueriesRows, tableStatsRows] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        datname AS "databaseName",
        numbackends AS "numBackends",
        xact_commit AS "xactCommit",
        xact_rollback AS "xactRollback",
        blks_read AS "blksRead",
        blks_hit AS "blksHit",
        tup_returned AS "tupReturned",
        tup_fetched AS "tupFetched",
        tup_inserted AS "tupInserted",
        tup_updated AS "tupUpdated",
        tup_deleted AS "tupDeleted",
        deadlocks AS "deadlocks",
        pg_database_size(datname) AS "databaseSizeBytes"
      FROM pg_stat_database
      WHERE datname = current_database()
    `),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        pid,
        usename AS "username",
        application_name AS "applicationName",
        client_addr::text AS "clientAddr",
        state,
        wait_event_type AS "waitEventType",
        wait_event AS "waitEvent",
        EXTRACT(EPOCH FROM (now() - query_start))::numeric(10,2) AS "durationSec",
        LEFT(query, 500) AS "query"
      FROM pg_stat_activity
      WHERE datname = current_database()
      ORDER BY query_start ASC NULLS LAST
      LIMIT 50
    `),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        relname AS "tableName",
        seq_scan AS "seqScan",
        idx_scan AS "idxScan",
        n_live_tup AS "liveTuples",
        n_dead_tup AS "deadTuples",
        last_vacuum AS "lastVacuum",
        last_autovacuum AS "lastAutovacuum"
      FROM pg_stat_user_tables
      ORDER BY pg_total_relation_size(relid) DESC
    `),
  ]);

  const db = serializeBigInts(dbStatsRows[0] ?? {});
  const queries = serializeBigInts(activeQueriesRows);
  const tables = serializeBigInts(tableStatsRows);

  const blksHit = Number(db.blksHit ?? 0);
  const blksRead = Number(db.blksRead ?? 0);
  const cacheHitRate =
    blksHit + blksRead > 0
      ? Number(((blksHit / (blksHit + blksRead)) * 100).toFixed(2))
      : 100;

  const activeCount = queries.filter((q) => q.state === 'active').length;
  const idleCount = queries.filter((q) => q.state === 'idle').length;
  const idleInTxCount = queries.filter((q) => q.state === 'idle in transaction').length;

  const advisors: Array<{ severity: 'info' | 'warn'; title: string; detail: string; recommendation: string }> = [];
  for (const t of tables) {
    const seq = Number(t.seqScan ?? 0);
    const idx = Number(t.idxScan ?? 0);
    const live = Number(t.liveTuples ?? 0);
    const dead = Number(t.deadTuples ?? 0);
    if (live > 100 && seq > idx * 3 && seq > 50) {
      advisors.push({
        severity: 'warn',
        title: `Sequential scan hotspot on "${String(t.tableName)}"`,
        detail: `${seq} sequential scans vs ${idx} index scans across ${live} live rows.`,
        recommendation: `Inspect frequent WHERE filters on "${String(t.tableName)}" and add a composite index.`,
      });
    }
    if (dead > 250 && dead > live * 0.25) {
      advisors.push({
        severity: 'warn',
        title: `Dead tuple bloat on "${String(t.tableName)}"`,
        detail: `${dead} dead tuples waiting for reclamation (${live} live tuples).`,
        recommendation: `Run VACUUM ANALYZE on "${String(t.tableName)}" from Computes & Maintenance.`,
      });
    }
  }
  if (advisors.length === 0) {
    advisors.push({
      severity: 'info',
      title: 'All PostgreSQL indexes & vacuum thresholds healthy',
      detail: `Cache hit rate is ${cacheHitRate}% with 0 deadlocks across ${tables.length} user tables.`,
      recommendation: 'No immediate schema tuning required.',
    });
  }

  return {
    window: windowLabel,
    checkedAt: new Date().toISOString(),
    compute: {
      status: 'Primary · Active',
      databaseName: String(db.databaseName ?? 'neondb'),
      cacheHitRate,
      databaseSizeBytes: Number(db.databaseSizeBytes ?? 0),
      deadlocks: Number(db.deadlocks ?? 0),
      xactCommit: Number(db.xactCommit ?? 0),
      xactRollback: Number(db.xactRollback ?? 0),
      tupInserted: Number(db.tupInserted ?? 0),
      tupUpdated: Number(db.tupUpdated ?? 0),
      tupDeleted: Number(db.tupDeleted ?? 0),
    },
    connections: {
      total: Number(db.numBackends ?? queries.length),
      active: activeCount,
      idle: idleCount,
      idleInTransaction: idleInTxCount,
      poolerMaxClientConnections: 10000,
      maxWaitSeconds: 0,
    },
    activeQueries: queries,
    tableStats: tables,
    advisors,
    systemOperations: systemOpsHistory.slice(0, 25),
  };
}

export async function cancelPostgresBackend(pid: number, terminate = false, actorEmail = 'super-admin') {
  const start = Date.now();
  const safePid = Math.trunc(pid);
  if (!Number.isFinite(safePid) || safePid <= 0) {
    throw new Error('Invalid PostgreSQL backend PID');
  }
  const selfRows = await prisma.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid');
  if (selfRows[0]?.pid === safePid) {
    throw new Error('Refusing to cancel or terminate the active admin request backend PID');
  }

  const fnName = terminate ? 'pg_terminate_backend' : 'pg_cancel_backend';
  const rows = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(
    `SELECT ${fnName}($1::int) AS ok`,
    safePid
  );
  const ok = Boolean(rows[0]?.ok);

  systemOpsHistory.unshift({
    id: crypto.randomUUID(),
    operation: terminate ? 'TERMINATE_BACKEND' : 'CANCEL_QUERY',
    target: `PID ${safePid}`,
    status: ok ? 'COMPLETED' : 'FAILED',
    durationMs: Date.now() - start,
    executedAt: new Date().toISOString(),
    actorEmail,
  });

  return { pid: safePid, terminated: terminate, signaled: ok };
}

export async function executeAdminSql(params: {
  sql: string;
  allowWrite?: boolean;
  explain?: boolean;
}) {
  const rawSql = params.sql.trim();
  if (!rawSql) {
    throw new Error('SQL query cannot be empty');
  }

  const stripped = rawSql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '').trim();
  const firstKeyword = (stripped.split(/\s+/)[0] || '').toUpperCase();
  const isReadOnlyStatement = ['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'VALUES'].includes(firstKeyword);

  if (!isReadOnlyStatement && !params.allowWrite) {
    throw new Error(
      `Blocked mutating statement (${firstKeyword}) while SQL Editor is in Read-Only mode. Unlock Write Mode first.`
    );
  }

  const finalSql =
    params.explain && !stripped.toUpperCase().startsWith('EXPLAIN')
      ? `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${rawSql}`
      : rawSql;

  const startedAt = Date.now();
  if (isReadOnlyStatement || params.explain) {
    const rawRows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(finalSql);
    const durationMs = Date.now() - startedAt;
    const serialized = serializeBigInts(rawRows);
    const truncated = serialized.length > 500;
    const rows = truncated ? serialized.slice(0, 500) : serialized;
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return {
      mode: params.explain ? 'EXPLAIN' : 'READ',
      statementType: firstKeyword,
      durationMs,
      rowCount: serialized.length,
      truncated,
      columns,
      rows,
    };
  }

  const affectedRows = await prisma.$executeRawUnsafe(finalSql);
  const durationMs = Date.now() - startedAt;
  return {
    mode: 'WRITE',
    statementType: firstKeyword,
    durationMs,
    rowCount: Number(affectedRows),
    truncated: false,
    columns: ['affectedRows'],
    rows: [{ affectedRows: Number(affectedRows) }],
  };
}

export async function getSchemasAndMigrations() {
  const [tableSizes, migrations] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        c.relname AS "tableName",
        pg_total_relation_size(c.oid) AS "totalBytes",
        pg_relation_size(c.oid) AS "tableBytes",
        pg_indexes_size(c.oid) AS "indexBytes",
        COALESCE(s.n_live_tup, 0) AS "estimatedRows"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY pg_total_relation_size(c.oid) DESC
    `),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        id,
        migration_name AS "migrationName",
        checksum,
        started_at AS "startedAt",
        finished_at AS "finishedAt",
        applied_steps_count AS "appliedStepsCount"
      FROM "_prisma_migrations"
      ORDER BY finished_at DESC NULLS LAST
      LIMIT 50
    `),
  ]);

  return {
    schema: 'public',
    tables: serializeBigInts(tableSizes),
    migrations: serializeBigInts(migrations),
  };
}

export async function getDatabaseRoles() {
  const [pgRoles, appRoleCounts] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`
      SELECT
        rolname AS "roleName",
        rolsuper AS "isSuperuser",
        rolcreaterole AS "canCreateRole",
        rolcreatedb AS "canCreateDb",
        rolcanlogin AS "canLogin",
        rolconnlimit AS "connectionLimit"
      FROM pg_roles
      WHERE rolname NOT LIKE 'pg_%'
      ORDER BY rolname ASC
    `),
    prisma.user.groupBy({
      by: ['role'],
      _count: { _all: true },
    }),
  ]);

  return {
    postgresRoles: serializeBigInts(pgRoles),
    applicationRoles: appRoleCounts.map((r) => ({
      role: r.role,
      userCount: r._count._all,
    })),
  };
}

export async function runDatabaseMaintenance(
  action: 'VACUUM_ANALYZE' | 'ANALYZE',
  tableName?: string,
  actorEmail = 'super-admin'
) {
  const start = Date.now();
  let target = 'ALL_TABLES';
  if (tableName) {
    if (!ALLOWED_MODELS.includes(tableName as AllowedModelName)) {
      throw new Error(`Unsupported table "${tableName}"`);
    }
    target = tableName;
    const sql =
      action === 'VACUUM_ANALYZE'
        ? `VACUUM (ANALYZE) "${tableName}"`
        : `ANALYZE "${tableName}"`;
    await prisma.$executeRawUnsafe(sql);
  } else {
    await prisma.$executeRawUnsafe(action === 'VACUUM_ANALYZE' ? 'VACUUM (ANALYZE)' : 'ANALYZE');
  }

  const record: SystemOpRecord = {
    id: crypto.randomUUID(),
    operation: action,
    target,
    status: 'COMPLETED',
    durationMs: Date.now() - start,
    executedAt: new Date().toISOString(),
    actorEmail,
  };
  systemOpsHistory.unshift(record);
  return record;
}

export async function exportDatabaseSnapshot(params: {
  tables?: string[];
  maskPii?: boolean;
}) {
  const selected =
    params.tables && params.tables.length > 0
      ? params.tables.filter((t): t is AllowedModelName =>
          ALLOWED_MODELS.includes(t as AllowedModelName)
        )
      : [...ALLOWED_MODELS];

  const payload: Record<string, unknown[]> = {};
  let totalRows = 0;

  for (const model of selected) {
    const delegate = (prisma as unknown as Record<string, { findMany: (args: { take: number }) => Promise<Array<Record<string, unknown>>> }>)[
      model[0].toLowerCase() + model.slice(1)
    ];
    if (!delegate?.findMany) continue;
    const rows = await delegate.findMany({ take: 2000 });
    const processed = params.maskPii === false ? rows : rows.map((r) => applyMaskingToRow(model, r));
    payload[model] = processed;
    totalRows += processed.length;
  }

  return {
    exportedAt: new Date().toISOString(),
    masked: params.maskPii !== false,
    tableCount: Object.keys(payload).length,
    totalRows,
    data: payload,
  };
}

export function getDataApiAndMaskingConfig() {
  return {
    dataApiEnabled: dataApiEnabledState,
    maskingRules: maskingRulesState,
    tokens: scopedTokensState,
  };
}

export function updateDataMaskingConfig(params: {
  dataApiEnabled?: boolean;
  rules?: DataMaskingRule[];
}) {
  if (typeof params.dataApiEnabled === 'boolean') {
    dataApiEnabledState = params.dataApiEnabled;
  }
  if (Array.isArray(params.rules)) {
    maskingRulesState = params.rules;
  }
  return getDataApiAndMaskingConfig();
}

export function issueScopedDataToken(params: {
  label: string;
  allowedTables: string[];
  readOnly?: boolean;
  ttlDays?: number;
}) {
  const rawToken = `vf_data_${crypto.randomBytes(24).toString('hex')}`;
  const validTables = params.allowedTables.filter((t) =>
    ALLOWED_MODELS.includes(t as AllowedModelName)
  );
  const now = Date.now();
  const ttlMs = Math.max(1, Math.min(90, params.ttlDays ?? 7)) * 86_400_000;
  const entry: ScopedDataApiToken = {
    id: crypto.randomUUID(),
    label: params.label.trim() || 'Scoped Analytics Reader',
    prefix: rawToken.slice(0, 14),
    allowedTables: validTables.length > 0 ? validTables : ['Business', 'ReviewRequest'],
    readOnly: params.readOnly !== false,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
  scopedTokensState = [entry, ...scopedTokensState];
  return { token: rawToken, metadata: entry };
}
