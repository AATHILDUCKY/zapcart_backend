ALTER TABLE "RevenueEntry"
  ADD COLUMN "paidByUserId" UUID,
  ADD COLUMN "spendingSettlement" TEXT,
  ADD COLUMN "reimbursedAt" TIMESTAMP(3),
  ADD COLUMN "reimbursedById" UUID,
  ADD COLUMN "reimbursementRequestId" UUID;

-- Existing member expenses were already converted into invested capital.
UPDATE "RevenueEntry" AS spending
SET "paidByUserId" = profile."userId", "spendingSettlement" = 'INVEST'
FROM "InvestorProfile" AS profile
WHERE spending."paidByInvestorId" = profile.id AND spending.source = 'EXPENSE';

CREATE UNIQUE INDEX "RevenueEntry_reimbursementRequestId_key" ON "RevenueEntry"("reimbursementRequestId");
CREATE INDEX "RevenueEntry_paidByUserId_spendingSettlement_reimbursedAt_idx"
  ON "RevenueEntry"("paidByUserId", "spendingSettlement", "reimbursedAt");

ALTER TABLE "RevenueEntry" ADD CONSTRAINT "RevenueEntry_paidByUserId_fkey"
  FOREIGN KEY ("paidByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueEntry" ADD CONSTRAINT "RevenueEntry_reimbursedById_fkey"
  FOREIGN KEY ("reimbursedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
