-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "emailOptedOut" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "smsOptedOut" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ReviewRequest" ADD COLUMN     "emailSentAt" TIMESTAMP(3),
ADD COLUMN     "smsSentAt" TIMESTAMP(3);
