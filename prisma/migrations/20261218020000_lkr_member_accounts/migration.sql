BEGIN;
-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "currency" SET DEFAULT 'LKR';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "commissionRate" DECIMAL(5,2),
ADD COLUMN     "netSales" DECIMAL(12,2),
ADD COLUMN     "platformFee" DECIMAL(12,2),
ADD COLUMN     "sellerOwnerId" UUID,
ADD COLUMN     "unitCost" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "InvestorProfile" ADD COLUMN     "lkrProfitBalance" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "lkrTotalInvested" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "lkrTotalProfit" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "lkrTotalWithdrawn" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "InvestmentTransaction" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'LKR',
ADD COLUMN     "fundingSource" TEXT NOT NULL DEFAULT 'PROFIT',
ADD COLUMN     "requestId" UUID;

-- AlterTable
ALTER TABLE "RevenueEntry" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'LKR';

-- AlterTable
ALTER TABLE "DeliveryPartner" ADD COLUMN     "available" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "lastTurn" BIGINT NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "OrderItem_sellerOwnerId_orderId_idx" ON "OrderItem"("sellerOwnerId", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentTransaction_requestId_key" ON "InvestmentTransaction"("requestId");

UPDATE "RevenueEntry" SET currency = 'LEGACY';
UPDATE "InvestmentTransaction" SET currency = 'LEGACY';
CREATE SEQUENCE delivery_rotation_turn;
ALTER TABLE "RevenueEntry" ADD COLUMN "operatingExpense" numeric(12,2) NOT NULL DEFAULT 0;
COMMIT;
