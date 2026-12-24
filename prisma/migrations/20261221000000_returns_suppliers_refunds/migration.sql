-- Suppliers, purchase batches (GRN), stock traceability, returns, refunds and supplier claims

-- CreateEnum
CREATE TYPE "SupplierType" AS ENUM ('AGENT', 'DEALER', 'SHOP');
CREATE TYPE "ReturnReason" AS ENUM ('DEFECTIVE', 'WRONG_ITEM', 'DAMAGED_IN_TRANSIT', 'NOT_AS_DESCRIBED', 'CHANGED_MIND', 'WARRANTY');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'RECEIVED', 'INSPECTED', 'REFUNDED', 'REPLACED', 'CREDITED', 'REPAIRED', 'CLOSED');
CREATE TYPE "ReturnResolution" AS ENUM ('REFUND', 'REPLACEMENT', 'STORE_CREDIT', 'REPAIR');
CREATE TYPE "InspectionOutcome" AS ENUM ('RESELLABLE', 'DEFECTIVE_SUPPLIER_FAULT', 'DAMAGED_BY_CUSTOMER', 'SCRAP');
CREATE TYPE "RefundMethod" AS ENUM ('CASH', 'CARD', 'BANK', 'STORE_CREDIT');
CREATE TYPE "SupplierReturnStatus" AS ENUM ('DRAFT', 'SENT', 'ACCEPTED', 'CREDIT_NOTE_RECEIVED', 'REPLACED', 'REJECTED');
CREATE TYPE "StockUnitStatus" AS ENUM ('IN_STOCK', 'SOLD', 'DEFECTIVE', 'SCRAP', 'CLAIMED');

-- CreateTable Supplier
CREATE TABLE "Supplier" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "SupplierType" NOT NULL DEFAULT 'DEALER',
    "contactPerson" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "address" TEXT,
    "paymentTerms" TEXT,
    "returnWindowDays" INTEGER NOT NULL DEFAULT 7,
    "warrantyDays" INTEGER NOT NULL DEFAULT 0,
    "warrantyTerms" TEXT,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Supplier_code_key" ON "Supplier"("code");
CREATE INDEX "Supplier_name_idx" ON "Supplier"("name");
CREATE INDEX "Supplier_type_idx" ON "Supplier"("type");
CREATE INDEX "Supplier_isActive_idx" ON "Supplier"("isActive");

