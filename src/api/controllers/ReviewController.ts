import { NextFunction, Request, Response } from 'express';
import { DispatchReviewUseCase } from '../../domain/use-cases/DispatchReviewUseCase.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { BullMQReviewQueue } from '../../infrastructure/queues/ReviewQueue.js';
import { JwtUserPayload } from '../../shared/auth/authUtils.js';
import { AppError } from '../../shared/errors/AppError.js';
import {
  createBusinessSchema,
  manualDispatchSchema,
  webhookDispatchSchema,
} from '../middlewares/validationSchemas.js';

export class ReviewController {
  constructor(
    private readonly dispatchReviewUseCase: DispatchReviewUseCase,
    private readonly reviewQueue: BullMQReviewQueue
  ) {}

  createBusiness = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = createBusinessSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid business payload', 'VALIDATION_ERROR');
      }

      const business = await prisma.business.create({
        data: parsed.data,
      });

      res.status(201).json(business);
    } catch (err) {
      next(err);
    }
  };

  manualDispatch = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = manualDispatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid dispatch payload', 'VALIDATION_ERROR');
      }

      const result = await this.dispatchReviewUseCase.execute({
        ...parsed.data,
        requestId: req.header('x-request-id'),
      });
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  };

  webhookDispatch = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;
      const webhookSecret = req.header('x-webhook-secret') || '';

      const parsed = webhookDispatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest('Invalid webhook payload', 'VALIDATION_ERROR');
      }

      const result = await this.dispatchReviewUseCase.execute({
        businessId,
        webhookSecret,
        requestId: req.header('x-request-id'),
        ...parsed.data,
      });
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  };

  retryReviewRequest = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const reviewRequestId = req.params.requestId as string;
      const correlationId = req.header('x-request-id');

      const reviewRequest = await prisma.reviewRequest.findUnique({
        where: { id: reviewRequestId },
      });

      if (!reviewRequest) {
        throw AppError.notFound('Review request not found', 'REQUEST_NOT_FOUND');
      }

      const authUser = res.locals.user as JwtUserPayload | undefined;
      const authenticatedBusinessId = res.locals.businessId as string | undefined;
      if (
        authUser?.role !== 'SUPER_ADMIN' &&
        authenticatedBusinessId &&
        reviewRequest.businessId !== authenticatedBusinessId
      ) {
        throw Object.assign(
          AppError.unauthorized(
            'Credentials do not have access to this review request',
            'TENANT_MISMATCH'
          ),
          { statusCode: 403 }
        );
      }

      if (
        reviewRequest.status !== 'DEAD_LETTER' &&
        reviewRequest.status !== 'FAILED'
      ) {
        throw AppError.conflict(
          `Only FAILED or DEAD_LETTER requests can be retried (current status: ${reviewRequest.status})`,
          'INVALID_RETRY_STATE'
        );
      }

      await prisma.$transaction([
        prisma.reviewRequest.update({
          where: { id: reviewRequest.id },
          data: { status: 'QUEUED' },
        }),
        prisma.activityLog.create({
          data: {
            businessId: reviewRequest.businessId,
            reviewRequestId: reviewRequest.id,
            eventType: 'MANUAL_RETRY_TRIGGERED',
            payload: { requestId: correlationId },
          },
        }),
      ]);

      await this.reviewQueue.replayDispatch({
        reviewRequestId: reviewRequest.id,
        businessId: reviewRequest.businessId,
        customerId: reviewRequest.customerId,
        channel: reviewRequest.channel,
        requestId: correlationId,
      });

      res.status(202).json({
        requestId: reviewRequest.id,
        status: 'QUEUED',
        message: 'Review request re-queued for delivery',
      });
    } catch (err) {
      next(err);
    }
  };

  getActivityLogs = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const businessId = req.params.businessId as string;

      const logs = await prisma.activityLog.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      res.json({ logs });
    } catch (err) {
      next(err);
    }
  };
}