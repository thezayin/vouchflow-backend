import { Channel, RequestStatus } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import {
  IMessagingProvider,
  renderMessageTemplate,
} from '../../infrastructure/messaging/MessageDispatchers.js';
import { JwtUserPayload } from '../../shared/auth/authUtils.js';
import { AppError } from '../../shared/errors/AppError.js';
import { serializeToCsv } from '../../shared/reporting/csvSerializer.js';
import {
  normalizeEmail,
  normalizePhoneNumber,
} from '../../shared/validation/contactNormalizer.js';

const sandboxTestSchema = z.object({
  customerName: z.string().min(1).optional(),
  phoneNumber: z.string().min(5).optional(),
  email: z.string().email().optional(),
  channel: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
  sendLive: z.boolean().default(false),
});

const VALID_STATUSES = new Set<RequestStatus>([
  'QUEUED',
  'PROCESSING',
  'SENT',
  'FAILED',
  'DEAD_LETTER',
]);

const VALID_CHANNELS = new Set<Channel>(['SMS', 'EMAIL', 'BOTH']);

const DAILY_SANDBOX_LIVE_CAP = 5;

export class AnalyticsController {
  constructor(
    private readonly smsProvider: IMessagingProvider,
    private readonly emailProvider: IMessagingProvider
  ) {}

  getBusinessAnalytics = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true, name: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const [
        statusGroups,
        channelGroups,
        totalCustomers,
        smsOptedOutCount,
        emailOptedOutCount,
      ] = await Promise.all([
        prisma.reviewRequest.groupBy({
          by: ['status'],
          where: { businessId },
          _count: { _all: true },
        }),
        prisma.reviewRequest.groupBy({
          by: ['channel'],
          where: { businessId },
          _count: { _all: true },
        }),
        prisma.customer.count({ where: { businessId } }),
        prisma.customer.count({ where: { businessId, smsOptedOut: true } }),
        prisma.customer.count({ where: { businessId, emailOptedOut: true } }),
      ]);

      const byStatus: Record<RequestStatus, number> = {
        QUEUED: 0,
        PROCESSING: 0,
        SENT: 0,
        FAILED: 0,
        DEAD_LETTER: 0,
      };

      for (const row of statusGroups) {
        byStatus[row.status] = row._count._all;
      }

      const byChannel: Record<Channel, number> = {
        SMS: 0,
        EMAIL: 0,
        BOTH: 0,
      };

      for (const row of channelGroups) {
        byChannel[row.channel] = row._count._all;
      }

      const totalRequests = Object.values(byStatus).reduce(
        (sum, count) => sum + count,
        0
      );
      const completedAttempts =
        byStatus.SENT + byStatus.FAILED + byStatus.DEAD_LETTER;
      const deliveryRate =
        completedAttempts > 0
          ? Number(((byStatus.SENT / completedAttempts) * 100).toFixed(2))
          : 0;

