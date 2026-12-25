-- Composite indexes for the storefront product feed queries
-- (active, non-deleted products ordered by featured/created date or filtered by
-- category/store). Keeps listing pages fast as the catalog grows.
CREATE INDEX IF NOT EXISTS "Product_isActive_deletedAt_isFeatured_createdAt_idx"
  ON "Product" ("isActive", "deletedAt", "isFeatured", "createdAt");

CREATE INDEX IF NOT EXISTS "Product_isActive_deletedAt_createdAt_idx"
  ON "Product" ("isActive", "deletedAt", "createdAt");

CREATE INDEX IF NOT EXISTS "Product_categoryId_isActive_deletedAt_idx"
  ON "Product" ("categoryId", "isActive", "deletedAt");

CREATE INDEX IF NOT EXISTS "Product_shopId_isActive_deletedAt_idx"
  ON "Product" ("shopId", "isActive", "deletedAt");
