import {
  ActivityLog,
  Business,
  Channel,
  Customer,
  RequestStatus,
  ReviewRequest,
} from '../entities/ReviewEntities.js';

export interface CreateCustomerDTO {
  businessId: string;
  name?: string;
  phoneNumber?: string;
  email?: string;
}

export interface CreateReviewRequestDTO {
  businessId: string;
  customerId: string;
  channel: Channel;
  scheduledFor?: Date;
}

export interface CreateActivityLogDTO {
  businessId: string;
  reviewRequestId?: string;
  eventType: string;
  payload?: Record<string, unknown>;
  errorMessage?: string;
}

export interface IReviewRepository {
  findBusinessById(businessId: string): Promise<Business | null>;
  findOrCreateCustomer(data: CreateCustomerDTO): Promise<Customer>;
  hasRecentRequest(
    businessId: string,
    customerId: string,
    cooldownDays: number
  ): Promise<boolean>;
  createReviewRequest(data: CreateReviewRequestDTO): Promise<ReviewRequest>;
  updateRequestStatus(
    requestId: string,
    status: RequestStatus,
    sentAt?: Date
  ): Promise<void>;
  logActivity(data: CreateActivityLogDTO): Promise<ActivityLog>;
}

export interface IReviewQueue {
  enqueueDispatch(jobData: {
    reviewRequestId: string;
    businessId: string;
    customerId: string;
    channel: Channel;
    delayMs?: number;
    requestId?: string;
  }): Promise<void>;
}