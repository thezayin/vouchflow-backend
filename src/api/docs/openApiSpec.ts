import { JsonObject } from 'swagger-ui-express';

export const openApiSpec: JsonObject = {
  openapi: '3.0.3',
  info: {
    title: 'VouchFlow API',
    version: '2.0.0',
    description:
      'Multi-tenant SaaS API for automated SMS & Email customer review requests, Customer CRM & bulk campaigns, Stripe subscription quotas, GDPR data compliance, signed outbound webhooks, funnel analytics, and Super-Admin oversight.',
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local Development Server',
    },
  ],
  tags: [
    { name: 'Health', description: 'Database & Redis readiness checks' },
    {
      name: 'Auth',
      description: 'Account registration, login, profile, and self-deletion',
    },
    {
      name: 'Business & Webhooks',
      description:
        'Tenant settings, outbound webhook configuration, test pings, and key rotation',
    },
    {
      name: 'Customers & Bulk Dispatch',
      description:
        'Customer directory, opt-out preferences, and quota-safe bulk review dispatch',
    },
    {
      name: 'Reviews',
      description: 'Single review dispatch, sandbox preview, and dead-letter replay',
    },
    {
      name: 'Analytics & Reports',
      description:
        'Delivery metrics, conversion funnels, latency insights, and RFC-4180 CSV exports',
    },
    {
      name: 'Billing',
      description: 'Public plan catalog, subscription quotas, and Stripe Checkout',
    },
    {
      name: 'GDPR & Compliance',
      description: 'Tenant/customer data portability exports and right-to-erasure',
    },
    {
      name: 'Inbound Webhooks & Callbacks',
      description: 'POS/CRM triggers and Twilio/Resend/Stripe provider callbacks',
    },
    {
      name: 'Super-Admin',
      description: 'Platform-wide oversight and quota overrides (SUPER_ADMIN JWT required)',
    },
  ],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT returned by POST /api/auth/login or /api/auth/signup',
      },
      ApiKeyAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'x-api-key',
        description: 'Per-business API key for server-to-server integrations',
      },
      WebhookSecretAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'x-webhook-secret',
        description: 'Per-business webhook secret for POS/CRM triggers',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: { type: 'string', example: 'VALIDATION_ERROR' },
          message: { type: 'string', example: 'Invalid request payload' },
          requestId: { type: 'string', format: 'uuid' },
        },
      },
      Channel: {
        type: 'string',
        enum: ['SMS', 'EMAIL', 'BOTH'],
      },
      SubscriptionPlan: {
        type: 'string',
        enum: ['INDIVIDUAL', 'STARTER', 'PRO', 'AGENCY'],
      },
      SubscriptionStatus: {
        type: 'string',
        enum: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED'],
      },
      RequestStatus: {
        type: 'string',
        enum: ['QUEUED', 'PROCESSING', 'SENT', 'FAILED', 'DEAD_LETTER'],
      },
      OutboundWebhookEvent: {
        type: 'string',
        enum: [
          'review.sent',
          'review.failed',
          'review.dead_letter',
          'customer.opted_out',
        ],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Readiness health check (PostgreSQL + Redis)',
        responses: {
          '200': { description: 'All dependencies healthy' },
          '503': { description: 'One or more dependencies degraded' },
        },
      },
    },

    // --- AUTH ---
    '/api/auth/signup': {
      post: {
        tags: ['Auth'],
        summary: 'Register a Business, 14-day Trial Subscription, and OWNER User',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: [
                  'name',
                  'email',
                  'password',
                  'businessName',
                  'reviewUrl',
                ],
                properties: {
                  name: { type: 'string', example: 'Zain' },
                  email: {
                    type: 'string',
                    format: 'email',
                    example: 'owner@vouchflow.io',
                  },
                  password: {
                    type: 'string',
                    minLength: 8,
                    example: 'StrongPassword123!',
                  },
                  businessName: { type: 'string', example: 'VouchFlow Garage' },
                  reviewUrl: {
                    type: 'string',
                    format: 'uri',
                    example: 'https://g.page/r/vouchflow-garage/review',
                  },
                  defaultChannel: { $ref: '#/components/schemas/Channel' },
                  cooldownDays: { type: 'integer', minimum: 1, maximum: 365 },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Account, business, and JWT created' },
          '400': { description: 'Validation error' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate with email and password',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: {
                    type: 'string',
                    format: 'email',
                    example: 'owner@vouchflow.io',
                  },
                  password: { type: 'string', example: 'StrongPassword123!' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Returns JWT token and user profile' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile and linked business',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': { description: 'Authenticated user details' },
          '401': { description: 'Missing or invalid JWT' },
        },
      },
      delete: {
        tags: ['Auth'],
        summary: 'Self-service personal user account deletion (requires password)',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['password'],
                properties: {
                  password: { type: 'string', example: 'StrongPassword123!' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'User account permanently deleted' },
          '401': { description: 'Invalid password' },
          '409': { description: 'Sole owner must delete the business account instead' },
        },
      },
    },

    // --- BUSINESS & OUTBOUND WEBHOOKS ---
    '/api/businesses': {
      post: {
        tags: ['Business & Webhooks'],
        summary: 'Direct API onboarding to create a business',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'reviewUrl'],
                properties: {
                  name: { type: 'string', example: 'Apex Auto Detailing' },
                  reviewUrl: {
                    type: 'string',
                    format: 'uri',
                    example: 'https://g.page/r/apex-auto/review',
                  },
                  defaultChannel: { $ref: '#/components/schemas/Channel' },
                  cooldownDays: { type: 'integer', example: 30 },
                  messageTemplate: {
                    type: 'string',
                    example:
                      'Hi {{name}}, thanks for choosing {{business}}! Review us: {{link}}',
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Business created with apiKey and webhookSecret' },
          '400': { description: 'Validation error' },
        },
      },
    },
    '/api/businesses/{businessId}': {
      get: {
        tags: ['Business & Webhooks'],
        summary: 'Get business settings, outbound webhook config, and masked keys',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Business settings' },
          '403': { description: 'Tenant mismatch' },
          '404': { description: 'Business not found' },
        },
      },
      patch: {
        tags: ['Business & Webhooks'],
        summary: 'Update business settings, message template, or outbound webhook config',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  reviewUrl: { type: 'string', format: 'uri' },
                  defaultChannel: { $ref: '#/components/schemas/Channel' },
                  cooldownDays: { type: 'integer', minimum: 1, maximum: 365 },
                  messageTemplate: {
                    type: 'string',
                    description: 'Must include {{link}} placeholder',
                  },
                  outboundWebhookUrl: {
                    type: 'string',
                    format: 'uri',
                    nullable: true,
                    example: 'https://crm.example.com/webhooks/vouchflow',
                  },
                  outboundWebhookEvents: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/OutboundWebhookEvent' },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated business settings' },
          '400': { description: 'Validation or SSRF URL error' },
          '403': { description: 'Owner role or tenant match required' },
        },
      },
      delete: {
        tags: ['GDPR & Compliance'],
        summary: 'Permanently delete a business, cancel Stripe subscription, and cascade all data',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['confirmBusinessName'],
                properties: {
                  confirmBusinessName: {
                    type: 'string',
                    example: 'VouchFlow Garage',
                  },
                  password: {
                    type: 'string',
                    description: 'Required when initiated by the business OWNER',
                    example: 'StrongPassword123!',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Business and all associated records deleted' },
          '400': { description: 'Confirmation name mismatch' },
          '403': { description: 'Owner or Super-Admin role required' },
        },
      },
    },
    '/api/businesses/{businessId}/webhooks/test': {
      post: {
        tags: ['Business & Webhooks'],
        summary: 'Send a signed HMAC test ping to the outbound webhook URL',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  url: {
                    type: 'string',
                    format: 'uri',
                    description: 'Optional override URL to test before saving',
                  },
                  event: {
                    $ref: '#/components/schemas/OutboundWebhookEvent',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Delivery result and HTTP status code' },
          '400': { description: 'Webhook URL missing or blocked by SSRF guard' },
        },
      },
    },
    '/api/businesses/{businessId}/rotate-keys': {
      post: {
        tags: ['Business & Webhooks'],
        summary: 'Rotate API key and/or webhook secret (new values shown once)',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  target: {
                    type: 'string',
                    enum: ['apiKey', 'webhookSecret', 'both'],
                    default: 'both',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Rotated credentials returned once' },
          '403': { description: 'Owner role or tenant match required' },
        },
      },
    },

    // --- CUSTOMERS & BULK DISPATCH ---
    '/api/businesses/{businessId}/customers': {
      get: {
        tags: ['Customers & Bulk Dispatch'],
        summary: 'List paginated customers with search and opt-out filtering',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
          {
            name: 'filter',
            in: 'query',
            schema: {
              type: 'string',
              enum: ['all', 'opted_out', 'subscribed'],
              default: 'all',
            },
          },
        ],
        responses: {
          '200': { description: 'Paginated customer list' },
        },
      },
    },
    '/api/businesses/{businessId}/customers/{customerId}/preferences': {
      patch: {
        tags: ['Customers & Bulk Dispatch'],
        summary: 'Update customer name or SMS/Email opt-out preferences',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'customerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  smsOptedOut: { type: 'boolean' },
                  emailOptedOut: { type: 'boolean' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated customer record' },
          '404': { description: 'Customer not found' },
        },
      },
    },
    '/api/businesses/{businessId}/customers/bulk-dispatch': {
      post: {
        tags: ['Customers & Bulk Dispatch'],
        summary: 'Bulk-queue review requests for up to 100 recipients with quota guard',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['recipients'],
                properties: {
                  delayMinutes: { type: 'integer', minimum: 0, maximum: 10080 },
                  recipients: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 100,
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', example: 'Alice' },
                        phoneNumber: { type: 'string', example: '+447700900001' },
                        email: {
                          type: 'string',
                          format: 'email',
                          example: 'alice@example.com',
                        },
                        channelOverride: { $ref: '#/components/schemas/Channel' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Per-recipient batch dispatch summary' },
          '402': { description: 'Batch exceeds remaining monthly quota' },
        },
      },
    },

    // --- REVIEWS ---
    '/api/reviews/dispatch': {
      post: {
        tags: ['Reviews'],
        summary: 'Manually queue a single customer review request',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['businessId'],
                properties: {
                  businessId: { type: 'string', format: 'uuid' },
                  customerName: { type: 'string', example: 'Alex' },
                  phoneNumber: { type: 'string', example: '+447700900077' },
                  email: {
                    type: 'string',
                    format: 'email',
                    example: 'alex@example.com',
                  },
                  channel: { $ref: '#/components/schemas/Channel' },
                },
              },
            },
          },
        },
        responses: {
          '202': { description: 'Review request queued for delivery' },
          '402': { description: 'Subscription inactive or monthly quota exceeded' },
          '409': { description: 'Customer is still within cooldown period' },
        },
      },
    },
    '/api/reviews/{requestId}/retry': {
      post: {
        tags: ['Reviews'],
        summary: 'Replay a FAILED or DEAD_LETTER review request',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'requestId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '202': { description: 'Request re-queued' },
          '403': { description: 'Tenant mismatch' },
          '404': { description: 'Review request not found' },
        },
      },
    },
    '/api/businesses/{businessId}/sandbox-test': {
      post: {
        tags: ['Reviews'],
        summary: 'Preview rendered message template and optionally send a live test',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  customerName: { type: 'string', example: 'Alex' },
                  phoneNumber: { type: 'string', example: '+447700900077' },
                  email: {
                    type: 'string',
                    format: 'email',
                    example: 'alex@example.com',
                  },
                  channel: { $ref: '#/components/schemas/Channel' },
                  sendLive: { type: 'boolean', default: false },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Rendered template preview' },
        },
      },
    },

    // --- ANALYTICS & REPORTS ---
    '/api/businesses/{businessId}/analytics': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'Get overall delivery metrics, opt-outs, and status breakdown',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Analytics summary' },
        },
      },
    },
    '/api/businesses/{businessId}/analytics/funnel': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'Get windowed conversion funnel, average latency, peak UTC hours, and daily series',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'days',
            in: 'query',
            schema: { type: 'integer', minimum: 1, maximum: 365, default: 30 },
          },
        ],
        responses: {
          '200': { description: 'Conversion funnel and time-series data' },
        },
      },
    },
    '/api/businesses/{businessId}/reports/requests.csv': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'Download RFC-4180 CSV export of review requests',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'status',
            in: 'query',
            schema: { $ref: '#/components/schemas/RequestStatus' },
          },
          {
            name: 'days',
            in: 'query',
            schema: { type: 'integer', minimum: 1, maximum: 365 },
          },
        ],
        responses: {
          '200': {
            description: 'CSV attachment',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/api/businesses/{businessId}/reports/customers.csv': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'Download RFC-4180 CSV export of the customer directory',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'CSV attachment',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/api/businesses/{businessId}/requests': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'List paginated review requests with status/channel filters',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'status',
            in: 'query',
            schema: { $ref: '#/components/schemas/RequestStatus' },
          },
          {
            name: 'channel',
            in: 'query',
            schema: { $ref: '#/components/schemas/Channel' },
          },
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: {
          '200': { description: 'Paginated review requests' },
        },
      },
    },
    '/api/businesses/{businessId}/logs': {
      get: {
        tags: ['Analytics & Reports'],
        summary: 'Retrieve recent activity audit logs for a business',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Activity logs' },
        },
      },
    },

    // --- BILLING ---
    '/api/billing/plans': {
      get: {
        tags: ['Billing'],
        summary: 'Get public subscription plan catalog (INDIVIDUAL, STARTER, PRO, AGENCY)',
        responses: {
          '200': { description: 'List of available subscription plans and quotas' },
        },
      },
    },
    '/api/businesses/{businessId}/subscription': {
      get: {
        tags: ['Billing'],
        summary: 'Get current subscription plan, status, and period quota usage',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Subscription and quota details' },
        },
      },
    },
    '/api/businesses/{businessId}/billing/checkout': {
      post: {
        tags: ['Billing'],
        summary: 'Create a Stripe Checkout session to upgrade or activate a plan',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['plan', 'successUrl', 'cancelUrl'],
                properties: {
                  plan: { $ref: '#/components/schemas/SubscriptionPlan' },
                  successUrl: { type: 'string', format: 'uri' },
                  cancelUrl: { type: 'string', format: 'uri' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Returns Stripe checkoutUrl and sessionId' },
        },
      },
    },

    // --- GDPR & COMPLIANCE ---
    '/api/businesses/{businessId}/compliance/export': {
      get: {
        tags: ['GDPR & Compliance'],
        summary: 'Export complete tenant dataset as downloadable JSON (GDPR portability)',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Full tenant JSON export' },
          '403': { description: 'Owner or Super-Admin role required' },
        },
      },
    },
    '/api/businesses/{businessId}/customers/{customerId}/export': {
      get: {
        tags: ['GDPR & Compliance'],
        summary: 'Export single customer data & request history (Subject Access Request)',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'customerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Customer SAR JSON export' },
          '404': { description: 'Customer not found' },
        },
      },
    },
    '/api/businesses/{businessId}/customers/{customerId}': {
      delete: {
        tags: ['GDPR & Compliance'],
        summary: 'Permanently erase customer PII and request history with anonymized audit log',
        security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'customerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Customer PII permanently erased' },
          '404': { description: 'Customer not found' },
        },
      },
    },

    // --- INBOUND WEBHOOKS & CALLBACKS ---
    '/api/webhooks/{businessId}': {
      post: {
        tags: ['Inbound Webhooks & Callbacks'],
        summary: 'Inbound POS/CRM webhook to automatically queue a review request',
        security: [{ WebhookSecretAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  customerName: { type: 'string', example: 'Jordan' },
                  phoneNumber: { type: 'string', example: '+447700900088' },
                  email: {
                    type: 'string',
                    format: 'email',
                    example: 'jordan@example.com',
                  },
                  channel: { $ref: '#/components/schemas/Channel' },
                },
              },
            },
          },
        },
        responses: {
          '202': { description: 'Webhook accepted and review request queued' },
          '401': { description: 'Invalid x-webhook-secret' },
          '402': { description: 'Subscription inactive or quota exceeded' },
          '409': { description: 'Customer within cooldown period' },
        },
      },
    },
    '/api/callbacks/twilio': {
      post: {
        tags: ['Inbound Webhooks & Callbacks'],
        summary: 'Twilio inbound SMS compliance callback (handles STOP opt-outs)',
        responses: {
          '200': { description: 'Callback processed' },
          '401': { description: 'Invalid Twilio signature' },
        },
      },
    },
    '/api/callbacks/resend': {
      post: {
        tags: ['Inbound Webhooks & Callbacks'],
        summary: 'Resend email bounce & complaint callback',
        responses: {
          '200': { description: 'Callback processed' },
          '401': { description: 'Invalid Svix signature' },
        },
      },
    },
    '/api/callbacks/stripe': {
      post: {
        tags: ['Inbound Webhooks & Callbacks'],
        summary: 'Stripe billing lifecycle webhook',
        responses: {
          '200': { description: 'Stripe event synchronized' },
          '401': { description: 'Invalid Stripe signature' },
        },
      },
    },

    // --- SUPER-ADMIN ---
    '/api/admin/overview': {
      get: {
        tags: ['Super-Admin'],
        summary: 'Platform-wide totals, subscription breakdown, and delivery rate',
        security: [{ BearerAuth: [] }],
        responses: {
          '200': { description: 'Platform overview metrics' },
          '403': { description: 'SUPER_ADMIN role required' },
        },
      },
    },
    '/api/admin/businesses': {
      get: {
        tags: ['Super-Admin'],
        summary: 'List all tenant businesses with owners, masked keys, and usage',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Paginated list of all businesses' },
          '403': { description: 'SUPER_ADMIN role required' },
        },
      },
    },
    '/api/admin/businesses/{businessId}/subscription': {
      patch: {
        tags: ['Super-Admin'],
        summary: 'Override a tenant plan, status, custom limit, or reset to plan default',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'businessId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  plan: { $ref: '#/components/schemas/SubscriptionPlan' },
                  status: { $ref: '#/components/schemas/SubscriptionStatus' },
                  monthlyLimit: { type: 'integer', example: 2500 },
                  resetToPlanDefault: { type: 'boolean', default: false },
                  extendDays: { type: 'integer', example: 30 },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Subscription updated and audited in ActivityLog' },
          '403': { description: 'SUPER_ADMIN role required' },
        },
      },
    },
    '/api/admin/limits/bulk': {
      post: {
        tags: ['Super-Admin'],
        summary: 'Bulk update monthly message quotas by businessIds or subscription plan',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['monthlyLimit'],
                properties: {
                  businessIds: {
                    type: 'array',
                    items: { type: 'string', format: 'uuid' },
                  },
                  plan: { $ref: '#/components/schemas/SubscriptionPlan' },
                  monthlyLimit: { type: 'integer', example: 500 },
                  markAsCustom: { type: 'boolean', default: true },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Bulk limit update count and audit log created' },
          '403': { description: 'SUPER_ADMIN role required' },
        },
      },
    },
    '/api/admin/dead-letters': {
      get: {
        tags: ['Super-Admin'],
        summary: 'Global feed of FAILED and DEAD_LETTER review requests across all tenants',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: {
          '200': { description: 'Paginated global dead-letter queue' },
          '403': { description: 'SUPER_ADMIN role required' },
        },
      },
    },
  },
};