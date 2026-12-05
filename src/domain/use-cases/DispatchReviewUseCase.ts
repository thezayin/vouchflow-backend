import crypto from 'node:crypto';
import {
  releaseQuotaSlots,
  reserveQuotaSlots,
} from '../../shared/billing/quotaService.js';
import { isContactSuppressed } from '../../shared/compliance/contactSuppression.js';
import { AppError } from '../../shared/errors/AppError.js';
import {
  normalizeEmail,
  normalizePhoneNumber,
} from '../../shared/validation/contactNormalizer.js';
import { Channel } from '../entities/ReviewEntities.js';
import {
  IReviewQueue,
  IReviewRepository,
} from '../repositories/IReviewRepository.js';

export interface DispatchReviewInput {
  businessId: string;
  webhookSecret?: string;
  customerName?: string;
  phoneNumber?: string;
  email?: string;
  channelOverride?: Channel;
  delayMinutes?: number;
  requestId?: string;
  quotaAlreadyReserved?: boolean;
}

function isSecretValid(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export class DispatchReviewUseCase {
  constructor(
    private readonly repository: IReviewRepository,
    private readonly queue: IReviewQueue
  ) {}

  async execute(input: DispatchReviewInput) {
    // 1. Verify business exists
    const business = await this.repository.findBusinessById(input.businessId);
    if (!business) {
      throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
    }

    // 2. Constant-time webhook secret check
    if (
      input.webhookSecret !== undefined &&
      !isSecretValid(input.webhookSecret, business.webhookSecret)
    ) {
      await this.repository.logActivity({
        businessId: business.id,
        eventType: 'UNAUTHORIZED_WEBHOOK',
        errorMessage: 'Invalid webhook secret provided',
        payload: { requestId: input.requestId },
      });
      throw AppError.unauthorized(
        'Invalid webhook secret',
        'INVALID_WEBHOOK_SECRET'
      );
    }

    // 3. Determine channel, normalize & validate contact details
    const channel = input.channelOverride ?? business.defaultChannel;
    const normalizedPhone = normalizePhoneNumber(input.phoneNumber);
    const normalizedEmail = normalizeEmail(input.email);

    if ((channel === 'SMS' || channel === 'BOTH') && !normalizedPhone) {
      throw AppError.badRequest(
        'Phone number is required for SMS channel',
        'PHONE_NUMBER_REQUIRED_FOR_SMS'
      );
    }
    if ((channel === 'EMAIL' || channel === 'BOTH') && !normalizedEmail) {
      throw AppError.badRequest(
        'Email is required for EMAIL channel',
        'EMAIL_REQUIRED_FOR_EMAIL_CHANNEL'
      );
    }

    // 4. Keyed suppression check (persists across GDPR customer erasure)
    const smsSuppressed =
      normalizedPhone && (channel === 'SMS' || channel === 'BOTH')
        ? await isContactSuppressed({
            businessId: business.id,
            channel: 'SMS',
            normalizedContact: normalizedPhone,
          })
        : false;

    const emailSuppressed =
      normalizedEmail && (channel === 'EMAIL' || channel === 'BOTH')
        ? await isContactSuppressed({
            businessId: business.id,
            channel: 'EMAIL',
            normalizedContact: normalizedEmail,
          })
        : false;

    if (
      (channel === 'SMS' && smsSuppressed) ||
      (channel === 'EMAIL' && emailSuppressed) ||
      (channel === 'BOTH' && smsSuppressed && emailSuppressed)
    ) {
      await this.repository.logActivity({
        businessId: business.id,
        eventType: 'SKIPPED_SUPPRESSED_CONTACT',
        payload: { channel, requestId: input.requestId },
      });
      throw AppError.conflict(
        'Recipient has previously opted out or requested erasure on the selected channel(s)',
        'CUSTOMER_OPTED_OUT'
      );
    }

    // 5. Find or create customer atomically using normalized identifiers
    const customer = await this.repository.findOrCreateCustomer({
      businessId: business.id,
      name: input.customerName?.trim(),
      phoneNumber: normalizedPhone,
      email: normalizedEmail,
    });

    // 6. Anti-spam cooldown guard
    const isWithinCooldown = await this.repository.hasRecentRequest(
      business.id,
      customer.id,
      business.cooldownDays
    );

    if (isWithinCooldown) {
      await this.repository.logActivity({
        businessId: business.id,
        eventType: 'SKIPPED_COOLDOWN',
        payload: {
          customerId: customer.id,
          cooldownDays: business.cooldownDays,
          requestId: input.requestId,
        },
      });
      throw AppError.conflict(
        `Customer already received a review request within the last ${business.cooldownDays} days`,
        'CUSTOMER_IN_COOLDOWN_PERIOD'
      );
    }

    // 7. Atomically reserve 1 quota slot (unless bulk dispatch pre-reserved N slots)
    const reservedHere = !input.quotaAlreadyReserved;
    if (reservedHere) {
      await reserveQuotaSlots(business.id, 1);
    }

    try {
      const delayMs = (input.delayMinutes ?? 0) * 60 * 1000;
      const scheduledFor = new Date(Date.now() + delayMs);

      const reviewRequest = await this.repository.createReviewRequest({
        businessId: business.id,
        customerId: customer.id,
        channel,
        scheduledFor,
      });

      await this.queue.enqueueDispatch({
        reviewRequestId: reviewRequest.id,
        businessId: business.id,
        customerId: customer.id,
        channel,
        delayMs,
        requestId: input.requestId,
      });

      await this.repository.logActivity({
        businessId: business.id,
        reviewRequestId: reviewRequest.id,
        eventType: 'REVIEW_QUEUED',
        payload: {
          channel,
          customerId: customer.id,
          scheduledFor: scheduledFor.toISOString(),
          requestId: input.requestId,
        },
      });

      return {
        requestId: reviewRequest.id,
        status: reviewRequest.status,
        scheduledFor,
      };
    } catch (err) {
      if (reservedHere) {
        await releaseQuotaSlots(business.id, 1).catch(() => undefined);
      }
      throw err;
    }
  }
}