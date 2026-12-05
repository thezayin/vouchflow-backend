import { NextFunction, Request, Response } from 'express';
import { outboundWebhookService } from '../../application/webhooks/OutboundWebhookService.js';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { recordContactSuppression } from '../../shared/compliance/contactSuppression.js';
import { logger } from '../../shared/logger/logger.js';
import {
  normalizeEmail,
  normalizePhoneNumber,
} from '../../shared/validation/contactNormalizer.js';

const STOP_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
]);

export class CallbackController {
  handleTwilioInbound = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const rawFrom =
        typeof req.body?.From === 'string' ? req.body.From.trim() : '';
      const rawBody =
        typeof req.body?.Body === 'string'
          ? req.body.Body.trim().toUpperCase()
          : '';
      const firstWord = rawBody.split(/\s+/)[0] || '';

      if (!rawFrom || !STOP_KEYWORDS.has(firstWord)) {
        res.status(200).type('text/xml').send('<Response></Response>');
        return;
      }

      const normalizedPhone = normalizePhoneNumber(rawFrom) ?? rawFrom;

      const matchingCustomers = await prisma.customer.findMany({
        where: {
          phoneNumber: normalizedPhone,
          smsOptedOut: false,
        },
        include: {
          business: {
            select: {
              id: true,
              webhookSecret: true,
              outboundWebhookUrl: true,
              outboundWebhookEvents: true,
            },
          },
        },
      });

      if (matchingCustomers.length > 0) {
        await prisma.$transaction(async (tx) => {
          await tx.customer.updateMany({
            where: { phoneNumber: normalizedPhone },
            data: { smsOptedOut: true },
          });

          for (const cust of matchingCustomers) {
            await recordContactSuppression(
              {
                businessId: cust.businessId,
                channel: 'SMS',
                normalizedContact: normalizedPhone,
                reason: 'PROVIDER_CALLBACK',
              },
              tx
            );

            await tx.activityLog.create({
              data: {
                businessId: cust.businessId,
                eventType: 'CUSTOMER_SMS_OPT_OUT',
                payload: {
                  customerId: cust.id,
                  keyword: firstWord,
                  source: 'twilio_inbound',
                },
              },
            });
          }
        });

        for (const cust of matchingCustomers) {
          if (
            cust.business.outboundWebhookUrl &&
            cust.business.outboundWebhookEvents.includes('customer.opted_out')
          ) {
            await outboundWebhookService.dispatch({
              targetUrl: cust.business.outboundWebhookUrl,
              webhookSecret: cust.business.webhookSecret,
              businessId: cust.businessId,
              event: 'customer.opted_out',
              data: {
                customerId: cust.id,
                channel: 'SMS',
                reason: `TWILIO_${firstWord}`,
              },
            });
          }
        }
      }

      logger.info(
        {
          event: 'callback.twilio.opt_out',
          affectedTenants: matchingCustomers.length,
          keyword: firstWord,
        },
        'Processed inbound Twilio STOP opt-out'
      );

      res.status(200).type('text/xml').send('<Response></Response>');
    } catch (err) {
      next(err);
    }
  };

  handleResendWebhook = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const eventType =
        typeof req.body?.type === 'string' ? req.body.type : '';
      const rawRecipients = req.body?.data?.to;

      const isOptOutEvent =
        eventType === 'email.bounced' || eventType === 'email.complained';

      if (!isOptOutEvent || !rawRecipients) {
        res.status(200).json({ received: true, processed: false });
        return;
      }

      const recipientList: string[] = Array.isArray(rawRecipients)
        ? rawRecipients
        : [String(rawRecipients)];

      const normalizedEmails = recipientList
        .map((r) => normalizeEmail(r))
        .filter((e): e is string => Boolean(e));

      if (normalizedEmails.length === 0) {
        res.status(200).json({ received: true, processed: false });
        return;
      }

      const matchingCustomers = await prisma.customer.findMany({
        where: {
          email: { in: normalizedEmails },
          emailOptedOut: false,
        },
        include: {
          business: {
            select: {
              id: true,
              webhookSecret: true,
              outboundWebhookUrl: true,
              outboundWebhookEvents: true,
            },
          },
        },
      });

      if (matchingCustomers.length > 0) {
        await prisma.$transaction(async (tx) => {
          await tx.customer.updateMany({
            where: { email: { in: normalizedEmails } },
            data: { emailOptedOut: true },
          });

          for (const cust of matchingCustomers) {
            if (cust.email) {
              await recordContactSuppression(
                {
                  businessId: cust.businessId,
                  channel: 'EMAIL',
                  normalizedContact: cust.email,
                  reason: 'PROVIDER_CALLBACK',
                },
                tx
              );
            }

            await tx.activityLog.create({
              data: {
                businessId: cust.businessId,
                eventType: 'CUSTOMER_EMAIL_OPT_OUT',
                payload: {
                  customerId: cust.id,
                  resendEventType: eventType,
                  source: 'resend_webhook',
                },
              },
            });
          }
        });

        for (const cust of matchingCustomers) {
          if (
            cust.business.outboundWebhookUrl &&
            cust.business.outboundWebhookEvents.includes('customer.opted_out')
          ) {
            await outboundWebhookService.dispatch({
              targetUrl: cust.business.outboundWebhookUrl,
              webhookSecret: cust.business.webhookSecret,
              businessId: cust.businessId,
              event: 'customer.opted_out',
              data: {
                customerId: cust.id,
                channel: 'EMAIL',
                reason: eventType,
              },
            });
          }
        }
      }

      logger.info(
        {
          event: 'callback.resend.opt_out',
          resendEventType: eventType,
          affectedTenants: matchingCustomers.length,
        },
        'Processed Resend bounce/complaint opt-out'
      );

      res.status(200).json({ received: true, processed: true });
    } catch (err) {
      next(err);
    }
  };
}