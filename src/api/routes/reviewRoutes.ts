import { Router } from 'express';
import { AdminController } from '../controllers/AdminController.js';
import { AnalyticsController } from '../controllers/AnalyticsController.js';
import { AuthController } from '../controllers/AuthController.js';
import { BillingController } from '../controllers/BillingController.js';
import { BusinessController } from '../controllers/BusinessController.js';
import { CallbackController } from '../controllers/CallbackController.js';
import { ComplianceController } from '../controllers/ComplianceController.js';
import { CustomerController } from '../controllers/CustomerController.js';
import { ReviewController } from '../controllers/ReviewController.js';
import {
  enforceGeoAndIpBlocklist,
  enforceReadOnlyIfSuspended,
} from '../middlewares/accessControlMiddleware.js';
import {
  requireAuth,
  requireJwtAuth,
  requireSuperAdmin,
} from '../middlewares/authMiddleware.js';
import { enforceSubscriptionQuota } from '../middlewares/quotaMiddleware.js';
import { authRateLimiter } from '../middlewares/rateLimiter.js';
import {
  verifyWebhookSecret,
  webhookRateLimiter,
} from '../middlewares/webhookAuthMiddleware.js';
import {
  verifyResendSignature,
  verifyTwilioSignature,
} from '../middlewares/webhookSignatureMiddleware.js';

