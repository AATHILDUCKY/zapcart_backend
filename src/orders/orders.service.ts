import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  ShipmentStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { allocate, minor, money } from '../finance/accounting';
import { AuditService, requestMeta } from '../audit/audit.service';
import { calculateTotals, getPricingConfig } from '../cart/cart-calculator';
import {
  buildOrderNumber,
  parsePagination,
  roundMoney,
  sanitizeText,
} from '../common/utils/helpers';
import { assertCouponApplicable } from '../coupons/coupon.util';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateOrderDto, UpdateOrderStatusDto } from './dto/order.dto';

export const orderInclude = {
  user: {
    select: { id: true, email: true, name: true, phone: true, username: true, role: true },
  },
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      warehouse: { select: { id: true, name: true, location: true, city: true, latitude: true, longitude: true } },
      purchaseBatch: { select: { id: true, batchNo: true, supplier: { select: { id: true, name: true, code: true } } } },
      supplier: { select: { id: true, name: true, code: true } },
      product: {
        select: {
          id: true,
          slug: true,
          shop: { select: { id: true, name: true, slug: true, logoUrl: true } },
        },
      },
    },
  },
  payments: { orderBy: { createdAt: 'desc' } },
  shipments: { orderBy: { createdAt: 'desc' } },
  coupon: { select: { id: true, code: true } },
  delivery: {
    select: {
      id: true,
      status: true,
      fee: true,
      distanceKm: true,
      notes: true,
      createdAt: true,
      updatedAt: true,
      assignedAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      partner: {
        select: {
          id: true,
          userId: true,
          phone: true,
          vehicleType: true,
          zone: true,
          available: true,
          isActive: true,
          user: { select: { id: true, name: true, email: true, phone: true } },
        },
      },
      warehouse: {
        select: {
          id: true, name: true, code: true, location: true, line1: true, city: true, state: true,
          postalCode: true, country: true, latitude: true, longitude: true, phone: true, isDefault: true,
        },
      },
      events: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, status: true, note: true, actorId: true, createdAt: true },
      },
    },
  },
} satisfies Prisma.OrderInclude;

export type OrderWithDetails = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export function serializeOrder(order: OrderWithDetails) {
  const delivery = order.delivery
    ? {
        ...order.delivery,
        fee: Number(order.delivery.fee),
        distanceKm: order.delivery.distanceKm !== null ? Number(order.delivery.distanceKm) : null,
        warehouse: order.delivery.warehouse
          ? {
              ...order.delivery.warehouse,
              latitude: order.delivery.warehouse.latitude !== null ? Number(order.delivery.warehouse.latitude) : null,
              longitude: order.delivery.warehouse.longitude !== null ? Number(order.delivery.warehouse.longitude) : null,
            }
          : null,
      }
    : null;
  return {
    ...order,
    subtotal: Number(order.subtotal),
    discountAmount: Number(order.discountAmount),
    shippingAmount: Number(order.shippingAmount),
    taxAmount: Number(order.taxAmount),
    totalAmount: Number(order.totalAmount),
    delivery,
    items: order.items.map(({ unitCost: _cost, sellerOwnerId: _owner, product, ...item }) => ({
      ...item,
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
      productSlug: product?.slug ?? null,
      store: product?.shop
        ? {
            id: product.shop.id,
            name: product.shop.name,
            slug: product.shop.slug,
            logoUrl: product.shop.logoUrl ?? null,
          }
        : null,
    })),
    payments: order.payments.map((payment) => ({ ...payment, amount: Number(payment.amount) })),
  };
}

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
  [OrderStatus.PROCESSING]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
  [OrderStatus.DELIVERED]: [OrderStatus.REFUNDED],
  [OrderStatus.CANCELLED]: [],
  [OrderStatus.REFUNDED]: [],
};

