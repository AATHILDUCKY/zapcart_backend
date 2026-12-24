ALTER TABLE "InvestorProfile" ADD COLUMN "profitEligibleAt" TIMESTAMP(3);

ALTER TABLE "InvestmentTransaction"
  ADD COLUMN "effectiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "activatedAt" TIMESTAMP(3);

-- All contributions recorded before this policy change were already active.
UPDATE "InvestmentTransaction"
SET "effectiveAt" = "createdAt", "activatedAt" = "createdAt";

CREATE INDEX "InvestmentTransaction_activatedAt_effectiveAt_idx"
  ON "InvestmentTransaction"("activatedAt", "effectiveAt");
