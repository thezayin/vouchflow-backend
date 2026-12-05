export interface RuntimeErrorEntry {
  id: string;
  fingerprint: string;
  message: string;
  stack?: string;
  method: string;
  path: string;
  requestId?: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

const MAX_ENTRIES = 150;
const errorMap = new Map<string, RuntimeErrorEntry>();

export function recordRuntimeError(input: {
  err: unknown;
  method: string;
  path: string;
  requestId?: string;
}): void {
  const message =
    input.err instanceof Error
      ? input.err.message
      : typeof input.err === 'string'
        ? input.err
        : 'Unknown runtime error';
  const stack = input.err instanceof Error ? input.err.stack : undefined;
  const fingerprint = `${input.method}:${input.path}:${message.slice(0, 120)}`;
  const now = new Date().toISOString();

  const existing = errorMap.get(fingerprint);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    existing.requestId = input.requestId ?? existing.requestId;
    if (stack) existing.stack = stack;
    errorMap.delete(fingerprint);
    errorMap.set(fingerprint, existing);
    return;
  }

  if (errorMap.size >= MAX_ENTRIES) {
    const oldestKey = errorMap.keys().next().value;
    if (oldestKey) errorMap.delete(oldestKey);
  }

  errorMap.set(fingerprint, {
    id: Buffer.from(fingerprint).toString('base64url').slice(0, 24),
    fingerprint,
    message,
    stack,
    method: input.method,
    path: input.path,
    requestId: input.requestId,
    count: 1,
    firstSeenAt: now,
    lastSeenAt: now,
  });
}

export function listRuntimeErrors(): RuntimeErrorEntry[] {
  return Array.from(errorMap.values()).reverse();
}
