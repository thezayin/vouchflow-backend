import { getPlatformFeatureFlags } from './shared/ops/opsConfigStore.js';
import { otelTraceMiddleware } from './api/middlewares/otelTraceMiddleware.js';
import 'dotenv/config';
import cors, { CorsOptions } from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { AdminController } from './api/controllers/AdminController.js';
import { AnalyticsController } from './api/controllers/AnalyticsController.js';
import { AuthOtpService } from './shared/auth/authOtpService.js';
import { AuthController } from './api/controllers/AuthController.js';
import { BillingController } from './api/controllers/BillingController.js';
import { BusinessController } from './api/controllers/BusinessController.js';
import { CallbackController } from './api/controllers/CallbackController.js';
import { ComplianceController } from './api/controllers/ComplianceController.js';
import { CustomerController } from './api/controllers/CustomerController.js';
import { ReviewController } from './api/controllers/ReviewController.js';
import { openApiSpec } from './api/docs/openApiSpec.js';
import {
  globalErrorHandler,
  requestIdMiddleware,
} from './api/middlewares/errorHandler.js';
import { apiRateLimiter } from './api/middlewares/rateLimiter.js';
import { RawBodyRequest } from './api/middlewares/webhookSignatureMiddleware.js';
import { createReviewRouter } from './api/routes/reviewRoutes.js';
import { DispatchReviewUseCase } from './domain/use-cases/DispatchReviewUseCase.js';
import { prisma } from './infrastructure/database/prismaClient.js';
import { PrismaReviewRepository } from './infrastructure/database/PrismaReviewRepository.js';
import {
  MockEmailProvider,
  MockSmsProvider,
} from './infrastructure/messaging/MessageDispatchers.js';
import { ResendEmailProvider } from './infrastructure/messaging/ResendEmailProvider.js';
import { TwilioSmsProvider } from './infrastructure/messaging/TwilioSmsProvider.js';
import { redisConnection } from './infrastructure/queues/redisConnection.js';
import { BullMQReviewQueue } from './infrastructure/queues/ReviewQueue.js';
import { startReviewWorker } from './infrastructure/queues/ReviewWorker.js';
import { AppError } from './shared/errors/AppError.js';
import { logger } from './shared/logger/logger.js';

const app = express();

// Trust explicit reverse-proxy hop count (default 1; set TRUST_PROXY_HOPS=2 behind Cloudflare + LB)
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
if (!Number.isNaN(trustProxyHops) && trustProxyHops > 0) {
  app.set('trust proxy', trustProxyHops);
}

// 1. Security Headers, CORS Allowlist, Payload Size Cap, Raw Body Capture & Correlation IDs
app.use(helmet());

const allowedOrigins = (
  process.env.CORS_ORIGINS || 'http://localhost:3001,http://localhost:5173'
)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(
      AppError.forbidden(
        'Origin not allowed by CORS policy',
        'CORS_ORIGIN_DENIED'
      )
    );
  },
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'x-webhook-secret',
    'idempotency-key',
    'traceparent',
    'tracestate',
  ],
  exposedHeaders: ['x-request-id'],
  credentials: true,
};

app.use(cors(corsOptions));

// Stripe webhook payloads can exceed 16kb (invoices, checkout sessions)
app.use(
  '/api/callbacks/stripe',
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf.toString('utf8');
    },
  })
);

app.use(
  express.json({
    limit: '16kb',
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf.toString('utf8');
    },
  })
);
app.use(express.urlencoded({ extended: false, limit: '16kb' }));
app.use(requestIdMiddleware);
app.use(otelTraceMiddleware);

// 2. Initialize Infrastructure & Environment-Aware Providers
const reviewRepository = new PrismaReviewRepository();
const reviewQueue = new BullMQReviewQueue();

const smsProvider =
  process.env.TWILIO_ACCOUNT_SID &&
  process.env.TWILIO_AUTH_TOKEN &&
  process.env.TWILIO_FROM_NUMBER
    ? new TwilioSmsProvider(
        process.env.TWILIO_ACCOUNT_SID,
        process.env.TWILIO_AUTH_TOKEN,
        process.env.TWILIO_FROM_NUMBER
      )
    : new MockSmsProvider();

