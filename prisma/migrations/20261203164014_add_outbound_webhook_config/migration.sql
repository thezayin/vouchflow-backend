-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "outboundWebhookEvents" TEXT[] DEFAULT ARRAY['review.sent', 'review.failed', 'review.dead_letter', 'customer.opted_out']::TEXT[],
ADD COLUMN     "outboundWebhookUrl" TEXT;
