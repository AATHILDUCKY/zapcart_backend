-- CreateEnum
CREATE TYPE "ClaimStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "EarningsClaim" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'DELIVERY',
    "amount" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "status" "ClaimStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EarningsClaim_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EarningsClaim_userId_status_idx" ON "EarningsClaim"("userId", "status");

-- CreateIndex
CREATE INDEX "EarningsClaim_status_createdAt_idx" ON "EarningsClaim"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "EarningsClaim" ADD CONSTRAINT "EarningsClaim_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