const emailProvider =
  process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL
    ? new ResendEmailProvider(
        process.env.RESEND_API_KEY,
        process.env.RESEND_FROM_EMAIL
      )
    : new MockEmailProvider();

const worker = startReviewWorker(smsProvider, emailProvider);

// 3. Initialize Use Cases & Controllers
const dispatchReviewUseCase = new DispatchReviewUseCase(
  reviewRepository,
  reviewQueue
);
const reviewController = new ReviewController(
  dispatchReviewUseCase,
  reviewQueue
);
const callbackController = new CallbackController();
const analyticsController = new AnalyticsController(smsProvider, emailProvider);
const authOtpService = new AuthOtpService(emailProvider);
const authController = new AuthController(authOtpService);
const billingController = new BillingController();
const adminController = new AdminController();
const businessController = new BusinessController();
const customerController = new CustomerController(dispatchReviewUseCase);
const complianceController = new ComplianceController();

// 4. Readiness Health Check & Interactive OpenAPI / Swagger Docs
app.get(['/health', '/api/health'], async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const redisPing = await redisConnection.ping();
    res.json({
      status: 'ok',
      service: 'vouchflow-backend',
      dependencies: {
        database: 'up',
        redis: redisPing === 'PONG' ? 'up' : 'degraded',
      },
      platform: {
        maintenanceBanner: getPlatformFeatureFlags().maintenanceBanner,
        signupsEnabled: getPlatformFeatureFlags().signupsEnabled,
      },
    });
  } catch (err) {
    logger.error({ event: 'health.check.failed', err }, 'Health check failed');
    res.status(503).json({
      status: 'degraded',
      service: 'vouchflow-backend',
    });
  }
});

app.get('/api/docs.json', (_req: Request, res: Response) => {
  res.json(openApiSpec);
});

app.use(
  '/api/docs',
  (_req: Request, res: Response, next: NextFunction) => {
    res.removeHeader('Content-Security-Policy');
    next();
  },
  swaggerUi.serve,
  swaggerUi.setup(openApiSpec, {
    customSiteTitle: 'VouchFlow API Docs',
    swaggerOptions: {
      persistAuthorization: true,
    },
  })
);

// 5. Rate-Limited API Routes (inbound webhooks use per-business limiter inside reviewRouter)
app.use(
  '/api',
  (req: Request, res: Response, next: NextFunction) =>
    req.path.startsWith('/webhooks') ? next() : apiRateLimiter(req, res, next),
  createReviewRouter(
    reviewController,
    callbackController,
    analyticsController,
    authController,
    billingController,
    adminController,
    businessController,
    customerController,
    complianceController
  )
);

// 6. Global Error Boundary (Must be last)
app.use(globalErrorHandler);

const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, () => {
  logger.info(
    { event: 'server.started', port: PORT },
    'VouchFlow backend running'
  );
});

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(
    { event: 'server.shutdown.initiated', signal },
    'Graceful shutdown initiated'
  );

  const forceExitTimer = setTimeout(() => {
    logger.fatal(
      { event: 'server.shutdown.timeout', signal },
      'Forced exit after shutdown timeout'
    );
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  server.close(async () => {
    try {
      await worker.close();
      await prisma.$disconnect();
      await redisConnection.quit();
      logger.info(
        { event: 'server.shutdown.completed', signal },
        'All connections closed cleanly'
      );
      process.exit(0);
    } catch (err) {
      logger.error(
        { event: 'server.shutdown.error', signal, err },
        'Error during graceful shutdown'
      );
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

process.on('uncaughtException', (err: Error) => {
  logger.fatal(
    { event: 'process.uncaught_exception', err },
    'Uncaught exception'
  );
  void shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason: unknown) => {
  logger.fatal(
    { event: 'process.unhandled_rejection', reason },
    'Unhandled promise rejection'
  );
  void shutdown('unhandledRejection');
});