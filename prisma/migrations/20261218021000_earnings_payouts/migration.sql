-- AlterTable
ALTER TABLE "RevenueEntry" ADD COLUMN     "requestId" UUID;

-- CreateTable
CREATE TABLE "EarningsPayout" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EarningsPayout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EarningsPayout_userId_source_idx" ON "EarningsPayout"("userId", "source");

-- CreateIndex
CREATE UNIQUE INDEX "RevenueEntry_requestId_key" ON "RevenueEntry"("requestId");

-- AddForeignKey
ALTER TABLE "EarningsPayout" ADD CONSTRAINT "EarningsPayout_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

