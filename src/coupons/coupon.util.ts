import { BadRequestException } from '@nestjs/common';
import { Coupon, OrderStatus, Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Validates a coupon for a given subtotal and optional user. Throws a
 * BadRequestException with a customer-friendly message when not applicable.
 */
export async function assertCouponApplicable(
  db: Db,
  coupon: Coupon | null | undefined,
  subtotal: number,
  userId?: string | null,
): Promise<void> {
  if (!coupon) return;
  const now = new Date();
  if (!coupon.isActive) throw new BadRequestException('This coupon is no longer active.');
  if (coupon.startsAt && coupon.startsAt > now) {
    throw new BadRequestException('This coupon is not active yet.');
  }
  if (coupon.expiresAt && coupon.expiresAt < now) {
    throw new BadRequestException('This coupon has expired.');
  }
  if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
    throw new BadRequestException('This coupon has reached its usage limit.');
  }
  if (coupon.minOrderAmount !== null && subtotal < Number(coupon.minOrderAmount)) {
    throw new BadRequestException(
      `This coupon requires a minimum order of $${Number(coupon.minOrderAmount).toFixed(2)}.`,
    );
  }
  if (userId && coupon.perUserLimit !== null) {
    const used = await db.order.count({
      where: {
        userId,
        couponId: coupon.id,
        status: { not: OrderStatus.CANCELLED },
      },
    });
    if (used >= coupon.perUserLimit) {
      throw new BadRequestException('You have already used this coupon the maximum number of times.');
    }
  }
}