type Tx = Prisma.TransactionClient;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly deliveries: DeliveriesService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private money(value: number, currency = 'LKR') {
    return `${currency === 'LKR' ? 'Rs' : currency} ${Number(value).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  private statusCopy(status: OrderStatus): { title: string; body: string } {
    switch (status) {
      case OrderStatus.CONFIRMED:
        return { title: 'Order confirmed', body: 'Your order has been confirmed by our team and is being prepared.' };
      case OrderStatus.PROCESSING:
        return { title: 'Order processing', body: 'We are packing your items and getting them ready for dispatch.' };
      case OrderStatus.SHIPPED:
        return { title: 'Order shipped', body: 'Your parcel is on the way. Track its progress in your orders.' };
      case OrderStatus.DELIVERED:
        return { title: 'Order delivered', body: 'Your order has been delivered. Enjoy your new gear!' };
      case OrderStatus.CANCELLED:
        return { title: 'Order cancelled', body: 'Your order was cancelled. Any payment made will be refunded.' };
      case OrderStatus.REFUNDED:
        return { title: 'Order refunded', body: 'Your order has been marked as refunded.' };
      default:
        return { title: 'Order updated', body: 'Your order status has changed.' };
    }
  }

  private deliveryZoneConfig() {
    const num = (key: string, fallback: number) => {
      const value = Number(this.config.get(key) ?? fallback);
      return Number.isFinite(value) ? value : fallback;
    };
    return {
      hubLat: num('DELIVERY_HUB_LAT', 8.5874),
      hubLng: num('DELIVERY_HUB_LNG', 81.2152),
      radiusKm: Math.max(0.1, num('DELIVERY_RADIUS_KM', 40)),
    };
  }

  private async deliverableHubs() {
    const warehouses = await this.prisma.warehouse.findMany({
      where: { isActive: true, latitude: { not: null }, longitude: { not: null } },
      select: { id: true, name: true, latitude: true, longitude: true },
    });
    if (warehouses.length > 0) {
      return {
        radiusKm: Math.max(0.1, Number(this.config.get('DELIVERY_RADIUS_KM') ?? 40)),
        hubs: warehouses.map((warehouse) => ({
          id: warehouse.id,
          name: warehouse.name,
          lat: Number(warehouse.latitude),
          lng: Number(warehouse.longitude),
        })),
      };
    }
    const { hubLat, hubLng, radiusKm } = this.deliveryZoneConfig();
    return { radiusKm, hubs: [{ id: 'default', name: 'ZapCart Dispatch Hub', lat: hubLat, lng: hubLng }] };
  }

  private async assertDeliverable(latitude: number, longitude: number) {
    const { radiusKm, hubs } = await this.deliverableHubs();
    const toRad = (value: number) => (value * Math.PI) / 180;
    let nearest = { name: hubs[0].name, distanceKm: Number.POSITIVE_INFINITY };
    for (const hub of hubs) {
      const dLat = toRad(latitude - hub.lat);
      const dLng = toRad(longitude - hub.lng);
      const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(hub.lat)) * Math.cos(toRad(latitude)) * Math.sin(dLng / 2) ** 2;
      const distanceKm = 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)));
      if (distanceKm < nearest.distanceKm) nearest = { name: hub.name, distanceKm };
    }
    if (nearest.distanceKm > radiusKm) {
      throw new BadRequestException(
        `Delivery location is ${nearest.distanceKm.toFixed(1)} km from ${nearest.name}. We currently deliver within ${radiusKm} km of our warehouses.`,
      );
    }
  }

  private async sanitizeAddress(address: CreateOrderDto['shippingAddress']) {
    const rawLat = address.latitude;
    const rawLng = address.longitude;
    const hasLat = rawLat !== undefined && rawLat !== null;
    const hasLng = rawLng !== undefined && rawLng !== null;
    if (hasLat !== hasLng) {
      throw new BadRequestException('Provide both latitude and longitude for the delivery location.');
    }
    if (hasLat) {
      if (
        typeof rawLat !== 'number' ||
        typeof rawLng !== 'number' ||
        !Number.isFinite(rawLat) ||
        !Number.isFinite(rawLng) ||
        Math.abs(rawLat) > 90 ||
        Math.abs(rawLng) > 180
      ) {
        throw new BadRequestException('Invalid delivery coordinates.');
      }
      await this.assertDeliverable(rawLat, rawLng);
    }
    const latitude = hasLat ? (rawLat as number) : null;
    const longitude = hasLng ? (rawLng as number) : null;
    return {
      fullName: sanitizeText(address.fullName, 120),
      phone: sanitizeText(address.phone, 30),
      line1: sanitizeText(address.line1, 200),
      line2: address.line2 ? sanitizeText(address.line2, 200) : null,
      city: sanitizeText(address.city, 100),
      state: address.state ? sanitizeText(address.state, 100) : null,
      postalCode: sanitizeText(address.postalCode, 30),
      country: sanitizeText(address.country || 'Sri Lanka', 80),
      latitude,
      longitude,
    };
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return true;
    const message = (error as Error)?.message || '';
    return /could not serialize|deadlock detected|write conflict/i.test(message);
  }

  private normalizePaymentProofUrl(value: string | undefined): string | null {
    const url = (value ?? '').trim();
    if (!url) return null;
    if (!/^(https?:\/\/|\/uploads\/)/i.test(url)) {
      throw new BadRequestException('Upload a valid payment proof image before continuing.');
    }
    return url.slice(0, 1000);
  }

  async create(userId: string, dto: CreateOrderDto, req: { ip?: string; headers?: Record<string, unknown> }) {
    if (dto.paymentMethod === PaymentMethod.CARD) {
      throw new BadRequestException('Card payments are not enabled on this store. Please choose cash on delivery or bank transfer.');
    }
    const paymentProofUrl = this.normalizePaymentProofUrl(dto.paymentProofUrl);
    if (dto.paymentMethod === PaymentMethod.BANK_TRANSFER && !paymentProofUrl) {
      throw new BadRequestException('Upload your bank transfer deposit slip to place this order.');
    }
    const paymentProofNote = dto.paymentProofNote ? sanitizeText(dto.paymentProofNote, 300) : null;
    const pricing = getPricingConfig(this.config);
    let lastError: unknown;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const created = await this.prisma.$transaction(
          async (tx) => {
            const shippingAddress = await this.sanitizeAddress(dto.shippingAddress);
            const billingAddress = dto.billingAddress ? await this.sanitizeAddress(dto.billingAddress) : shippingAddress;

            const cart = await tx.cart.findUnique({
              where: { userId },
              include: {
                coupon: true,
                items: {
                  orderBy: { createdAt: 'asc' },
                  include: {
                    product: {
                      include: {
                        shop: { select: { ownerId: true, platformPercentage: true } },
                        images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
                        inventory: { include: { warehouse: { select: { id: true, isDefault: true, isActive: true, latitude: true, longitude: true } } } },
                        variants: {
                          where: { isActive: true },
                          include: { inventory: { include: { warehouse: { select: { id: true, isDefault: true, isActive: true, latitude: true, longitude: true } } } } },
                        },
                      },
                    },
                    variant: { include: { inventory: true } },
                  },
                },
              },
            });
            if (!cart || cart.items.length === 0) {
              throw new BadRequestException('Your cart is empty.');
            }

            const toRad = (value: number) => (value * Math.PI) / 180;
            const hubDistance = (warehouse: { latitude: unknown; longitude: unknown } | null | undefined) => {
              if (shippingAddress.latitude === null || shippingAddress.longitude === null) return Number.POSITIVE_INFINITY;
              if (warehouse?.latitude === null || warehouse?.latitude === undefined || warehouse?.longitude === null || warehouse?.longitude === undefined) {
                return Number.POSITIVE_INFINITY;
              }
              const lat = Number(warehouse.latitude);
              const lng = Number(warehouse.longitude);
              const dLat = toRad(shippingAddress.latitude - lat);
              const dLng = toRad(shippingAddress.longitude - lng);
              const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat)) * Math.cos(toRad(shippingAddress.latitude)) * Math.sin(dLng / 2) ** 2;
              return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)));
            };

            const lineData: {
              productId: string;
              variantId: string | null;
              warehouseId: string | null;
              name: string;
              sku: string;
              variantName: string | null;
              imageUrl: string | null;
              unitPrice: number;
              quantity: number;
              totalPrice: number;
              sellerOwnerId: string | null;
              commissionRate: Prisma.Decimal;
              unitCost: Prisma.Decimal | null;
              inventoryId: string;
              label: string;
            }[] = [];

            type StockCandidate = {
              id: string;
              warehouseId: string;
              quantity: number;
              warehouse: { id: string; isDefault: boolean; isActive: boolean; latitude: Prisma.Decimal | null; longitude: Prisma.Decimal | null } | null;
            };

            for (const item of cart.items) {
              const { product, variant } = item;
              if (!product.isActive || product.deletedAt) {
                throw new BadRequestException(`"${product.name}" is no longer available. Please remove it from your cart.`);
              }
              let unitPrice: number;
              let candidates: StockCandidate[];
              if (item.variantId) {
                if (!variant || !variant.isActive) {
                  throw new BadRequestException(`The selected variant for "${product.name}" is no longer available.`);
                }
                candidates = variant.inventory.map((row) => ({
                  id: row.id,
                  warehouseId: row.warehouseId,
                  quantity: row.quantity,
                  warehouse: product.inventory.find((base) => base.warehouseId === row.warehouseId)?.warehouse ?? null,
                }));
                unitPrice = variant.price !== null ? Number(variant.price) : Number(product.price);
              } else {
                if (product.variants.length > 0) {
                  throw new BadRequestException(`Please choose a variant for "${product.name}".`);
                }
                candidates = product.inventory
                  .filter((row) => row.variantId === null)
                  .map((row) => ({
                    id: row.id,
                    warehouseId: row.warehouseId,
                    quantity: row.quantity,
                    warehouse: row.warehouse,
                  }));
                unitPrice = Number(product.price);
              }
              const label = variant ? `${product.name} (${variant.name})` : product.name;
              const activeRows = candidates.filter((row) => row.quantity > 0 && (row.warehouse ? row.warehouse.isActive : true));
              const totalStock = activeRows.reduce((sum, row) => sum + row.quantity, 0);
              if (totalStock < item.quantity) {
                throw new BadRequestException(
                  `Only ${Math.max(totalStock, 0)} unit${totalStock === 1 ? '' : 's'} of "${label}" available. Please update your cart.`,
                );
              }
              const sortedRows = [...activeRows].sort((a, b) => {
                const defaultDiff = Number(Boolean(b.warehouse?.isDefault)) - Number(Boolean(a.warehouse?.isDefault));
                if (defaultDiff !== 0) return defaultDiff;
                const distanceDiff = hubDistance(a.warehouse) - hubDistance(b.warehouse);
                if (distanceDiff !== 0) return distanceDiff;
                return b.quantity - a.quantity;
              });
              const chosen = sortedRows.find((row) => row.quantity >= item.quantity);
              if (!chosen) {
                throw new BadRequestException(
                  `Only ${Math.max(totalStock, 0)} unit${totalStock === 1 ? '' : 's'} of "${label}" available. Please update your cart.`,
                );
              }
              lineData.push({
                sellerOwnerId: product.shop?.ownerId ?? null,
                commissionRate: product.shop?.platformPercentage ?? new Prisma.Decimal(0),
                unitCost: product.costPrice,
                productId: product.id,
                variantId: variant?.id ?? null,
                warehouseId: chosen.warehouseId,
                name: product.name,
                sku: variant?.sku ?? product.sku,
                variantName: variant?.name ?? null,
                imageUrl: product.images[0]?.url ?? null,
                unitPrice: roundMoney(unitPrice),
                quantity: item.quantity,
                totalPrice: roundMoney(unitPrice * item.quantity),
                inventoryId: chosen.id,
                label,
              });
            }

            const subtotal = roundMoney(lineData.reduce((sum, line) => sum + line.totalPrice, 0));
            if (cart.coupon) {
              await assertCouponApplicable(tx, cart.coupon, subtotal, userId);
            }
            const totals = calculateTotals(lineData, cart.coupon, pricing);

            const netAmounts = allocate(minor(totals.subtotal) - minor(totals.discountAmount), lineData.map(line => minor(line.totalPrice)));

            // Reserve stock atomically with conditional updates.
            for (const line of lineData) {
              const result = await tx.inventory.updateMany({
                where: { id: line.inventoryId, quantity: { gte: line.quantity } },
                data: { quantity: { decrement: line.quantity } },
              });
              if (result.count === 0) {
                throw new BadRequestException(`Insufficient stock for "${line.label}". Please update your cart.`);
              }
            }

            // FIFO allocation from purchase batches (lots) so every sold unit is traceable
            // back to the supplier it was bought from. Untracked legacy stock is left without a lot.
            const lineAllocations = new Map<number, { supplierId: string; purchaseBatchId: string; stockLotId: string; quantity: number }[]>();
            for (let lineIndex = 0; lineIndex < lineData.length; lineIndex += 1) {
              const line = lineData[lineIndex];
              const lots = await tx.stockLot.findMany({
                where: {
                  warehouseId: line.warehouseId ?? undefined,
                  productId: line.productId,
                  variantId: line.variantId,
                  remainingQty: { gt: 0 },
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: 100,
              });
              let remaining = line.quantity;
              const allocations: { supplierId: string; purchaseBatchId: string; stockLotId: string; quantity: number }[] = [];
              for (const lot of lots) {
                if (remaining <= 0) break;
                const take = Math.min(lot.remainingQty, remaining);
                const taken = await tx.stockLot.updateMany({
                  where: { id: lot.id, remainingQty: { gte: take } },
                  data: { remainingQty: { decrement: take } },
                });
                if (taken.count === 0) continue;
                allocations.push({ supplierId: lot.supplierId, purchaseBatchId: lot.batchId, stockLotId: lot.id, quantity: take });
                remaining -= take;
              }
              if (remaining > 0) {
                // Stock beyond tracked batches (e.g. legacy or returns-restocked units): record unsourced.
                allocations.push({ supplierId: '', purchaseBatchId: '', stockLotId: '', quantity: remaining });
              }
              lineAllocations.set(lineIndex, allocations);
            }

            if (cart.coupon) {
              const updated = await tx.coupon.updateMany({
                where: {
                  id: cart.coupon.id,
                  usedCount: cart.coupon.usageLimit === null ? undefined : { lt: cart.coupon.usageLimit },
                },
                data: { usedCount: { increment: 1 } },
              });
              if (updated.count === 0) throw new BadRequestException('This coupon has reached its usage limit.');
            }

            let orderNumber = buildOrderNumber('ORD');
            for (let i = 0; i < 5; i += 1) {
              const clash = await tx.order.findUnique({ where: { orderNumber } });
              if (!clash) break;
              orderNumber = buildOrderNumber('ORD');
            }

            const paymentReference = `PAY-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;

            const order = await tx.order.create({
              data: {
                orderNumber,
                userId,
                status: OrderStatus.PENDING,
                paymentStatus: PaymentStatus.PENDING,
                subtotal: totals.subtotal,
                discountAmount: totals.discountAmount,
                shippingAmount: totals.shippingAmount,
                taxAmount: totals.taxAmount,
                totalAmount: totals.totalAmount,
                couponId: cart.couponId,
                couponCode: cart.coupon?.code ?? null,
                shippingAddress,
                billingAddress,
                notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
                items: {
                  create: lineData.flatMap((line, i) => {
                    const allocations = (lineAllocations.get(i) ?? []).filter((entry) => entry.stockLotId);
                    if (allocations.length === 0) {
                      return [{
                        sellerOwnerId: line.sellerOwnerId, commissionRate: line.commissionRate, unitCost: line.unitCost,
                        netSales: money(netAmounts[i]),
                        platformFee: money(netAmounts[i]).mul(line.commissionRate).div(100).toDecimalPlaces(2),
                        productId: line.productId,
                        variantId: line.variantId,
                        warehouseId: line.warehouseId,
                        name: line.name,
                        sku: line.sku,
                        variantName: line.variantName,
                        imageUrl: line.imageUrl,
                        unitPrice: line.unitPrice,
                        quantity: line.quantity,
                        totalPrice: line.totalPrice,
                      }];
                    }
                    // Split the line into one OrderItem per consumed purchase lot so provenance is preserved.
                    const totalMinor = Math.round(line.totalPrice * 100);
                    const netShares = allocate(netAmounts[i], allocations.map((allocation) => BigInt(allocation.quantity)));
                    let remainingTotalMinor = totalMinor;
                    return allocations.map((allocation, allocationIndex) => {
                      const last = allocationIndex === allocations.length - 1;
                      const allocationMinor = last
                        ? remainingTotalMinor
                        : Math.round((totalMinor * allocation.quantity) / line.quantity);
                      remainingTotalMinor -= allocationMinor;
                      const allocationNet = money(netShares[allocationIndex]);
                      return {
                        sellerOwnerId: line.sellerOwnerId, commissionRate: line.commissionRate, unitCost: line.unitCost,
                        netSales: allocationNet,
                        platformFee: allocationNet.mul(line.commissionRate).div(100).toDecimalPlaces(2),
                        productId: line.productId,
                        variantId: line.variantId,
                        warehouseId: line.warehouseId,
                        supplierId: allocation.supplierId || null,
                        purchaseBatchId: allocation.purchaseBatchId || null,
                        stockLotId: allocation.stockLotId || null,
                        name: line.name,
                        sku: line.sku,
                        variantName: line.variantName,
                        imageUrl: line.imageUrl,
                        unitPrice: line.unitPrice,
                        quantity: allocation.quantity,
                        totalPrice: allocationMinor / 100,
                      };
                    });
                  }),
                },
                payments: {
                  create: {
                    amount: totals.totalAmount,
                    method: dto.paymentMethod,
                    status: PaymentStatus.PENDING,
                    reference: paymentReference,
                    proofUrl: dto.paymentMethod === PaymentMethod.BANK_TRANSFER ? paymentProofUrl : null,
                    proofNote: dto.paymentMethod === PaymentMethod.BANK_TRANSFER ? paymentProofNote : null,
                    proofUploadedAt: dto.paymentMethod === PaymentMethod.BANK_TRANSFER && paymentProofUrl ? new Date() : null,
                  },
                },
                shipments: { create: { status: ShipmentStatus.PENDING } },
              },
              include: orderInclude,
            });

            await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
            await tx.cart.update({ where: { id: cart.id }, data: { couponId: null } });

            if (dto.saveAddress) {
              const existingAddress = await tx.address.findFirst({
                where: {
                  userId,
                  line1: shippingAddress.line1,
                  city: shippingAddress.city,
                  postalCode: shippingAddress.postalCode,
                },
              });
              if (!existingAddress) {
                const count = await tx.address.count({ where: { userId } });
                await tx.address.create({
                  data: {
                    userId,
                    label: 'Shipping',
                    ...shippingAddress,
                    isDefault: count === 0,
                  },
                });
              }
            }

            return { order, inventoryIds: lineData.map((line) => line.inventoryId) };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );

        const serialized = serializeOrder(created.order);
        const sellerIds = Array.from(new Set(
          created.order.items.map((item) => item.sellerOwnerId).filter((value): value is string => Boolean(value)),
        ));
        const paymentMethod = serialized.payments[0]?.method ?? dto.paymentMethod;
        const itemCount = serialized.items.reduce((sum, item) => sum + item.quantity, 0);
        const firstItem = serialized.items[0];
        const imageUrl = firstItem?.imageUrl ?? null;

        // In-app notifications (bell) for customer, sellers and admins.
        this.notifications?.fire({
          userIds: userId,
          type: 'ORDER',
          title: `Order ${serialized.orderNumber} placed`,
          body: `${itemCount} item${itemCount === 1 ? '' : 's'} · ${this.money(serialized.totalAmount, serialized.currency)}. We will notify you as it moves.`,
          link: `/account/orders/${serialized.id}`,
          imageUrl,
          data: { orderId: serialized.id, orderNumber: serialized.orderNumber, status: serialized.status },
        });
        for (const sellerId of sellerIds) {
          this.notifications?.fire({
            userIds: sellerId,
            type: 'ORDER',
            title: `New order ${serialized.orderNumber}`,
            body: `${serialized.user.name} ordered from your store · ${this.money(serialized.totalAmount, serialized.currency)}`,
            link: '/seller/orders',
            imageUrl,
            data: { orderId: serialized.id, orderNumber: serialized.orderNumber },
          });
        }
        if (paymentMethod === PaymentMethod.BANK_TRANSFER) {
          void this.notifications?.notifyAdminsAndFinance({
            type: 'PAYMENT',
            title: `Payment slip to verify · ${serialized.orderNumber}`,
            body: `${serialized.user.name} paid ${this.money(serialized.totalAmount, serialized.currency)} by bank transfer. Review the slip to confirm the order.`,
            link: `/admin/finance/payments?section=payments`,
            imageUrl: paymentProofUrl ?? imageUrl,
            data: {
              orderId: serialized.id,
              orderNumber: serialized.orderNumber,
              paymentId: serialized.payments[0]?.id,
              proofUrl: paymentProofUrl,
              amount: serialized.totalAmount,
            },
          });
        } else {
          void this.notifications?.notifyAdmins({
            type: 'ORDER',
            title: `New order ${serialized.orderNumber}`,
            body: `${serialized.user.name} · ${itemCount} item${itemCount === 1 ? '' : 's'} · ${this.money(serialized.totalAmount, serialized.currency)} · ${paymentMethod}`,
            link: `/admin/orders/${serialized.id}`,
            imageUrl,
            data: { orderId: serialized.id, orderNumber: serialized.orderNumber },
          });
        }

        this.mail
          .sendOrderConfirmation(serialized.user.email, serialized.user.name, {
            orderNumber: serialized.orderNumber,
            subtotal: serialized.subtotal,
            discountAmount: serialized.discountAmount,
            shippingAmount: serialized.shippingAmount,
            taxAmount: serialized.taxAmount,
            totalAmount: serialized.totalAmount,
            paymentMethod,
            shippingAddress: serialized.shippingAddress as unknown as Record<string, string>,
            items: serialized.items.map((item) => ({
              name: item.name,
              variantName: item.variantName,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
            })),
          })
          .catch((err) => this.logger.warn(`Order confirmation email failed: ${err.message}`));

        // Low-stock alert for admins (best effort).
        this.prisma.inventory
          .findMany({
            where: { id: { in: created.inventoryIds } },
            include: { product: { select: { name: true, sku: true } }, variant: { select: { name: true, sku: true } } },
          })
          .then((rows) => {
            const low = rows
              .filter((row) => row.quantity <= row.lowStockThreshold)
              .map((row) => ({
                name: row.product.name,
                sku: row.variant?.sku ?? row.product.sku,
                variantName: row.variant?.name ?? null,
                quantity: row.quantity,
                threshold: row.lowStockThreshold,
              }));
            if (low.length > 0) {
              const summary = low
                .map((item) => `${item.name}${item.variantName ? ` (${item.variantName})` : ''} — ${item.quantity} left`)
                .join(', ');
              void this.notifications?.notifyAdmins({
                type: 'INVENTORY',
                title: low.length === 1 ? 'Low stock alert' : `${low.length} products running low`,
                body: summary,
                link: '/admin/inventory?lowStock=true',
                data: { items: low },
              });
              return this.mail.sendLowStockAlert(low);
            }
            return undefined;
          })
          .catch((err) => this.logger.warn(`Low-stock check failed: ${err.message}`));

        await this.audit.log({
          userId,
          action: 'ORDER_PLACED',
          entity: 'Order',
          entityId: serialized.id,
          description: `Order ${serialized.orderNumber} placed for LKR ${serialized.totalAmount.toFixed(2)}`,
          metadata: { orderNumber: serialized.orderNumber, total: serialized.totalAmount, itemCount: serialized.items.length },
          ...requestMeta(req),
        });
        return serialized;
      } catch (error) {
        lastError = error;
        if (this.isRetryable(error) && attempt < 2) continue;
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new BadRequestException('Could not place order. Please try again.');
  }

  async findMine(userId: string, query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 10, 50);
    const where: Prisma.OrderWhereInput = { userId };
    if (query.status && Object.values(OrderStatus).includes(query.status as OrderStatus)) {
      where.status = query.status as OrderStatus;
    }
    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        include: orderInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      items: orders.map(serializeOrder),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOneForUser(userId: string, id: string) {
    const order = await this.prisma.order.findFirst({ where: { id, userId }, include: orderInclude });
    if (!order) throw new NotFoundException('Order not found.');
    const serialized = serializeOrder(order);
    const productIds = Array.from(
      new Set(
        order.items
          .map((item) => item.productId)
          .filter((value): value is string => Boolean(value)),
      ),
    );
    const reviews = productIds.length
      ? await this.prisma.review.findMany({
          where: { userId, productId: { in: productIds } },
          select: { id: true, productId: true, rating: true, title: true, comment: true, createdAt: true },
        })
      : [];
    const mineByProduct = new Map(reviews.map((review) => [review.productId, review]));
    return {
      ...serialized,
      items: serialized.items.map((item) => {
        const mine = item.productId ? mineByProduct.get(item.productId) : undefined;
        return {
          ...item,
          canReview:
            order.status === OrderStatus.DELIVERED &&
            Boolean(item.productId) &&
            item.quantity - item.returnedQty > 0,
          myReview: mine
            ? {
                id: mine.id,
                rating: mine.rating,
                title: mine.title,
                comment: mine.comment,
                createdAt: mine.createdAt,
              }
            : null,
        };
      }),
    };
  }

  async findAllAdmin(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const where: Prisma.OrderWhereInput = {};
    if (query.status && Object.values(OrderStatus).includes(query.status as OrderStatus)) {
      where.status = query.status as OrderStatus;
    }
    if (query.paymentStatus && Object.values(PaymentStatus).includes(query.paymentStatus as PaymentStatus)) {
      where.paymentStatus = query.paymentStatus as PaymentStatus;
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.OR = [
        { orderNumber: { contains: q, mode: 'insensitive' } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }
    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        include: orderInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      items: orders.map(serializeOrder),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOneAdmin(id: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    if (!order) throw new NotFoundException('Order not found.');
    return serializeOrder(order);
  }

  async restock(tx: Tx, order: OrderWithDetails) {
    for (const item of order.items) {
      let inventory = null;
      if (item.productId) {
        inventory = await tx.inventory.findFirst({
          where: {
            productId: item.productId,
            variantId: item.variantId ?? null,
            ...(item.warehouseId ? { warehouseId: item.warehouseId } : {}),
          },
          orderBy: { warehouse: { isDefault: 'desc' } },
        });
      }
      if (!inventory && item.variantId) {
        inventory = await tx.inventory.findFirst({ where: { variantId: item.variantId }, orderBy: { warehouse: { isDefault: 'desc' } } });
      }
      if (!inventory && item.productId) {
        inventory = await tx.inventory.findFirst({
          where: { productId: item.productId, variantId: null },
          orderBy: { warehouse: { isDefault: 'desc' } },
        });
      }
      if (inventory) {
        await tx.inventory.update({ where: { id: inventory.id }, data: { quantity: { increment: item.quantity } } });
      }
      // Put the returned units back into the FIFO batch they were sold from, when known.
      if (item.stockLotId) {
        const lot = await tx.stockLot.findUnique({ where: { id: item.stockLotId }, select: { id: true, quantity: true, remainingQty: true } });
        if (lot) {
          const next = Math.min(lot.quantity, lot.remainingQty + item.quantity);
          await tx.stockLot.update({ where: { id: lot.id }, data: { remainingQty: next } });
        }
      }
    }
  }

  async submitPaymentProof(
    orderId: string,
    userId: string,
    dto: { proofUrl: string; note?: string },
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: orderInclude,
    });
    if (!order) throw new NotFoundException('Order not found.');
    const payment = order.payments.find((entry) => entry.method === PaymentMethod.BANK_TRANSFER);
    if (!payment) throw new BadRequestException('This order is not paid by bank transfer.');
    if (payment.status === PaymentStatus.PAID || order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('This payment has already been confirmed.');
    }
    if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.REFUNDED) {
      throw new BadRequestException('This order is no longer active.');
    }
    const proofUrl = this.normalizePaymentProofUrl(dto.proofUrl);
    if (!proofUrl) throw new BadRequestException('Upload a payment proof image.');
    const note = dto.note ? sanitizeText(dto.note, 300) : null;
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          proofUrl,
          proofNote: note,
          proofUploadedAt: now,
          status: PaymentStatus.PENDING,
          rejectionReason: null,
          verifiedAt: null,
          verifiedById: null,
        },
      }),
      this.prisma.order.update({
        where: { id: orderId },
        data: { paymentStatus: PaymentStatus.PENDING },
      }),
    ]);
    await this.audit.log({
      userId,
      action: 'PAYMENT_PROOF_UPLOADED',
      entity: 'Order',
      entityId: orderId,
      description: `Payment proof uploaded for order ${order.orderNumber}`,
      metadata: { paymentId: payment.id, proofUrl },
      ...requestMeta(req),
    });
    void this.notifications?.notifyAdminsAndFinance({
      type: 'PAYMENT',
      title: `Payment slip to verify · ${order.orderNumber}`,
      body: `${order.user.name} uploaded a new bank transfer slip for ${this.money(Number(order.totalAmount), order.currency)}.`,
      link: `/admin/finance/payments?section=payments`,
      imageUrl: proofUrl,
      data: { orderId: order.id, orderNumber: order.orderNumber, paymentId: payment.id, proofUrl },
    });
    const updated = await this.findOneForUser(userId, orderId);
    return updated;
  }

  async updateStatus(
    id: string,
    dto: UpdateOrderStatusDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    if (!existing) throw new NotFoundException('Order not found.');
    if (existing.status === dto.status) {
      throw new BadRequestException(`Order is already marked as ${dto.status}.`);
    }
    if (!ALLOWED_TRANSITIONS[existing.status].includes(dto.status)) {
      throw new BadRequestException(`Cannot change order status from ${existing.status} to ${dto.status}.`);
    }
    const bankTransferPending =
      existing.paymentStatus !== PaymentStatus.PAID &&
      existing.payments.some((payment) => payment.method === PaymentMethod.BANK_TRANSFER);
    if (dto.status === OrderStatus.CONFIRMED && bankTransferPending) {
      throw new BadRequestException('Verify and approve the bank transfer payment before confirming this order.');
    }

    const tracking = {
      carrier: dto.carrier ? sanitizeText(dto.carrier, 120) : undefined,
      trackingNumber: dto.trackingNumber ? sanitizeText(dto.trackingNumber, 120) : undefined,
    };

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const orderData: Prisma.OrderUpdateInput = { status: dto.status };
      const latestShipment = existing.shipments[0];

      if (dto.status === OrderStatus.SHIPPED) {
        if (existing.currency === 'LKR') await this.deliveries.dispatchShippedOrder(tx, id, actorId);
        orderData.shipments = latestShipment
          ? {
              update: {
                where: { id: latestShipment.id },
                data: {
                  status: ShipmentStatus.SHIPPED,
                  carrier: tracking.carrier ?? latestShipment.carrier,
                  trackingNumber: tracking.trackingNumber ?? latestShipment.trackingNumber,
                  shippedAt: now,
                },
              },
            }
          : {
              create: {
                status: ShipmentStatus.SHIPPED,
                carrier: tracking.carrier,
                trackingNumber: tracking.trackingNumber,
                shippedAt: now,
              },
            };
      }

      if (dto.status === OrderStatus.DELIVERED) {
        orderData.deliveredAt = now;
        orderData.shipments = latestShipment
          ? { update: { where: { id: latestShipment.id }, data: { status: ShipmentStatus.DELIVERED, deliveredAt: now } } }
          : { create: { status: ShipmentStatus.DELIVERED, deliveredAt: now, shippedAt: now } };
        const codPending = existing.payments.some(
          (payment) => payment.method === PaymentMethod.COD && payment.status === PaymentStatus.PENDING,
        );
        if (codPending && existing.paymentStatus === PaymentStatus.PENDING) {
          orderData.paymentStatus = PaymentStatus.PAID;
          await tx.payment.updateMany({
            where: { orderId: id, method: PaymentMethod.COD, status: PaymentStatus.PENDING },
            data: { status: PaymentStatus.PAID, paidAt: now },
          });
        }
      }

      if (dto.status === OrderStatus.CANCELLED) {
        orderData.cancelledAt = now;
        await this.restock(tx, existing);
        if (existing.paymentStatus === PaymentStatus.PAID) {
          orderData.paymentStatus = PaymentStatus.REFUNDED;
          await tx.payment.updateMany({
            where: { orderId: id, status: PaymentStatus.PAID },
            data: { status: PaymentStatus.REFUNDED, refundedAt: now },
          });
        } else {
          await tx.payment.updateMany({
            where: { orderId: id, status: PaymentStatus.PENDING },
            data: { status: PaymentStatus.FAILED },
          });
        }
        if (existing.couponId) {
          await tx.coupon.updateMany({
            where: { id: existing.couponId, usedCount: { gt: 0 } },
            data: { usedCount: { decrement: 1 } },
          });
        }
      }

      if (dto.status === OrderStatus.REFUNDED) {
        orderData.paymentStatus = PaymentStatus.REFUNDED;
        await tx.payment.updateMany({
          where: { orderId: id, status: PaymentStatus.PAID },
          data: { status: PaymentStatus.REFUNDED, refundedAt: now },
        });
      }

      if (dto.status === 'DELIVERED' || dto.status === 'CANCELLED') {
        const dispatch = await tx.delivery.findUnique({ where: { orderId: id } });
        if (dispatch && !['DELIVERED', 'CANCELLED', 'FAILED'].includes(dispatch.status)) {
          if (dto.status === 'DELIVERED' && !dispatch.partnerId) throw new BadRequestException('Assign the delivery to its courier before completing it.');
          await tx.delivery.update({ where: { id: dispatch.id, status: dispatch.status, partnerId: dispatch.partnerId },
            data: { status: dto.status, deliveredAt: dto.status === 'DELIVERED' ? now : undefined,
              events: { create: { status: dto.status, actorId, note: 'Updated from order management' } } } });
        }
      }
      await tx.order.update({ where: { id, status: existing.status }, data: orderData });
    });

    const updated = await this.findOneAdmin(id);
    const copy = this.statusCopy(dto.status);
    const note = dto.note ? sanitizeText(dto.note, 500) : undefined;
    const trackingLine = tracking.trackingNumber
      ? ` · ${tracking.carrier ? `${tracking.carrier} ` : ''}${tracking.trackingNumber}`
      : '';
    this.notifications?.fire({
      userIds: existing.user.id,
      type: dto.status === OrderStatus.DELIVERED ? 'DELIVERY' : 'ORDER',
      title: `${copy.title} · ${existing.orderNumber}`,
      body: `${note ? `${note} ` : ''}${copy.body}${trackingLine}`.trim(),
      link: `/account/orders/${id}`,
      imageUrl: existing.items[0]?.imageUrl ?? null,
      data: { orderId: id, orderNumber: existing.orderNumber, status: dto.status, ...tracking },
    });
    if (dto.status === OrderStatus.DELIVERED) {
      const names = existing.items.map((item) => item.name).filter(Boolean);
      const summary =
        names.length === 0
          ? 'your delivered products'
          : names.length === 1
            ? names[0]
            : `${names[0]} and ${names.length - 1} more item${names.length - 1 === 1 ? '' : 's'}`;
      this.notifications?.fire({
        userIds: existing.user.id,
        type: 'REVIEW',
        title: 'How was your order?',
        body: `Rate ${summary} from ${existing.orderNumber} — it takes a minute and helps other shoppers.`,
        link: `/account/orders/${id}`,
        imageUrl: existing.items[0]?.imageUrl ?? null,
        data: { orderId: id, orderNumber: existing.orderNumber, prompt: 'REVIEW' },
      });
    }
    // Seller(s) of the products in this order also get status updates.
    const sellerIds = Array.from(new Set(
      existing.items.map((item) => item.sellerOwnerId).filter((value): value is string => Boolean(value)),
    ));
    for (const sellerId of sellerIds) {
      this.notifications?.fire({
        userIds: sellerId,
        type: 'ORDER',
        title: `Order ${existing.orderNumber} ${dto.status.toLowerCase()}`,
        body: `A buyer's order containing your products is now ${dto.status.toLowerCase()}.`,
        link: '/seller/orders',
        data: { orderId: id, orderNumber: existing.orderNumber, status: dto.status },
      });
    }
    this.mail
      .sendOrderStatusUpdate(
        existing.user.email,
        existing.user.name,
        existing.orderNumber,
        dto.status,
        note,
        tracking.trackingNumber ? tracking : undefined,
      )
      .catch((err) => this.logger.warn(`Order status email failed: ${err.message}`));

    await this.audit.log({
      userId: actorId,
      action: 'ORDER_STATUS_UPDATED',
      entity: 'Order',
      entityId: id,
      description: `Order ${existing.orderNumber}: ${existing.status} -> ${dto.status}`,
      metadata: { from: existing.status, to: dto.status, ...tracking, note: dto.note },
      ...requestMeta(req),
    });
    return updated;
  }
}
