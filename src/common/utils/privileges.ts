import { Role } from '@prisma/client';

type AccountLike = {
  role: Role;
  username?: string | null;
  email?: string | null;
};

/**
 * The seeded account configured by ADMIN_USERNAME / ADMIN_EMAIL in .env is the
 * only unrestricted super administrator. Other ADMIN/STAFF accounts are limited.
 */
export function isMainAdminAccount(user: AccountLike): boolean {
  if (user.role !== Role.ADMIN) return false;
  const adminUsername = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const username = (user.username || '').trim().toLowerCase();
  const email = (user.email || '').trim().toLowerCase();
  return Boolean((adminUsername && username === adminUsername) || (adminEmail && email === adminEmail));
}

type CapabilityLike = {
  role: Role;
  ownedShop?: unknown;
  investorProfile?: unknown;
  deliveryPartner?: unknown;
};

/**
 * Delivery access is granted by an administrator (or the account's primary
 * role is DELIVERY). It is only active while the courier profile is enabled —
 * `deliveryPartner: { isActive: false }` revokes it.
 */
export function hasDeliveryAccess(user: Pick<CapabilityLike, 'role' | 'deliveryPartner'>): boolean {
  if (user.role === Role.DELIVERY) return true;
  const partner = user.deliveryPartner as { isActive?: boolean } | null | undefined;
  return Boolean(partner && partner.isActive !== false);
}

/** Roles and member capabilities derived from the account and its linked profiles. */
export function userCapabilities(user: CapabilityLike): Role[] {
  const capabilities = new Set<Role>([user.role]);
  if (user.ownedShop) capabilities.add(Role.SELLER);
  if (user.investorProfile) capabilities.add(Role.INVESTOR);
  if (hasDeliveryAccess(user)) capabilities.add(Role.DELIVERY);
  return Array.from(capabilities);
}
