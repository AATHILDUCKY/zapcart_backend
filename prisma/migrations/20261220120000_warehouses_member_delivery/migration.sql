-- Multi-warehouse stock locations
CREATE TABLE "Warehouse" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "location" TEXT,
    "line1" TEXT,
    "line2" TEXT,
    "city" TEXT,
    "state" TEXT,
    "postalCode" TEXT,
    "country" TEXT NOT NULL DEFAULT 'Sri Lanka',
    "latitude" DECIMAL(10,7),
    "longitude" DECIMAL(10,7),
    "phone" TEXT,
    "notes" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Warehouse_code_key" ON "Warehouse"("code");
CREATE INDEX "Warehouse_isActive_idx" ON "Warehouse"("isActive");
CREATE INDEX "Warehouse_isDefault_idx" ON "Warehouse"("isDefault");

-- Default dispatch hub (matches the previous hard-coded Trincomalee hub)
INSERT INTO "Warehouse" (
    "id", "name", "code", "location", "line1", "city", "state", "postalCode",
    "country", "latitude", "longitude", "isDefault", "isActive", "createdAt", "updatedAt"
) VALUES (
    gen_random_uuid(), 'ZapCart Dispatch Hub', 'MAIN', 'ZapCart Dispatch Hub, Trincomalee',
    'ZapCart Dispatch Hub', 'Trincomalee', 'Eastern', '31000', 'Sri Lanka',
    8.5874, 81.2152, true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
);

ALTER TABLE "Inventory" ADD COLUMN "warehouseId" UUID;
ALTER TABLE "OrderItem" ADD COLUMN "warehouseId" UUID;
ALTER TABLE "Delivery" ADD COLUMN "warehouseId" UUID;

-- Existing stock, order lines and deliveries belong to the default warehouse.
UPDATE "Inventory"
SET "warehouseId" = (SELECT "id" FROM "Warehouse" WHERE "isDefault" = true LIMIT 1);

UPDATE "OrderItem"
SET "warehouseId" = (SELECT "id" FROM "Warehouse" WHERE "isDefault" = true LIMIT 1);

UPDATE "Delivery" d
SET "warehouseId" = (
    SELECT oi."warehouseId" FROM "OrderItem" oi
    WHERE oi."orderId" = d."orderId" AND oi."warehouseId" IS NOT NULL
    LIMIT 1
);

ALTER TABLE "Inventory" ALTER COLUMN "warehouseId" SET NOT NULL;

DROP INDEX IF EXISTS "Inventory_variantId_key";
CREATE UNIQUE INDEX "Inventory_warehouseId_variantId_key" ON "Inventory"("warehouseId", "variantId");
CREATE UNIQUE INDEX "Inventory_warehouse_product_base_key" ON "Inventory"("warehouseId", "productId") WHERE "variantId" IS NULL;
CREATE INDEX "Inventory_warehouseId_idx" ON "Inventory"("warehouseId");
CREATE INDEX "Inventory_variantId_idx" ON "Inventory"("variantId");
CREATE INDEX "OrderItem_warehouseId_idx" ON "OrderItem"("warehouseId");
CREATE INDEX "Delivery_warehouseId_idx" ON "Delivery"("warehouseId");

ALTER TABLE "Inventory" ADD CONSTRAINT "Inventory_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Every member account has a delivery profile so the delivery option is available to them.
INSERT INTO "DeliveryPartner" ("id", "userId", "phone", "vehicleType", "available", "isActive", "createdAt", "updatedAt")
SELECT gen_random_uuid(), u."id", u."phone", 'Motorcycle', true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "User" u
LEFT JOIN "DeliveryPartner" dp ON dp."userId" = u."id"
WHERE dp."id" IS NULL;
