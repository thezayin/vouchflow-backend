import { Queue } from 'bullmq';
import { Channel } from '../../domain/entities/ReviewEntities.js';
import { IReviewQueue } from '../../domain/repositories/IReviewRepository.js';
import { redisConnection } from './redisConnection.js';

export const REVIEW_QUEUE_NAME = 'review-dispatch-queue';

export interface DispatchJobPayload {
  reviewRequestId: string;
  businessId: string;
  customerId: string;
  channel: Channel;
  requestId?: string;
}

export class BullMQReviewQueue implements IReviewQueue {
  private readonly queue: Queue<DispatchJobPayload>;

  constructor() {
    this.queue = new Queue<DispatchJobPayload>(REVIEW_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 5000, // 5s, 10s, 20s retries on failure
        },
        removeOnComplete: true,
        removeOnFail: false, // Keep failed jobs for dead-letter inspection
      },
    });
  }

  async enqueueDispatch(jobData: {
    reviewRequestId: string;
    businessId: string;
    customerId: string;
    channel: Channel;
    delayMs?: number;
    requestId?: string;
  }): Promise<void> {
    const { delayMs, ...payload } = jobData;

    await this.queue.add('dispatch-review', payload, {
      jobId: payload.reviewRequestId, // Prevents duplicate jobs for the same request
      delay: delayMs && delayMs > 0 ? delayMs : 0,
    });
  }

  async replayDispatch(payload: DispatchJobPayload): Promise<void> {
    const existingJob = await this.queue.getJob(payload.reviewRequestId);
    if (existingJob) {
      await existingJob.remove();
    }

    await this.queue.add('dispatch-review', payload, {
      jobId: payload.reviewRequestId,
    });
  }
}