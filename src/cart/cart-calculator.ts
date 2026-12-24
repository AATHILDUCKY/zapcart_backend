import { ConfigService } from '@nestjs/config';
import { DiscountType, Prisma } from '@prisma/client';
import { roundMoney } from '../common/utils/helpers';

export interface PricingConfig {
  freeShippingThreshold: number;
  shippingFlatRate: number;
  taxRate: number;
}

export interface CouponLike {
  discountType: DiscountType;
  discountValue: Prisma.Decimal | number | string;
  minOrderAmount?: Prisma.Decimal | number | string | null;
  maxDiscountAmount?: Prisma.Decimal | number | string | null;
}

export function getPricingConfig(config: ConfigService): PricingConfig {
  return {
    freeShippingThreshold: Number(config.get('FREE_SHIPPING_THRESHOLD') ?? 100),
    shippingFlatRate: Number(config.get('SHIPPING_FLAT_RATE') ?? 9.99),
    taxRate: Number(config.get('TAX_RATE') ?? 0.08),
  };
}

export function computeDiscount(subtotal: number, coupon?: CouponLike | null): number {
  if (!coupon || subtotal <= 0) return 0;
  const value = Number(coupon.discountValue);
  let discount =
    coupon.discountType === DiscountType.PERCENTAGE ? subtotal * (value / 100) : value;
  if (coupon.maxDiscountAmount !== undefined && coupon.maxDiscountAmount !== null) {
    discount = Math.min(discount, Number(coupon.maxDiscountAmount));
  }
  return roundMoney(Math.min(Math.max(discount, 0), subtotal));
}

export function calculateTotals(
  lines: { unitPrice: number; quantity: number }[],
  coupon: CouponLike | null | undefined,
  pricing: PricingConfig,
) {
  const subtotal = roundMoney(lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));
  const discountAmount = computeDiscount(subtotal, coupon);
  const discountedSubtotal = roundMoney(Math.max(0, subtotal - discountAmount));
  const shippingAmount =
    subtotal === 0 || discountedSubtotal >= pricing.freeShippingThreshold
      ? 0
      : roundMoney(pricing.shippingFlatRate);
  const taxAmount = roundMoney(discountedSubtotal * pricing.taxRate);
  const totalAmount = roundMoney(discountedSubtotal + shippingAmount + taxAmount);
  return { subtotal, discountAmount, shippingAmount, taxAmount, totalAmount };
}
