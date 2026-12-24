-- Delivery access is now explicitly granted by an administrator.
-- Existing courier profiles belonging to non-DELIVERY accounts are deactivated
-- so only members an admin grants delivery access to can receive deliveries.
UPDATE "DeliveryPartner" dp
SET "isActive" = false, "updatedAt" = NOW()
FROM "User" u
WHERE dp."userId" = u."id"
  AND u."role" <> 'DELIVERY'
  AND dp."isActive" = true;
