-- Product gallery colour groups (multiple images per colour)
ALTER TABLE "ProductImage" ADD COLUMN "colorName" TEXT;
ALTER TABLE "ProductImage" ADD COLUMN "colorHex" TEXT;

-- Bank transfer proof uploaded by customers and verified by finance/admin
ALTER TABLE "Payment" ADD COLUMN "proofUrl" TEXT;
ALTER TABLE "Payment" ADD COLUMN "proofNote" TEXT;
ALTER TABLE "Payment" ADD COLUMN "proofUploadedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "verifiedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "verifiedById" UUID;
ALTER TABLE "Payment" ADD COLUMN "rejectionReason" TEXT;
