-- Link each partner store to its own stock warehouse (store address).
ALTER TABLE "Warehouse" ADD COLUMN "shopId" UUID;

CREATE UNIQUE INDEX "Warehouse_shopId_key" ON "Warehouse"("shopId");

ALTER TABLE "Warehouse" ADD CONSTRAINT "Warehouse_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE SET NULL ON UPDATE CASCADE;
