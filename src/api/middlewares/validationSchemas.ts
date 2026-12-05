import { z } from 'zod';

export const createBusinessSchema = z.object({
  name: z.string().min(2, 'Business name is required'),
  reviewUrl: z.string().url('Must be a valid review URL'),
  defaultChannel: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
  messageTemplate: z.string().min(10).optional(),
});

export const manualDispatchSchema = z.object({
  businessId: z.string().uuid('Invalid businessId'),
  customerName: z.string().optional(),
  phoneNumber: z.string().optional(),
  email: z.string().email('Invalid email format').optional(),
  channelOverride: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
  delayMinutes: z.number().min(0).max(10080).optional(),
});

export const webhookDispatchSchema = z.object({
  customerName: z.string().optional(),
  phoneNumber: z.string().optional(),
  email: z.string().email('Invalid email format').optional(),
  channelOverride: z.enum(['SMS', 'EMAIL', 'BOTH']).optional(),
  delayMinutes: z.number().min(0).max(10080).optional(),
});