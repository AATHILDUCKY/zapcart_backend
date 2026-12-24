-- Composite indexes for common return/refund/claim list and report queries.
CREATE INDEX IF NOT EXISTS "ReturnRequest_status_createdAt_idx" ON "ReturnRequest"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "ReturnRequest_supplierId_status_idx" ON "ReturnRequest"("supplierId", "status");
CREATE INDEX IF NOT EXISTS "Refund_orderId_createdAt_idx" ON "Refund"("orderId", "createdAt");
CREATE INDEX IF NOT EXISTS "SupplierReturn_supplierId_status_createdAt_idx" ON "SupplierReturn"("supplierId", "status", "createdAt");
