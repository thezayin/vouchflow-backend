-- AlterEnum
ALTER TYPE "SubscriptionPlan" ADD VALUE 'INDIVIDUAL';

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "isCustomLimit" BOOLEAN NOT NULL DEFAULT false;
