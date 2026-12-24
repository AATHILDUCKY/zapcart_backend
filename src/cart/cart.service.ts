import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { assertCouponApplicable } from '../coupons/coupon.util';
import { calculateTotals, getPricingConfig } from './cart-calculator';
import { PrismaService } from '../prisma/prisma.service';
import { AddCartItemDto, ApplyCouponDto, UpdateCartItemDto } from './dto/cart.dto';
import { roundMoney } from '../common/utils/helpers';

const cartInclude = {
  coupon: true,
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      product: {
        include: {
          images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
          inventory: true,
          variants: { where: { isActive: true }, select: { id: true } },
        },
      },
      variant: { include: { inventory: true } },
    },
  },
} satisfies Prisma.CartInclude;

type CartWithItems = Prisma.CartGetPayload<{ include: typeof cartInclude }>;
type CartItemWithDetails = CartWithItems['items'][number];

interface CartContext {
  userId?: string | null;
  sessionToken?: string;
}

@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private stockFor(item: CartItemWithDetails): { stock: number; unitPrice: number; compareAtPrice: number | null; available: boolean } {
    const { product, variant } = item;
    const baseStock = product.inventory
      .filter((row) => row.variantId === null)
      .reduce((sum, row) => sum + row.quantity, 0);
    let stock = baseStock;
    let available = product.isActive && !product.deletedAt;

    if (item.variantId) {
      if (!variant || !variant.isActive) {
        return { stock: 0, unitPrice: Number(product.price), compareAtPrice: null, available: false };
      }
      stock = variant.inventory.reduce((sum, row) => sum + row.quantity, 0);
    } else if (product.variants.length > 0) {
      // A product with variants requires a variant selection.
      available = false;
    }

    if (stock <= 0) available = false;
    const unitPrice = variant?.price !== null && variant?.price !== undefined ? Number(variant.price) : Number(product.price);
    const compareAtPrice =
      variant?.compareAtPrice !== null && variant?.compareAtPrice !== undefined
        ? Number(variant.compareAtPrice)
        : product.compareAtPrice !== null
          ? Number(product.compareAtPrice)
          : null;
    return { stock, unitPrice, compareAtPrice, available };
  }

  private serializeCart(cart: CartWithItems) {
    const pricing = getPricingConfig(this.config);
    const items = cart.items.map((item) => {
      const { stock, unitPrice, compareAtPrice, available } = this.stockFor(item);
      return {
        id: item.id,
        productId: item.productId,
        variantId: item.variantId,
        name: item.product.name,
        slug: item.product.slug,
        imageUrl: item.product.images[0]?.url ?? null,
        variantName: item.variant?.name ?? null,
        variantAttributes: item.variant && Array.isArray(item.variant.attributes) ? item.variant.attributes : [],
        sku: item.variant?.sku ?? item.product.sku,
        unitPrice,
        compareAtPrice,
        quantity: item.quantity,
        lineTotal: roundMoney(unitPrice * item.quantity),
        stock,
        available,
      };
    });

    const coupon = cart.coupon;
    const totals = calculateTotals(
      items.filter((item) => item.available).map((item) => ({ unitPrice: item.unitPrice, quantity: item.quantity })),
      coupon,
      pricing,
    );
    const discountedSubtotal = roundMoney(Math.max(0, totals.subtotal - totals.discountAmount));
    const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

    return {
      id: cart.id,
      items,
      coupon: coupon
        ? {
            id: coupon.id,
            code: coupon.code,
            description: coupon.description,
            discountType: coupon.discountType,
            discountValue: Number(coupon.discountValue),
          }
        : null,
      summary: {
        ...totals,
        itemCount,
        freeShippingThreshold: pricing.freeShippingThreshold,
        amountToFreeShipping: Math.max(0, roundMoney(pricing.freeShippingThreshold - discountedSubtotal)),
        taxRate: pricing.taxRate,
      },
      updatedAt: cart.updatedAt,
    };
  }

  private async findCartForContext(context: CartContext): Promise<{ cart: CartWithItems | null; newToken?: string }> {
    if (context.userId) {
      const cart = await this.prisma.cart.findUnique({
        where: { userId: context.userId },
        include: cartInclude,
      });
      return { cart };
    }
    if (context.sessionToken) {
      const cart = await this.prisma.cart.findUnique({
        where: { sessionToken: context.sessionToken },
        include: cartInclude,
      });
      if (cart) return { cart };
    }
    return { cart: null, newToken: randomUUID() };
  }

  private async ensureCart(context: CartContext): Promise<{ cart: CartWithItems; newToken?: string }> {
    const found = await this.findCartForContext(context);
    if (found.cart) return { cart: found.cart };
    if (context.userId) {
      const created = await this.prisma.cart.create({
        data: { userId: context.userId },
        include: cartInclude,
      });
      return { cart: created };
    }
    const token = found.newToken ?? randomUUID();
    const created = await this.prisma.cart.create({
      data: { sessionToken: token },
      include: cartInclude,
    });
    return { cart: created, newToken: token };
  }

  /** Reloads the cart, removing coupons that are no longer valid. */
  private async reloadAndSerialize(cartId: string, context: CartContext, newToken?: string) {
    let cart = await this.prisma.cart.findUnique({ where: { id: cartId }, include: cartInclude });
    if (!cart) throw new NotFoundException('Cart not found.');

    if (cart.coupon) {
      const subtotal = cart.items.reduce((sum, item) => {
        const info = this.stockFor(item);
        return sum + (info.available ? info.unitPrice * item.quantity : 0);
      }, 0);
      try {
        await assertCouponApplicable(this.prisma, cart.coupon, subtotal, context.userId);
      } catch {
        await this.prisma.cart.update({ where: { id: cart.id }, data: { couponId: null } });
        cart = await this.prisma.cart.findUnique({ where: { id: cart.id }, include: cartInclude });
        if (!cart) throw new NotFoundException('Cart not found.');
      }
    }
    return { cart: this.serializeCart(cart), cartToken: newToken };
  }

  async getCart(context: CartContext) {
    const ensured = await this.ensureCart(context);
    return this.reloadAndSerialize(ensured.cart.id, context, ensured.newToken);
  }

  private async resolveContext(userId: string | undefined, sessionToken: string | undefined, createGuest: boolean): Promise<CartContext & { newToken?: string }> {
    if (userId) return { userId };
    if (sessionToken) {
      const existing = await this.prisma.cart.findUnique({ where: { sessionToken } });
      if (existing) return { sessionToken };
    }
    if (!createGuest) return { sessionToken: undefined };
    return { sessionToken: randomUUID(), newToken: randomUUID() };
  }

  async addItem(userId: string | undefined, sessionToken: string | undefined, dto: AddCartItemDto) {
    let context: CartContext = { userId: userId || null, sessionToken };
    let newToken: string | undefined;
    if (!userId && !sessionToken) {
      const token = randomUUID();
      context = { sessionToken: token };
      newToken = token;
    }

    const ensured = await this.ensureCart(context);
    if (ensured.newToken) newToken = ensured.newToken;

    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId, isActive: true, deletedAt: null },
      include: {
        inventory: true,
        variants: { where: { isActive: true }, include: { inventory: true } },
      },
    });
    if (!product) throw new NotFoundException('Product not found or no longer available.');

    let stock: number;
    let variantId: string | null = null;
    if (dto.variantId) {
      const variant = product.variants.find((item) => item.id === dto.variantId);
      if (!variant) throw new BadRequestException('The selected variant is not available.');
      variantId = variant.id;
      stock = variant.inventory.reduce((sum, row) => sum + row.quantity, 0);
    } else {
      if (product.variants.length > 0) {
        throw new BadRequestException('Please select a variant before adding this item to your cart.');
      }
      stock = product.inventory
        .filter((row) => row.variantId === null)
        .reduce((sum, row) => sum + row.quantity, 0);
    }
    if (stock <= 0) throw new BadRequestException('This item is currently out of stock.');

    const existing = await this.prisma.cartItem.findFirst({
      where: { cartId: ensured.cart.id, productId: dto.productId, variantId },
    });
    const nextQuantity = (existing?.quantity ?? 0) + dto.quantity;
    if (nextQuantity > stock) {
      throw new BadRequestException(
        `Only ${stock} unit${stock === 1 ? '' : 's'} available${existing ? ` (you already have ${existing.quantity} in your cart)` : ''}.`,
      );
    }

    if (existing) {
      await this.prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: nextQuantity } });
    } else {
      await this.prisma.cartItem.create({
        data: { cartId: ensured.cart.id, productId: dto.productId, variantId, quantity: dto.quantity },
      });
    }
    await this.prisma.cart.update({ where: { id: ensured.cart.id }, data: { updatedAt: new Date() } });
    return this.reloadAndSerialize(ensured.cart.id, context, newToken);
  }

  async updateItem(userId: string | undefined, sessionToken: string | undefined, itemId: string, dto: UpdateCartItemDto) {
    const context: CartContext = { userId: userId || null, sessionToken };
    const found = await this.findCartForContext(context);
    if (!found.cart) throw new NotFoundException('Cart not found.');
    const item = found.cart.items.find((row) => row.id === itemId);
    if (!item) throw new NotFoundException('Cart item not found.');
    const { stock, available } = this.stockFor(item);
    if (!available) throw new BadRequestException('This item is no longer available.');
    if (dto.quantity > stock) {
      throw new BadRequestException(`Only ${stock} unit${stock === 1 ? '' : 's'} available.`);
    }
    await this.prisma.cartItem.update({ where: { id: itemId }, data: { quantity: dto.quantity } });
    return this.reloadAndSerialize(found.cart.id, context);
  }

  async removeItem(userId: string | undefined, sessionToken: string | undefined, itemId: string) {
    const context: CartContext = { userId: userId || null, sessionToken };
    const found = await this.findCartForContext(context);
    if (!found.cart) throw new NotFoundException('Cart not found.');
    const result = await this.prisma.cartItem.deleteMany({ where: { id: itemId, cartId: found.cart.id } });
    if (result.count === 0) throw new NotFoundException('Cart item not found.');
    return this.reloadAndSerialize(found.cart.id, context);
  }

  async applyCoupon(userId: string | undefined, sessionToken: string | undefined, dto: ApplyCouponDto) {
    const context: CartContext = { userId: userId || null, sessionToken };
    const found = await this.findCartForContext(context);
    if (!found.cart) throw new BadRequestException('Your cart is empty.');
    const code = dto.code.trim().toUpperCase();
    const coupon = await this.prisma.coupon.findUnique({ where: { code } });
    if (!coupon) throw new BadRequestException('Coupon code is invalid.');

    const subtotal = found.cart.items.reduce((sum, item) => {
      const info = this.stockFor(item);
      return sum + (info.available ? info.unitPrice * item.quantity : 0);
    }, 0);
    if (subtotal <= 0) throw new BadRequestException('Add available items to your cart before applying a coupon.');
    await assertCouponApplicable(this.prisma, coupon, subtotal, userId);
    await this.prisma.cart.update({ where: { id: found.cart.id }, data: { couponId: coupon.id } });
    return this.reloadAndSerialize(found.cart.id, context);
  }

  async removeCoupon(userId: string | undefined, sessionToken: string | undefined) {
    const context: CartContext = { userId: userId || null, sessionToken };
    const found = await this.findCartForContext(context);
    if (!found.cart) throw new NotFoundException('Cart not found.');
    await this.prisma.cart.update({ where: { id: found.cart.id }, data: { couponId: null } });
    return this.reloadAndSerialize(found.cart.id, context);
  }

  async mergeGuestCart(userId: string, sessionToken: string | undefined) {
    if (!sessionToken) return this.getCart({ userId });
    const guestCart = await this.prisma.cart.findUnique({ where: { sessionToken }, include: cartInclude });
    if (!guestCart) return this.getCart({ userId });

    const target = await this.ensureCart({ userId });
    for (const guestItem of guestCart.items) {
      const info = this.stockFor(guestItem);
      if (!info.available) continue;
      const existing = target.cart.items.find(
        (item) => item.productId === guestItem.productId && item.variantId === guestItem.variantId,
      );
      const desired = (existing?.quantity ?? 0) + guestItem.quantity;
      const quantity = Math.max(1, Math.min(desired, info.stock, 99));
      if (existing) {
        await this.prisma.cartItem.update({ where: { id: existing.id }, data: { quantity } });
      } else {
        await this.prisma.cartItem.create({
          data: {
            cartId: target.cart.id,
            productId: guestItem.productId,
            variantId: guestItem.variantId,
            quantity,
          },
        });
      }
    }
    await this.prisma.cart.delete({ where: { id: guestCart.id } });
    return this.getCart({ userId });
  }

  async requireUser(userId: string | undefined): Promise<string> {
    if (!userId) throw new UnauthorizedException('Please sign in to continue.');
    return userId;
  }
}
