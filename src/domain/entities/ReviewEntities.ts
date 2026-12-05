export type Channel = 'SMS' | 'EMAIL' | 'BOTH';

export type RequestStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'SENT'
  | 'FAILED'
  | 'DEAD_LETTER';

export interface Business {
  id: string;
  name: string;
  webhookSecret: string;
  reviewUrl: string;
  defaultChannel: Channel;
  cooldownDays: number;
  messageTemplate: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface Customer {
  id: string;
  businessId: string;
  name?: string | null;
  phoneNumber?: string | null;
  email?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReviewRequest {
  id: string;
  businessId: string;
  customerId: string;
  channel: Channel;
  status: RequestStatus;
  retryCount: number;
  scheduledFor: Date;
  sentAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ActivityLog {
  id: string;
  businessId: string;
  reviewRequestId?: string | null;
  eventType: string;
  payload?: Record<string, unknown> | null;
  errorMessage?: string | null;
  createdAt: Date;
}