-- CreateTable PurchaseBatch
CREATE TABLE "PurchaseBatch" (
    "id" UUID NOT NULL,
    "batchNo" TEXT NOT NULL,
    "supplierId" UUID NOT NULL,
    "invoiceNo" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "totalCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PurchaseBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PurchaseBatch_batchNo_key" ON "PurchaseBatch"("batchNo");
CREATE INDEX "PurchaseBatch_supplierId_receivedAt_idx" ON "PurchaseBatch"("supplierId", "receivedAt");
CREATE INDEX "PurchaseBatch_receivedAt_idx" ON "PurchaseBatch"("receivedAt");

-- CreateTable PurchaseBatchItem
CREATE TABLE "PurchaseBatchItem" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID,
    "name" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "remainingQty" INTEGER NOT NULL,
    "unitCost" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PurchaseBatchItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PurchaseBatchItem_batchId_idx" ON "PurchaseBatchItem"("batchId");
CREATE INDEX "PurchaseBatchItem_productId_idx" ON "PurchaseBatchItem"("productId");
CREATE INDEX "PurchaseBatchItem_variantId_idx" ON "PurchaseBatchItem"("variantId");
CREATE INDEX "PurchaseBatchItem_sku_idx" ON "PurchaseBatchItem"("sku");

-- CreateTable StockLot
CREATE TABLE "StockLot" (
    "id" UUID NOT NULL,
    "batchItemId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "supplierId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID,
    "quantity" INTEGER NOT NULL,
    "remainingQty" INTEGER NOT NULL,
    "unitCost" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StockLot_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "StockLot_supplierId_idx" ON "StockLot"("supplierId");
CREATE INDEX "StockLot_warehouseId_productId_variantId_idx" ON "StockLot"("warehouseId", "productId", "variantId");
CREATE INDEX "StockLot_productId_idx" ON "StockLot"("productId");
CREATE INDEX "StockLot_remainingQty_idx" ON "StockLot"("remainingQty");

-- CreateTable StockUnit
CREATE TABLE "StockUnit" (
    "id" UUID NOT NULL,
    "serialNo" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID,
    "batchItemId" UUID,
    "supplierId" UUID,
    "warehouseId" UUID,
    "status" "StockUnitStatus" NOT NULL DEFAULT 'IN_STOCK',
    "orderItemId" UUID,
    "returnId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StockUnit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StockUnit_serialNo_key" ON "StockUnit"("serialNo");
CREATE INDEX "StockUnit_supplierId_status_idx" ON "StockUnit"("supplierId", "status");
CREATE INDEX "StockUnit_productId_status_idx" ON "StockUnit"("productId", "status");
CREATE INDEX "StockUnit_orderItemId_idx" ON "StockUnit"("orderItemId");

-- CreateTable ReturnRequest
CREATE TABLE "ReturnRequest" (
    "id" UUID NOT NULL,
    "returnNo" TEXT NOT NULL,
    "saleId" UUID NOT NULL,
    "saleItemId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "reason" "ReturnReason" NOT NULL,
    "description" TEXT,
    "photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "requestedResolution" "ReturnResolution" NOT NULL DEFAULT 'REFUND',
    "conditionOnReceipt" TEXT,
    "inspectionOutcome" "InspectionOutcome",
    "inspectionNotes" TEXT,
    "resolutionNote" TEXT,
    "supplierId" UUID,
    "purchaseBatchId" UUID,
    "stockLotId" UUID,
    "serialNo" TEXT,
    "handledBy" UUID,
    "receivedAt" TIMESTAMP(3),
    "inspectedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReturnRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReturnRequest_returnNo_key" ON "ReturnRequest"("returnNo");
CREATE INDEX "ReturnRequest_saleId_idx" ON "ReturnRequest"("saleId");
CREATE INDEX "ReturnRequest_saleItemId_idx" ON "ReturnRequest"("saleItemId");
CREATE INDEX "ReturnRequest_customerId_idx" ON "ReturnRequest"("customerId");
CREATE INDEX "ReturnRequest_status_idx" ON "ReturnRequest"("status");
CREATE INDEX "ReturnRequest_reason_idx" ON "ReturnRequest"("reason");
CREATE INDEX "ReturnRequest_supplierId_idx" ON "ReturnRequest"("supplierId");
CREATE INDEX "ReturnRequest_createdAt_idx" ON "ReturnRequest"("createdAt");

-- CreateTable ReturnEvent
CREATE TABLE "ReturnEvent" (
    "id" UUID NOT NULL,
    "returnId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" "ReturnStatus",
    "toStatus" "ReturnStatus",
    "note" TEXT,
    "actorId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReturnEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ReturnEvent_returnId_createdAt_idx" ON "ReturnEvent"("returnId", "createdAt");

-- CreateTable Refund
CREATE TABLE "Refund" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "returnId" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "RefundMethod" NOT NULL DEFAULT 'CASH',
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "idempotencyKey" TEXT NOT NULL,
    "note" TEXT,
    "approvedBy" UUID,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Refund_idempotencyKey_key" ON "Refund"("idempotencyKey");
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");
CREATE INDEX "Refund_returnId_idx" ON "Refund"("returnId");
CREATE INDEX "Refund_createdAt_idx" ON "Refund"("createdAt");

-- CreateTable SupplierReturn
CREATE TABLE "SupplierReturn" (
    "id" UUID NOT NULL,
    "claimNo" TEXT NOT NULL,
    "supplierId" UUID NOT NULL,
    "status" "SupplierReturnStatus" NOT NULL DEFAULT 'DRAFT',
    "expectedCredit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "actualCredit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "sentAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SupplierReturn_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SupplierReturn_claimNo_key" ON "SupplierReturn"("claimNo");
CREATE INDEX "SupplierReturn_supplierId_status_idx" ON "SupplierReturn"("supplierId", "status");
CREATE INDEX "SupplierReturn_status_idx" ON "SupplierReturn"("status");
CREATE INDEX "SupplierReturn_createdAt_idx" ON "SupplierReturn"("createdAt");

-- CreateTable SupplierReturnItem
CREATE TABLE "SupplierReturnItem" (
    "id" UUID NOT NULL,
    "supplierReturnId" UUID NOT NULL,
    "returnId" UUID,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unitCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "expectedCredit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "actualCredit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SupplierReturnItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SupplierReturnItem_supplierReturnId_idx" ON "SupplierReturnItem"("supplierReturnId");
CREATE INDEX "SupplierReturnItem_returnId_idx" ON "SupplierReturnItem"("returnId");

-- AlterTable: inventory defective bucket, order item traceability, refunds
ALTER TABLE "Inventory" ADD COLUMN "defectiveQuantity" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OrderItem"
  ADD COLUMN "supplierId" UUID,
  ADD COLUMN "purchaseBatchId" UUID,
  ADD COLUMN "stockLotId" UUID,
  ADD COLUMN "serialNo" TEXT,
  ADD COLUMN "returnedQty" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "OrderItem_supplierId_idx" ON "OrderItem"("supplierId");
CREATE INDEX "OrderItem_purchaseBatchId_idx" ON "OrderItem"("purchaseBatchId");
CREATE INDEX "OrderItem_stockLotId_idx" ON "OrderItem"("stockLotId");
CREATE INDEX "OrderItem_serialNo_idx" ON "OrderItem"("serialNo");

-- Foreign keys
ALTER TABLE "PurchaseBatch" ADD CONSTRAINT "PurchaseBatch_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PurchaseBatchItem" ADD CONSTRAINT "PurchaseBatchItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "PurchaseBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockLot" ADD CONSTRAINT "StockLot_batchItemId_fkey" FOREIGN KEY ("batchItemId") REFERENCES "PurchaseBatchItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockLot" ADD CONSTRAINT "StockLot_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "PurchaseBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockUnit" ADD CONSTRAINT "StockUnit_batchItemId_fkey" FOREIGN KEY ("batchItemId") REFERENCES "PurchaseBatchItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StockUnit" ADD CONSTRAINT "StockUnit_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_saleItemId_fkey" FOREIGN KEY ("saleItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_handledBy_fkey" FOREIGN KEY ("handledBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_stockLotId_fkey" FOREIGN KEY ("stockLotId") REFERENCES "StockLot"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ReturnEvent" ADD CONSTRAINT "ReturnEvent_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "ReturnRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "ReturnRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SupplierReturn" ADD CONSTRAINT "SupplierReturn_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SupplierReturnItem" ADD CONSTRAINT "SupplierReturnItem_supplierReturnId_fkey" FOREIGN KEY ("supplierReturnId") REFERENCES "SupplierReturn"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupplierReturnItem" ADD CONSTRAINT "SupplierReturnItem_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "ReturnRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_purchaseBatchId_fkey" FOREIGN KEY ("purchaseBatchId") REFERENCES "PurchaseBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_stockLotId_fkey" FOREIGN KEY ("stockLotId") REFERENCES "StockLot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Track how many units of each inventory row have been purchased (draft GRN receiving guard).
ALTER TABLE "Inventory" ADD COLUMN "purchasedQuantity" INTEGER NOT NULL DEFAULT 0;
UPDATE "Inventory" SET "purchasedQuantity" = "quantity" WHERE "purchasedQuantity" = 0;

ALTER TABLE "StockLot" ADD CONSTRAINT "StockLot_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
