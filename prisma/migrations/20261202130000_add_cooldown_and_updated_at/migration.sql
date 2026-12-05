/*
  Warnings:

  - A unique constraint covering the columns `[businessId,phoneNumber]` on the table `Customer` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[businessId,email]` on the table `Customer` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "ActivityLog_businessId_createdAt_idx";

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "cooldownDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE INDEX "ActivityLog_businessId_eventType_createdAt_idx" ON "ActivityLog"("businessId", "eventType", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_businessId_phoneNumber_key" ON "Customer"("businessId", "phoneNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_businessId_email_key" ON "Customer"("businessId", "email");

-- CreateIndex
CREATE INDEX "ReviewRequest_businessId_customerId_createdAt_idx" ON "ReviewRequest"("businessId", "customerId", "createdAt");
