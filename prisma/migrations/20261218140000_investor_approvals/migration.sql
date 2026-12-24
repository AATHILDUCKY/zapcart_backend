CREATE TABLE "InvestorRequest" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "requestedById" UUID NOT NULL,
  "reviewedById" UUID,
  "profitPercentage" DECIMAL(5,2) NOT NULL,
  "initialAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reviewNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  CONSTRAINT "InvestorRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InvestorRequest_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED'))
);

CREATE INDEX "InvestorRequest_status_createdAt_idx" ON "InvestorRequest"("status", "createdAt");
CREATE INDEX "InvestorRequest_userId_createdAt_idx" ON "InvestorRequest"("userId", "createdAt");
CREATE UNIQUE INDEX "InvestorRequest_one_pending_per_user" ON "InvestorRequest"("userId") WHERE "status" = 'PENDING';

ALTER TABLE "InvestorRequest" ADD CONSTRAINT "InvestorRequest_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InvestorRequest" ADD CONSTRAINT "InvestorRequest_requestedById_fkey"
  FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InvestorRequest" ADD CONSTRAINT "InvestorRequest_reviewedById_fkey"
  FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