      res.json({
        businessId: business.id,
        businessName: business.name,
        totals: {
          requests: totalRequests,
          customers: totalCustomers,
          deliveryRatePercent: deliveryRate,
        },
        byStatus,
        byChannel,
        optOuts: {
          sms: smsOptedOutCount,
          email: emailOptedOutCount,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getFunnelAnalytics = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true, name: true },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const [requests, optedOutCustomers] = await Promise.all([
        prisma.reviewRequest.findMany({
          where: {
            businessId,
            createdAt: { gte: since },
          },
          select: {
            status: true,
            channel: true,
            scheduledFor: true,
            sentAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.customer.count({
          where: {
            businessId,
            OR: [{ smsOptedOut: true }, { emailOptedOut: true }],
          },
        }),
      ]);

      let sent = 0;
      let failedOrDeadLetter = 0;
      let inFlight = 0;
      let latencySumMs = 0;
      let latencyCount = 0;

      const channelBreakdown: Record<
        Channel,
        { total: number; sent: number; failed: number; deliveryRatePercent: number }
      > = {
        SMS: { total: 0, sent: 0, failed: 0, deliveryRatePercent: 0 },
        EMAIL: { total: 0, sent: 0, failed: 0, deliveryRatePercent: 0 },
        BOTH: { total: 0, sent: 0, failed: 0, deliveryRatePercent: 0 },
      };

      const dailyMap = new Map<
        string,
        { date: string; total: number; sent: number; failed: number }
      >();
      const hourCounts = new Array<number>(24).fill(0);

      for (const item of requests) {
        const dayKey = item.createdAt.toISOString().slice(0, 10);
        const dayBucket = dailyMap.get(dayKey) ?? {
          date: dayKey,
          total: 0,
          sent: 0,
          failed: 0,
        };
        dayBucket.total++;

        const ch = channelBreakdown[item.channel];
        ch.total++;

        if (item.status === 'SENT') {
          sent++;
          dayBucket.sent++;
          ch.sent++;

          if (item.sentAt) {
            hourCounts[item.sentAt.getUTCHours()]++;
            const baseline =
              item.scheduledFor > item.createdAt
                ? item.scheduledFor
                : item.createdAt;
            const deltaMs = Math.max(
              0,
              item.sentAt.getTime() - baseline.getTime()
            );
            latencySumMs += deltaMs;
            latencyCount++;
          }
        } else if (
          item.status === 'FAILED' ||
          item.status === 'DEAD_LETTER'
        ) {
          failedOrDeadLetter++;
          dayBucket.failed++;
          ch.failed++;
        } else {
          inFlight++;
        }

        dailyMap.set(dayKey, dayBucket);
      }

      for (const ch of Object.values(channelBreakdown)) {
        const completed = ch.sent + ch.failed;
        ch.deliveryRatePercent =
          completed > 0 ? Number(((ch.sent / completed) * 100).toFixed(2)) : 0;
      }

      const totalDispatched = requests.length;
      const deliveryConversionPercent =
        totalDispatched > 0
          ? Number(((sent / totalDispatched) * 100).toFixed(2))
          : 0;
      const averageLatencySeconds =
        latencyCount > 0
          ? Number((latencySumMs / latencyCount / 1000).toFixed(2))
          : 0;

      const peakHoursUtc = hourCounts
        .map((count, hourUtc) => ({ hourUtc, sentCount: count }))
        .filter((entry) => entry.sentCount > 0)
        .sort((a, b) => b.sentCount - a.sentCount)
        .slice(0, 5);

      res.status(200).json({
        businessId: business.id,
        windowDays: days,
        since: since.toISOString(),
        funnel: {
          totalDispatched,
          inFlight,
          delivered: sent,
          failedOrDeadLetter,
          optedOutCustomers,
          deliveryConversionPercent,
          averageLatencySeconds,
        },
        channelBreakdown,
        peakHoursUtc,
        dailySeries: Array.from(dailyMap.values()),
      });
    } catch (err) {
      next(err);
    }
  };

  exportRequestsCsv = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const rawStatus = req.query.status as string | undefined;
      const days = req.query.days
        ? Math.min(365, Math.max(1, Number(req.query.days)))
        : undefined;

      if (rawStatus && !VALID_STATUSES.has(rawStatus as RequestStatus)) {
        throw AppError.badRequest(
          'Invalid status filter',
          'VALIDATION_ERROR'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });
      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const where = {
        businessId,
        ...(rawStatus ? { status: rawStatus as RequestStatus } : {}),
        ...(days
          ? {
              createdAt: {
                gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000),
              },
            }
          : {}),
      };

      const requests = await prisma.reviewRequest.findMany({
        where,
        include: {
          customer: {
            select: {
              name: true,
              phoneNumber: true,
              email: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      });

      const headers = [
        'requestId',
        'status',
        'channel',
        'customerName',
        'phoneNumber',
        'email',
        'retryCount',
        'scheduledFor',
        'sentAt',
        'createdAt',
      ];

      const csv = serializeToCsv(
        headers,
        requests.map((r) => ({
          requestId: r.id,
          status: r.status,
          channel: r.channel,
          customerName: r.customer.name ?? '',
          phoneNumber: r.customer.phoneNumber ?? '',
          email: r.customer.email ?? '',
          retryCount: r.retryCount,
          scheduledFor: r.scheduledFor,
          sentAt: r.sentAt ?? '',
          createdAt: r.createdAt,
        }))
      );

      await prisma.activityLog.create({
        data: {
          businessId,
          eventType: 'REPORT_CSV_EXPORTED',
          payload: {
            report: 'review_requests',
            rowCount: requests.length,
            statusFilter: rawStatus ?? null,
            daysFilter: days ?? null,
          },
        },
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="vouchflow-requests-${businessId}.csv"`
      );
      res.status(200).send(csv);
    } catch (err) {
      next(err);
    }
  };

  exportCustomersCsv = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });
      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const customers = await prisma.customer.findMany({
        where: { businessId },
        include: {
          _count: {
            select: { reviewRequests: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 10_000,
      });

      const headers = [
        'customerId',
        'name',
        'phoneNumber',
        'email',
        'smsOptedOut',
        'emailOptedOut',
        'reviewRequestCount',
        'createdAt',
      ];

      const csv = serializeToCsv(
        headers,
        customers.map((c) => ({
          customerId: c.id,
          name: c.name ?? '',
          phoneNumber: c.phoneNumber ?? '',
          email: c.email ?? '',
          smsOptedOut: c.smsOptedOut,
          emailOptedOut: c.emailOptedOut,
          reviewRequestCount: c._count.reviewRequests,
          createdAt: c.createdAt,
        }))
      );

      await prisma.activityLog.create({
        data: {
          businessId,
          eventType: 'REPORT_CSV_EXPORTED',
          payload: {
            report: 'customers',
            rowCount: customers.length,
          },
        },
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="vouchflow-customers-${businessId}.csv"`
      );
      res.status(200).send(csv);
    } catch (err) {
      next(err);
    }
  };

  listReviewRequests = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const rawStatus = req.query.status as string | undefined;
      const rawChannel = req.query.channel as string | undefined;

      if (rawStatus && !VALID_STATUSES.has(rawStatus as RequestStatus)) {
        throw AppError.badRequest(
          'Invalid status query parameter',
          'VALIDATION_ERROR'
        );
      }
      if (rawChannel && !VALID_CHANNELS.has(rawChannel as Channel)) {
        throw AppError.badRequest(
          'Invalid channel query parameter',
          'VALIDATION_ERROR'
        );
      }

      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const skip = (page - 1) * limit;

      const where = {
        businessId,
        ...(rawStatus ? { status: rawStatus as RequestStatus } : {}),
        ...(rawChannel ? { channel: rawChannel as Channel } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.reviewRequest.findMany({
          where,
          include: {
            customer: {
              select: {
                id: true,
                name: true,
                phoneNumber: true,
                email: true,
                smsOptedOut: true,
                emailOptedOut: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.reviewRequest.count({ where }),
      ]);

      res.json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        items,
      });
    } catch (err) {
      next(err);
    }
  };

  sandboxTest = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const actor = res.locals.user as JwtUserPayload | undefined;
      const parsed = sandboxTestSchema.safeParse(req.body);

      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid sandbox test payload',
          'VALIDATION_ERROR'
        );
      }

      const business = await prisma.business.findUnique({
        where: { id: businessId },
      });

      if (!business) {
        throw AppError.notFound('Business not found', 'BUSINESS_NOT_FOUND');
      }

      const { customerName, phoneNumber, email, channel, sendLive } =
        parsed.data;
      const targetChannel = channel ?? business.defaultChannel;

      const renderedMessage = renderMessageTemplate(business.messageTemplate, {
        customerName: customerName || 'Sample Customer',
        businessName: business.name,
        reviewUrl: business.reviewUrl,
      });

      const dispatchResults: Record<string, string> = {};

      if (sendLive) {
        if (!actor || (actor.role !== 'OWNER' && actor.role !== 'SUPER_ADMIN')) {
          throw AppError.forbidden(
            'Only business owners can send live sandbox test messages',
            'OWNER_ROLE_REQUIRED'
          );
        }

        const startOfUtcDay = new Date();
        startOfUtcDay.setUTCHours(0, 0, 0, 0);

        const usedToday = await prisma.activityLog.count({
          where: {
            businessId,
            eventType: 'SANDBOX_LIVE_SENT',
            createdAt: { gte: startOfUtcDay },
          },
        });

        if (usedToday >= DAILY_SANDBOX_LIVE_CAP) {
          throw AppError.paymentRequired(
            `Daily sandbox live test limit (${DAILY_SANDBOX_LIVE_CAP}/day) reached.`,
            'SANDBOX_DAILY_LIMIT_EXCEEDED'
          );
        }

        const normPhone = phoneNumber
          ? normalizePhoneNumber(phoneNumber)
          : undefined;
        const normEmail = email ? normalizeEmail(email) : undefined;

        if (normPhone || normEmail) {
          const existingCustomer = await prisma.customer.findFirst({
            where: {
              businessId,
              OR: [
                ...(normPhone ? [{ phoneNumber: normPhone }] : []),
                ...(normEmail ? [{ email: normEmail }] : []),
              ],
            },
            select: { smsOptedOut: true, emailOptedOut: true },
          });

          if (
            (targetChannel === 'SMS' || targetChannel === 'BOTH') &&
            existingCustomer?.smsOptedOut
          ) {
            throw AppError.conflict(
              'Recipient has opted out of SMS messages',
              'CUSTOMER_OPTED_OUT'
            );
          }

          if (
            (targetChannel === 'EMAIL' || targetChannel === 'BOTH') &&
            existingCustomer?.emailOptedOut
          ) {
            throw AppError.conflict(
              'Recipient has opted out of email messages',
              'CUSTOMER_OPTED_OUT'
            );
          }
        }

        if ((targetChannel === 'SMS' || targetChannel === 'BOTH') && normPhone) {
          const smsRes = await this.smsProvider.send({
            to: normPhone,
            body: `[TEST] ${renderedMessage}`,
          });
          dispatchResults.smsMessageId = smsRes.providerMessageId;
        }

        if (
          (targetChannel === 'EMAIL' || targetChannel === 'BOTH') &&
          normEmail
        ) {
          const emailRes = await this.emailProvider.send({
            to: normEmail,
            subject: `[TEST] Quick favor for ${business.name}?`,
            body: renderedMessage,
          });
          dispatchResults.emailMessageId = emailRes.providerMessageId;
        }

        await prisma.activityLog.create({
          data: {
            businessId,
            eventType: 'SANDBOX_LIVE_SENT',
            payload: {
              actorUserId: actor.userId,
              channel: targetChannel,
              dispatchResults,
            },
          },
        });
      }

      res.status(200).json({
        sandbox: true,
        channel: targetChannel,
        renderedMessage,
        dispatched: sendLive,
        dispatchResults,
      });
    } catch (err) {
      next(err);
    }
  };
}