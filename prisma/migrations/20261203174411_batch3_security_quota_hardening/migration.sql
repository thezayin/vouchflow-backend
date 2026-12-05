-- CreateEnum
CREATE TYPE "SuppressionChannel" AS ENUM ('SMS', 'EMAIL');

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "lastStripeEventAt" TIMESTAMP(3),
ADD COLUMN     "usedThisPeriod" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ContactSuppression" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "channel" "SuppressionChannel" NOT NULL,
    "contactHash" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'OPT_OUT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactSuppression_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessedStripeEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessedStripeEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContactSuppression_businessId_idx" ON "ContactSuppression"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "ContactSuppression_businessId_channel_contactHash_key" ON "ContactSuppression"("businessId", "channel", "contactHash");

-- AddForeignKey
ALTER TABLE "ContactSuppression" ADD CONSTRAINT "ContactSuppression_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill existing period usage so active tenants keep accurate quota counts
UPDATE "Subscription" s
SET "usedThisPeriod" = COALESCE((
  SELECT COUNT(*)::int
  FROM "ReviewRequest" r
  WHERE r."businessId" = s."businessId"
    AND r."createdAt" >= s."currentPeriodStart"
    AND r."createdAt" <= s."currentPeriodEnd"
), 0);
