import { Prisma } from '@prisma/client';
import {
  ActivityLog,
  Business,
  Customer,
  RequestStatus,
  ReviewRequest,
} from '../../domain/entities/ReviewEntities.js';
import {
  CreateActivityLogDTO,
  CreateCustomerDTO,
  CreateReviewRequestDTO,
  IReviewRepository,
} from '../../domain/repositories/IReviewRepository.js';
import { logger } from '../../shared/logger/logger.js';
import { prisma } from './prismaClient.js';

export class PrismaReviewRepository implements IReviewRepository {
  async findBusinessById(businessId: string): Promise<Business | null> {
    return prisma.business.findUnique({
      where: { id: businessId },
    });
  }

  async findOrCreateCustomer(data: CreateCustomerDTO): Promise<Customer> {
    const existing = await prisma.customer.findFirst({
      where: {
        businessId: data.businessId,
        OR: [
          ...(data.phoneNumber ? [{ phoneNumber: data.phoneNumber }] : []),
          ...(data.email ? [{ email: data.email }] : []),
        ],
      },
    });

    if (existing) {
      const updates: Prisma.CustomerUpdateInput = {};
      if (data.name && data.name !== existing.name) {
        updates.name = data.name;
      }
      if (data.phoneNumber && data.phoneNumber !== existing.phoneNumber) {
        updates.phoneNumber = data.phoneNumber;
      }
      if (data.email && data.email !== existing.email) {
        updates.email = data.email;
      }

      if (Object.keys(updates).length > 0) {
        try {
          return await prisma.customer.update({
            where: { id: existing.id },
            data: updates,
          });
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
          ) {
            logger.warn(
              {
                event: 'customer.contact_backfill.conflict',
                businessId: data.businessId,
                customerId: existing.id,
              },
              'Skipped customer contact back-fill due to unique constraint conflict'
            );
            return existing;
          }
          throw err;
        }
      }

      return existing;
    }

    try {
      return await prisma.customer.create({
        data: {
          businessId: data.businessId,
          name: data.name,
          phoneNumber: data.phoneNumber,
          email: data.email,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const retried = await prisma.customer.findFirst({
          where: {
            businessId: data.businessId,
            OR: [
              ...(data.phoneNumber ? [{ phoneNumber: data.phoneNumber }] : []),
              ...(data.email ? [{ email: data.email }] : []),
            ],
          },
        });
        if (retried) return retried;
      }
      throw err;
    }
  }

  async hasRecentRequest(
    businessId: string,
    customerId: string,
    cooldownDays: number
  ): Promise<boolean> {
    if (cooldownDays <= 0) return false;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - cooldownDays);

    const recent = await prisma.reviewRequest.findFirst({
      where: {
        businessId,
        customerId,
        createdAt: { gte: cutoffDate },
        OR: [
          { status: { in: ['QUEUED', 'PROCESSING', 'SENT', 'FAILED'] } },
          { sentAt: { not: null } },
          { smsSentAt: { not: null } },
          { emailSentAt: { not: null } },
        ],
      },
      select: { id: true },
    });

    return Boolean(recent);
  }

  async createReviewRequest(
    data: CreateReviewRequestDTO
  ): Promise<ReviewRequest> {
    return prisma.reviewRequest.create({
      data: {
        businessId: data.businessId,
        customerId: data.customerId,
        channel: data.channel,
        scheduledFor: data.scheduledFor ?? new Date(),
      },
    });
  }

  async updateRequestStatus(
    requestId: string,
    status: RequestStatus,
    sentAt?: Date
  ): Promise<void> {
    await prisma.reviewRequest.update({
      where: { id: requestId },
      data: {
        status,
        ...(sentAt ? { sentAt } : {}),
      },
    });
  }

  async logActivity(data: CreateActivityLogDTO): Promise<ActivityLog> {
    const created = await prisma.activityLog.create({
      data: {
        businessId: data.businessId,
        reviewRequestId: data.reviewRequestId,
        eventType: data.eventType,
        payload: data.payload
          ? (data.payload as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        errorMessage: data.errorMessage,
      },
    });

    return {
      ...created,
      payload: (created.payload as Record<string, unknown> | null) ?? null,
    };
  }
}