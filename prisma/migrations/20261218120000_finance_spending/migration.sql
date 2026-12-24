ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'FINANCE';
ALTER TABLE "RevenueEntry"
  ADD COLUMN "spendingFundingSource" TEXT,
  ADD COLUMN "paidByInvestorId" UUID,
  ADD COLUMN "recordedById" UUID;
CREATE INDEX "RevenueEntry_source_occurredAt_idx" ON "RevenueEntry"("source", "occurredAt");
CREATE INDEX "RevenueEntry_paidByInvestorId_idx" ON "RevenueEntry"("paidByInvestorId");
ALTER TABLE "RevenueEntry" ADD CONSTRAINT "RevenueEntry_paidByInvestorId_fkey" FOREIGN KEY ("paidByInvestorId") REFERENCES "InvestorProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueEntry" ADD CONSTRAINT "RevenueEntry_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
