import { Queue } from 'bullmq';
import { REVIEW_QUEUE_NAME } from '../../infrastructure/queues/ReviewQueue.js';
import { redisConnection } from '../../infrastructure/queues/redisConnection.js';

export interface PlatformFeatureFlags {
  maintenanceBanner: string;
  signupsEnabled: boolean;
  outboundSmsEnabled: boolean;
  outboundEmailEnabled: boolean;
  strictGeoBlockEnabled: boolean;
  updatedAt: string | null;
  updatedByAdminId: string | null;
}

const featureFlags: PlatformFeatureFlags = {
  maintenanceBanner: '',
  signupsEnabled: true,
  outboundSmsEnabled: true,
  outboundEmailEnabled: true,
  strictGeoBlockEnabled: true,
  updatedAt: null,
  updatedByAdminId: null,
};

export function getPlatformFeatureFlags(): PlatformFeatureFlags {
  return { ...featureFlags };
}

export function updatePlatformFeatureFlags(
  patch: Partial<Omit<PlatformFeatureFlags, 'updatedAt' | 'updatedByAdminId'>>,
  adminId?: string | null
): PlatformFeatureFlags {
  if (typeof patch.maintenanceBanner === 'string') featureFlags.maintenanceBanner = patch.maintenanceBanner.trim();
  if (typeof patch.signupsEnabled === 'boolean') featureFlags.signupsEnabled = patch.signupsEnabled;
  if (typeof patch.outboundSmsEnabled === 'boolean') featureFlags.outboundSmsEnabled = patch.outboundSmsEnabled;
  if (typeof patch.outboundEmailEnabled === 'boolean') featureFlags.outboundEmailEnabled = patch.outboundEmailEnabled;
  if (typeof patch.strictGeoBlockEnabled === 'boolean') featureFlags.strictGeoBlockEnabled = patch.strictGeoBlockEnabled;
  featureFlags.updatedAt = new Date().toISOString();
  featureFlags.updatedByAdminId = adminId ?? null;
  return getPlatformFeatureFlags();
}

let adminQueue: Queue | null = null;
function getAdminQueue(): Queue {
  if (!adminQueue) {
    adminQueue = new Queue(REVIEW_QUEUE_NAME, { connection: redisConnection });
  }
  return adminQueue;
}

export async function getReviewQueueStats() {
  const queue = getAdminQueue();
  const [counts, isPaused, failedJobs] = await Promise.all([
    queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
    queue.isPaused(),
    queue.getFailed(0, 10),
  ]);
  return {
    queueName: REVIEW_QUEUE_NAME,
    isPaused,
    counts: {
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      failed: counts.failed ?? 0,
      completed: counts.completed ?? 0,
    },
    recentFailedJobs: failedJobs.map((j) => ({
      id: j.id ?? '',
      name: j.name,
      attemptsMade: j.attemptsMade,
      failedReason: j.failedReason ?? 'Unknown error',
      timestamp: j.timestamp,
    })),
  };
}

export async function runReviewQueueAction(
  action: 'pause' | 'resume' | 'retry-failed' | 'clean-failed'
) {
  const queue = getAdminQueue();
  if (action === 'pause') {
    await queue.pause();
  } else if (action === 'resume') {
    await queue.resume();
  } else if (action === 'retry-failed') {
    const failed = await queue.getFailed(0, 50);
    await Promise.all(failed.map((job) => job.retry()));
  } else if (action === 'clean-failed') {
    await queue.clean(0, 100, 'failed');
  }
  return getReviewQueueStats();
}
