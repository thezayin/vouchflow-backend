-- CreateEnum
CREATE TYPE "AuthOtpPurpose" AS ENUM ('SIGNUP_VERIFY', 'LOGIN_VERIFY', 'PASSWORD_RESET');

-- CreateEnum
CREATE TYPE "AccessBlockType" AS ENUM ('COUNTRY', 'CITY', 'IP');

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "isSuspended" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "suspendedAt" TIMESTAMP(3),
ADD COLUMN     "suspendedReason" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "isSuspended" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "isVerified" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lastLoginAt" TIMESTAMP(3),
ADD COLUMN     "lastLoginCity" TEXT,
ADD COLUMN     "lastLoginCountry" TEXT,
ADD COLUMN     "lastLoginIp" TEXT,
ADD COLUMN     "lastLoginUserAgent" TEXT,
ADD COLUMN     "suspendedAt" TIMESTAMP(3),
ADD COLUMN     "suspendedReason" TEXT;

-- CreateTable
CREATE TABLE "AuthVerificationCode" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "purpose" "AuthOtpPurpose" NOT NULL,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthVerificationCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessBlockRule" (
    "id" TEXT NOT NULL,
    "type" "AccessBlockType" NOT NULL,
    "value" TEXT NOT NULL,
    "countryCode" TEXT,
    "reason" TEXT,
    "createdByAdminId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccessBlockRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuthVerificationCode_email_purpose_createdAt_idx" ON "AuthVerificationCode"("email", "purpose", "createdAt");

-- CreateIndex
CREATE INDEX "AccessBlockRule_type_expiresAt_idx" ON "AccessBlockRule"("type", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AccessBlockRule_type_value_key" ON "AccessBlockRule"("type", "value");