export function createReviewRouter(
  reviewController: ReviewController,
  callbackController: CallbackController,
  analyticsController: AnalyticsController,
  authController: AuthController,
  billingController: BillingController,
  adminController: AdminController,
  businessController: BusinessController,
  customerController: CustomerController,
  complianceController: ComplianceController
): Router {
  const router = Router();
  router.use(enforceGeoAndIpBlocklist);

  // User Authentication & Self-Service Account Deletion
  router.post('/auth/signup', authRateLimiter, authController.signup);
  router.post('/auth/login', authRateLimiter, authController.login);
  router.post('/auth/verify-code', authRateLimiter, authController.verifyCode);
  router.post('/auth/resend-code', authRateLimiter, authController.resendCode);
  router.post('/auth/forgot-password', authRateLimiter, authController.forgotPassword);
  router.post('/auth/reset-password', authRateLimiter, authController.resetPassword);
  router.get('/auth/me', requireJwtAuth, authController.me);
  router.delete('/auth/me', requireJwtAuth, authController.deleteMe);

  // Public Plan Catalog (includes INDIVIDUAL £10/10 msgs, STARTER, PRO, AGENCY)
  router.get('/billing/plans', billingController.getPlans);

  // Super-Admin Platform Oversight (strictly SUPER_ADMIN JWT only)
  router.get(
    '/admin/overview',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getPlatformOverview
  );
  router.get(
    '/admin/businesses',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.listBusinesses
  );
  router.patch(
    '/admin/businesses/:businessId/subscription',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.updateBusinessSubscription
  );
  router.post(
    '/admin/limits/bulk',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.bulkUpdateLimits
  );
  router.get(
    '/admin/dead-letters',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.listGlobalDeadLetters
  );
  router.get(
    '/admin/audit-logs',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.listAuditLogs
  );
  router.patch(
    '/admin/businesses/:businessId/suspension',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.updateBusinessSuspension
  );
  router.patch(
    '/admin/users/:userId/suspension',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.updateUserSuspension
  );
  router.get(
    '/admin/access-rules',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.listAccessRules
  );
  router.post(
    '/admin/access-rules',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.upsertAccessRule
  );
  router.delete(
    '/admin/access-rules/:ruleId',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.deleteAccessRule
  );
  router.get(
    '/admin/tables/:table',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.browseTable
  );
  router.get(
    '/admin/customers/lookup',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.lookupCustomer
  );
  router.post(
    '/admin/users/:userId/revoke-sessions',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.revokeUserSessions
  );
  router.post(
    '/admin/retention/cleanup',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.runRetentionCleanup
  );
  router.get(
    '/admin/errors',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getRuntimeErrors
  );
  router.get(
    '/admin/auth-timeline',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getAuthTimeline
  );
  router.get(
    '/admin/dispatches',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.listDispatches
  );
  router.post(
    '/admin/templates/preview',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.previewTemplate
  );
  router.get(
    '/admin/providers/health',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getProvidersHealth
  );
  router.post(
    '/admin/providers/pause',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.updateProvidersPause
  );
  router.get(
    '/admin/metrics/timeseries',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getTimeSeriesMetrics
  );
  router.get(
    '/admin/costs/estimate',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getCostAndQuotaEstimate
  );
  router.get(
    '/admin/queues/stats',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getQueuesStatus
  );
  router.post(
    '/admin/queues/action',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.controlQueues
  );
  router.get(
    '/admin/feature-flags',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getFeatureFlags
  );
  router.post(
    '/admin/feature-flags',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.updateFeatureFlags
  );
  router.get(
    '/admin/observability/status',
    requireJwtAuth,
    requireSuperAdmin,
    adminController.getObservabilityStatus
  );

  // Postgres Control Plane (Phase 2)
  router.get("/admin/db/monitoring", requireJwtAuth, requireSuperAdmin, adminController.getPostgresMonitoring);
  router.post("/admin/db/queries/:pid/cancel", requireJwtAuth, requireSuperAdmin, adminController.cancelPostgresQuery);
  router.post("/admin/db/sql", requireJwtAuth, requireSuperAdmin, adminController.executePostgresSql);
  router.post("/admin/db/snapshots/export", requireJwtAuth, requireSuperAdmin, adminController.exportPostgresSnapshot);
  router.post("/admin/db/maintenance", requireJwtAuth, requireSuperAdmin, adminController.runPostgresMaintenance);
  router.get("/admin/db/schemas", requireJwtAuth, requireSuperAdmin, adminController.getPostgresSchemas);
  router.get("/admin/db/roles", requireJwtAuth, requireSuperAdmin, adminController.getPostgresRoles);
  router.get("/admin/db/config", requireJwtAuth, requireSuperAdmin, adminController.getPostgresConfig);
  router.patch("/admin/db/masking", requireJwtAuth, requireSuperAdmin, adminController.updatePostgresMasking);
  router.post("/admin/db/data-api/tokens", requireJwtAuth, requireSuperAdmin, adminController.createPostgresDataApiToken);

  // Redis Cloud & Insight Control Plane (Phase 3)
  router.get("/admin/redis/overview", requireJwtAuth, requireSuperAdmin, adminController.getRedisOverview);
  router.patch("/admin/redis/config", requireJwtAuth, requireSuperAdmin, adminController.updateRedisConfig);
  router.get("/admin/redis/slowlog", requireJwtAuth, requireSuperAdmin, adminController.getRedisSlowlog);
  router.post("/admin/redis/slowlog/reset", requireJwtAuth, requireSuperAdmin, adminController.resetRedisSlowlog);
  router.get("/admin/redis/keys", requireJwtAuth, requireSuperAdmin, adminController.scanRedisKeys);
  router.post("/admin/redis/keys/inspect", requireJwtAuth, requireSuperAdmin, adminController.inspectRedisKey);
  router.post("/admin/redis/keys/mutate", requireJwtAuth, requireSuperAdmin, adminController.mutateRedisKey);
  router.post("/admin/redis/cli", requireJwtAuth, requireSuperAdmin, adminController.executeRedisCli);
  router.get("/admin/redis/security", requireJwtAuth, requireSuperAdmin, adminController.getRedisSecurity);

  // Super-Admin Direct Tenant Provisioning
  router.post(
    '/businesses',
    requireJwtAuth,
    requireSuperAdmin,
    reviewController.createBusiness
  );

  // Protected Business Settings, Outbound Webhooks & Credential Rotation
  router.get(
    '/businesses/:businessId',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.getSettings
  );
  router.patch(
    '/businesses/:businessId',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.updateSettings
  );
  router.post(
    '/businesses/:businessId/webhooks/test',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.testOutboundWebhook
  );
  router.post(
    '/businesses/:businessId/rotate-keys',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.rotateKeys
  );
  router.get(
    '/businesses/:businessId/team',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.listTeamMembers
  );
  router.post(
    '/businesses/:businessId/team/invite',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.inviteTeamMember
  );
  router.delete(
    '/businesses/:businessId/team/:userId',
    requireAuth,
    enforceReadOnlyIfSuspended,
    businessController.removeTeamMember
  );

  // Protected GDPR Compliance, Data Export & Erasure Routes
  router.get(
    '/businesses/:businessId/compliance/export',
    requireAuth,
    enforceReadOnlyIfSuspended,
    complianceController.exportBusinessData
  );
  router.get(
    '/businesses/:businessId/customers/:customerId/export',
    requireAuth,
    enforceReadOnlyIfSuspended,
    complianceController.exportCustomerData
  );
  router.delete(
    '/businesses/:businessId/customers/:customerId',
    requireAuth,
    enforceReadOnlyIfSuspended,
    complianceController.eraseCustomerData
  );
  router.delete(
    '/businesses/:businessId',
    requireJwtAuth,
    requireAuth,
    enforceReadOnlyIfSuspended,
    complianceController.deleteBusinessAccount
  );

  // Protected Customer CRM, Opt-Out Management & Bulk Dispatch
  router.get(
    '/businesses/:businessId/customers',
    requireAuth,
    enforceReadOnlyIfSuspended,
    customerController.listCustomers
  );
  router.patch(
    '/businesses/:businessId/customers/:customerId/preferences',
    requireAuth,
    enforceReadOnlyIfSuspended,
    customerController.updateCustomerPreferences
  );
  router.post(
    '/businesses/:businessId/customers/bulk-dispatch',
    requireAuth,
    enforceReadOnlyIfSuspended,
    enforceSubscriptionQuota,
    customerController.bulkDispatchReviews
  );

  // Protected Dashboard, Analytics, CSV Reports & Billing Routes
  router.get(
    '/businesses/:businessId/logs',
    requireAuth,
    enforceReadOnlyIfSuspended,
    reviewController.getActivityLogs
  );
  router.get(
    '/businesses/:businessId/analytics',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.getBusinessAnalytics
  );
  router.get(
    '/businesses/:businessId/analytics/funnel',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.getFunnelAnalytics
  );
  router.get(
    '/businesses/:businessId/reports/requests.csv',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.exportRequestsCsv
  );
  router.get(
    '/businesses/:businessId/reports/customers.csv',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.exportCustomersCsv
  );
  router.get(
    '/businesses/:businessId/requests',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.listReviewRequests
  );
  router.post(
    '/businesses/:businessId/sandbox-test',
    requireAuth,
    enforceReadOnlyIfSuspended,
    analyticsController.sandboxTest
  );
  router.get(
    '/businesses/:businessId/subscription',
    requireAuth,
    enforceReadOnlyIfSuspended,
    billingController.getSubscription
  );
  router.post(
    '/businesses/:businessId/billing/checkout',
    requireAuth,
    enforceReadOnlyIfSuspended,
    billingController.createCheckoutSession
  );

  // Protected Review Dispatch & Dead-Letter Replay
  router.post(
    '/reviews/dispatch',
    requireAuth,
    enforceReadOnlyIfSuspended,
    enforceSubscriptionQuota,
    reviewController.manualDispatch
  );
  router.post(
    '/reviews/:requestId/retry',
    requireAuth,
    enforceReadOnlyIfSuspended,
    reviewController.retryReviewRequest
  );

  // Inbound POS/CRM Webhooks (per-business rate-limited + secret verified BEFORE quota check)
  router.post(
    '/webhooks/:businessId',
    webhookRateLimiter,
    verifyWebhookSecret,
    async (req, res, next) => {
      try {
        const biz = await import('../../infrastructure/database/prismaClient.js').then((m) =>
          m.prisma.business.findUnique({
            where: { id: req.params.businessId as string },
            select: { isSuspended: true, suspendedReason: true },
          })
        );
        res.locals.suspension = {
          isSuspended: Boolean(biz?.isSuspended),
          reason: biz?.suspendedReason ?? null,
        };
        next();
      } catch (e) {
        next(e);
      }
    },
    enforceReadOnlyIfSuspended,
    enforceSubscriptionQuota,
    reviewController.webhookDispatch
  );

  // Messaging & Billing Provider Webhooks (cryptographically verified)
  router.post(
    '/callbacks/twilio',
    verifyTwilioSignature,
    callbackController.handleTwilioInbound
  );
  router.post(
    '/callbacks/resend',
    verifyResendSignature,
    callbackController.handleResendWebhook
  );
  router.post('/callbacks/stripe', billingController.handleStripeWebhook);

  return router;
}