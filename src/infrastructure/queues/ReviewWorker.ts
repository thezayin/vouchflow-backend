import { getPlatformFeatureFlags } from '../../shared/ops/opsConfigStore.js';
import { getProviderPauseState } from '../../shared/ops/providerControlStore.js';
import { Job, UnrecoverableError, Worker } from 'bullmq';
import { outboundWebhookService } from '../../application/webhooks/OutboundWebhookService.js';
import { logger } from '../../shared/logger/logger.js';
import { prisma } from '../database/prismaClient.js';
import {
  IMessagingProvider,
  renderMessageTemplate,
} from '../messaging/MessageDispatchers.js';
import { redisConnection } from './redisConnection.js';
import { DispatchJobPayload, REVIEW_QUEUE_NAME } from './ReviewQueue.js';

export function startReviewWorker(
  smsProvider: IMessagingProvider,
  emailProvider: IMessagingProvider
): Worker<DispatchJobPayload> {
  const worker = new Worker<DispatchJobPayload>(
    REVIEW_QUEUE_NAME,
    async (job: Job<DispatchJobPayload>) => {
      const { reviewRequestId, businessId, customerId, channel, requestId } =
        job.data;

      logger.info(
        {
          event: 'review.worker.processing',
          requestId,
          reviewRequestId,
          businessId,
          channel,
          attempt: job.attemptsMade + 1,
        },
        'Processing review dispatch job'
      );

      // 1. Fetch current request, business, and customer state
      const [reviewRequest, business, customer] = await Promise.all([
        prisma.reviewRequest.findUnique({ where: { id: reviewRequestId } }),
        prisma.business.findUnique({ where: { id: businessId } }),
        prisma.customer.findUnique({ where: { id: customerId } }),
      ]);

      const rawPauseState = getProviderPauseState();
      const flags = getPlatformFeatureFlags();
      const pauseState = {
        ...rawPauseState,
        smsPaused: rawPauseState.smsPaused || !flags.outboundSmsEnabled,
        emailPaused: rawPauseState.emailPaused || !flags.outboundEmailEnabled,
        reason: rawPauseState.reason || (!flags.outboundSmsEnabled || !flags.outboundEmailEnabled ? 'Disabled via Super-Admin feature flag' : null),
      };
      if ((channel === 'SMS' && pauseState.smsPaused) || (channel === 'EMAIL' && pauseState.emailPaused) || (channel === 'BOTH' && pauseState.smsPaused && pauseState.emailPaused)) {
        throw new Error(`PROVIDER_PAUSED_BY_ADMIN: ${pauseState.reason || 'Outbound dispatch temporarily paused'}`);
      }

      if (!reviewRequest || !business || !customer) {
        throw new UnrecoverableError(
          'MISSING_REQUEST_BUSINESS_OR_CUSTOMER_RECORD'
        );
      }

      if (reviewRequest.status === 'SENT') {
        logger.info(
          {
            event: 'review.worker.already_sent',
            requestId,
            reviewRequestId,
            businessId,
          },
          'Review request already marked SENT, skipping'
        );
        return;
      }

      // 2. Mark request as PROCESSING
      await prisma.reviewRequest.update({
        where: { id: reviewRequestId },
        data: { status: 'PROCESSING' },
      });

      // 3. Render personalized message
      const messageBody = renderMessageTemplate(business.messageTemplate, {
        customerName: customer.name,
        businessName: business.name,
        reviewUrl: business.reviewUrl,
      });

      const providerResults: Record<string, string> = {};
      const skippedChannels: string[] = [];
      const missingAddressChannels: string[] = [];

      const wantsSms = channel === 'SMS' || channel === 'BOTH';
      const wantsEmail = channel === 'EMAIL' || channel === 'BOTH';

      // 4. Dispatch SMS (respecting opt-out & channel-level idempotency)
      if (wantsSms) {
        if (customer.smsOptedOut) {
          skippedChannels.push('SMS_OPTED_OUT');
        } else if (reviewRequest.smsSentAt) {
          logger.info(
            {
              event: 'review.worker.sms_already_sent',
              requestId,
              reviewRequestId,
              businessId,
            },
            'SMS already sent on previous attempt, skipping'
          );
        } else if (customer.phoneNumber) {
          const smsRes = await smsProvider.send({
            to: customer.phoneNumber,
            body: messageBody,
            senderId: business.name,
            idempotencyKey: `${reviewRequestId}-sms`,
          });
          providerResults.smsMessageId = smsRes.providerMessageId;

          await prisma.reviewRequest.update({
            where: { id: reviewRequestId },
            data: { smsSentAt: new Date() },
          });
        } else {
          missingAddressChannels.push('SMS_MISSING_PHONE');
        }
      }

      // 5. Dispatch Email (respecting opt-out & channel-level idempotency)
      if (wantsEmail) {
        if (customer.emailOptedOut) {
          skippedChannels.push('EMAIL_OPTED_OUT');
        } else if (reviewRequest.emailSentAt) {
          logger.info(
            {
              event: 'review.worker.email_already_sent',
              requestId,
              reviewRequestId,
              businessId,
            },
            'Email already sent on previous attempt, skipping'
          );
        } else if (customer.email) {
          const emailRes = await emailProvider.send({
            to: customer.email,
            subject: `Quick favor for ${business.name}?`,
            body: messageBody,
            idempotencyKey: `${reviewRequestId}-email`,
          });
          providerResults.emailMessageId = emailRes.providerMessageId;

          await prisma.reviewRequest.update({
            where: { id: reviewRequestId },
            data: { emailSentAt: new Date() },
          });
        } else {
          missingAddressChannels.push('EMAIL_MISSING_ADDRESS');
        }
      }

      const sentAnything =
        Object.keys(providerResults).length > 0 ||
        Boolean(reviewRequest.smsSentAt) ||
        Boolean(reviewRequest.emailSentAt);

      // 6a. Fail unrecoverably if nothing was sent because requested destination addresses are missing
      if (!sentAnything && missingAddressChannels.length > 0) {
        throw new UnrecoverableError(
          `MISSING_CHANNEL_DESTINATION: ${missingAddressChannels.join(', ')}`
        );
      }

      // 6b. Handle case where every requested channel was opted out
      if (!sentAnything && skippedChannels.length > 0) {
        await prisma.$transaction([
          prisma.reviewRequest.update({
            where: { id: reviewRequestId },
            data: { status: 'FAILED' },
          }),
          prisma.activityLog.create({
            data: {
              businessId,
              reviewRequestId,
              eventType: 'SKIPPED_OPT_OUT',
              payload: { channel, skippedChannels, requestId },
            },
          }),
        ]);

        logger.warn(
          {
            event: 'review.worker.skipped_opt_out',
            requestId,
            reviewRequestId,
            businessId,
            skippedChannels,
          },
          'Dispatch skipped because customer opted out'
        );
        return;
      }

      // 7. Mark request as SENT and write audit log
      const sentAt = new Date();
      await prisma.$transaction([
        prisma.reviewRequest.update({
          where: { id: reviewRequestId },
          data: {
            status: 'SENT',
            sentAt,
          },
        }),
        prisma.activityLog.create({
          data: {
            businessId,
            reviewRequestId,
            eventType: 'MESSAGE_SENT',
            payload: {
              channel,
              requestId,
              skippedChannels,
              missingAddressChannels,
              ...providerResults,
            },
          },
        }),
      ]);

      logger.info(
        {
          event: 'review.worker.sent',
          requestId,
          reviewRequestId,
          businessId,
          providerResults,
          skippedChannels,
        },
        'Review request dispatched successfully'
      );

      // 8. Notify subscribed outbound business webhook
      if (
        business.outboundWebhookUrl &&
        business.outboundWebhookEvents.includes('review.sent')
      ) {
        const delivery = await outboundWebhookService.dispatch({
          targetUrl: business.outboundWebhookUrl,
          webhookSecret: business.webhookSecret,
          businessId,
          event: 'review.sent',
          data: {
            reviewRequestId,
            customerId,
            channel,
            sentAt: sentAt.toISOString(),
            ...providerResults,
          },
          requestId,
        });

        await prisma.activityLog.create({
          data: {
            businessId,
            reviewRequestId,
            eventType: delivery.delivered
              ? 'OUTBOUND_WEBHOOK_DELIVERED'
              : 'OUTBOUND_WEBHOOK_FAILED',
            payload: {
              event: 'review.sent',
              statusCode: delivery.statusCode ?? null,
              requestId,
            },
          },
        });
      }
    },
    {
      connection: redisConnection,
      concurrency: 5,
    }
  );

  // Handle retries and Dead Letter state on job failure
  worker.on('failed', async (job, err) => {
    if (!job) return;
    const { reviewRequestId, businessId, requestId } = job.data;
    const maxAttempts = job.opts.attempts ?? 3;
    const isUnrecoverable = err instanceof UnrecoverableError;
    const isFinalFailure = isUnrecoverable || job.attemptsMade >= maxAttempts;

    logger.error(
      {
        event: isFinalFailure
          ? 'review.worker.dead_letter'
          : 'review.worker.retry_scheduled',
        requestId,
        reviewRequestId,
        businessId,
        attempt: job.attemptsMade,
        maxAttempts,
        isUnrecoverable,
        isFinalFailure,
        err: err.message,
      },
      isFinalFailure
        ? 'Review dispatch moved to DEAD_LETTER'
        : 'Review dispatch failed, retry scheduled'
    );

    try {
      await prisma.$transaction([
        prisma.reviewRequest.update({
          where: { id: reviewRequestId },
          data: {
            status: isFinalFailure ? 'DEAD_LETTER' : 'FAILED',
            retryCount: job.attemptsMade,
          },
        }),
        prisma.activityLog.create({
          data: {
            businessId,
            reviewRequestId,
            eventType: isFinalFailure ? 'DEAD_LETTER_FAILED' : 'RETRY_SCHEDULED',
            errorMessage: err.message,
            payload: {
              attempt: job.attemptsMade,
              maxAttempts,
              isUnrecoverable,
              requestId,
            },
          },
        }),
      ]);

      const biz = await prisma.business.findUnique({
        where: { id: businessId },
        select: {
          webhookSecret: true,
          outboundWebhookUrl: true,
          outboundWebhookEvents: true,
        },
      });
      const webhookEvent = isFinalFailure
        ? 'review.dead_letter'
        : 'review.failed';

      if (
        biz?.outboundWebhookUrl &&
        biz.outboundWebhookEvents.includes(webhookEvent)
      ) {
        await outboundWebhookService.dispatch({
          targetUrl: biz.outboundWebhookUrl,
          webhookSecret: biz.webhookSecret,
          businessId,
          event: webhookEvent,
          data: {
            reviewRequestId,
            attempt: job.attemptsMade,
            maxAttempts,
            error: err.message,
          },
          requestId,
        });
      }
    } catch (dbErr) {
      logger.error(
        {
          event: 'review.worker.failed_hook_db_error',
          requestId,
          reviewRequestId,
          businessId,
          err: dbErr,
        },
        'Failed to persist worker failure status (record may have been deleted)'
      );
    }
  });

  return worker;
}