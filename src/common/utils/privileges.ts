import { Role } from '@prisma/client';

type AccountLike = {
  role: Role;
  roles?: Role[];
  username?: string | null;
  email?: string | null;
};

/**
 * The seeded account configured by ADMIN_USERNAME / ADMIN_EMAIL in .env is the
 * only unrestricted super administrator. Other ADMIN/STAFF accounts are limited.
 */
export function isMainAdminAccount(user: AccountLike): boolean {
  const hasAdmin = user.role === Role.ADMIN || Boolean(user.roles?.includes(Role.ADMIN));
  if (!hasAdmin) return false;
  const adminUsername = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const username = (user.username || '').trim().toLowerCase();
  const email = (user.email || '').trim().toLowerCase();
  return Boolean((adminUsername && username === adminUsername) || (adminEmail && email === adminEmail));
}

type CapabilityLike = {
  role: Role;
  roles?: Role[];
  ownedShop?: unknown;
  investorProfile?: unknown;
  deliveryPartner?: unknown;
};

/**
 * Delivery access is granted by an administrator (or the account's primary
 * role is DELIVERY). It is only active while the courier profile is enabled —
 * `deliveryPartner: { isActive: false }` revokes it.
 */
export function hasDeliveryAccess(user: Pick<CapabilityLike, 'role' | 'roles' | 'deliveryPartner'>): boolean {
  const partner = user.deliveryPartner as { isActive?: boolean } | null | undefined;
  // An explicit courier profile controls access (deactivating it revokes delivery).
  if (partner) return partner.isActive !== false;
  return user.role === Role.DELIVERY || Boolean(user.roles?.includes(Role.DELIVERY));
}

/** Roles and member capabilities derived from the account, stored roles and linked profiles. */
export function userCapabilities(user: CapabilityLike): Role[] {
  const capabilities = new Set<Role>([user.role, ...(user.roles ?? [])]);
  if (user.ownedShop) capabilities.add(Role.SELLER);
  if (user.investorProfile) capabilities.add(Role.INVESTOR);
  if (hasDeliveryAccess(user)) capabilities.add(Role.DELIVERY);
  return Array.from(capabilities);
}
