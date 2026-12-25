import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentMethod, PaymentStatus, Prisma, Role } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { FinanceService } from '../finance/finance.service';
import { CreateEarningsClaimDto } from '../finance/dto/finance.dto';
import {
  AssignDeliveryDto,
  CreateDeliveryDto,
  CreateDeliveryPartnerDto,
  CreateFeeRuleDto,
  UpdateDeliveryPartnerDto,
  UpdateDeliveryStatusDto,
  UpdateFeeRuleDto,
} from './dto/delivery.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const deliveryInclude = {
  order: {
    include: {
      user: { select: { id: true, name: true, email: true, phone: true } },
      items: {
        select: {
          id: true, name: true, sku: true, quantity: true, imageUrl: true, unitPrice: true, totalPrice: true, variantName: true,
          product: { select: { id: true, slug: true, shop: { select: { id: true, name: true, slug: true, logoUrl: true } } } },
        },
      },
      payments: { select: { id: true, method: true, status: true, amount: true } },
    },
  },
  partner: {
    include: { user: { select: { id: true, name: true, email: true, phone: true, role: true, isActive: true } } },
  },
  warehouse: {
    select: {
      id: true,
      name: true,
      code: true,
      location: true,
      line1: true,
      city: true,
      state: true,
      postalCode: true,
      country: true,
      latitude: true,
      longitude: true,
      phone: true,
      isDefault: true,
    },
  },
  events: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.DeliveryInclude;

type DeliveryRow = Prisma.DeliveryGetPayload<{ include: typeof deliveryInclude }>;

/** List view: same shape, but only the latest timeline event per delivery. */
const deliveryListInclude = {
  ...deliveryInclude,
  events: { orderBy: { createdAt: 'desc' as const }, take: 1 },
} satisfies Prisma.DeliveryInclude;

type DeliveryListRow = Prisma.DeliveryGetPayload<{ include: typeof deliveryListInclude }>;

const partnerInclude = {
  user: { select: { id: true, name: true, email: true, phone: true, role: true, isActive: true } },
} satisfies Prisma.DeliveryPartnerInclude;

type PartnerRow = Prisma.DeliveryPartnerGetPayload<{ include: typeof partnerInclude }>;

const ALLOWED_TRANSITIONS: Record<DeliveryStatus, DeliveryStatus[]> = {
  UNASSIGNED: [DeliveryStatus.ASSIGNED, DeliveryStatus.CANCELLED],
  ASSIGNED: [DeliveryStatus.PICKED_UP, DeliveryStatus.IN_TRANSIT, DeliveryStatus.CANCELLED],
  PICKED_UP: [DeliveryStatus.IN_TRANSIT, DeliveryStatus.DELIVERED, DeliveryStatus.FAILED, DeliveryStatus.CANCELLED],
  IN_TRANSIT: [DeliveryStatus.DELIVERED, DeliveryStatus.FAILED],
  DELIVERED: [],
  FAILED: [],
  CANCELLED: [],
};

@Injectable()
export class DeliveriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly financeService: FinanceService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private deliveryCity(address: unknown): string {
    if (address && typeof address === 'object' && !Array.isArray(address)) {
      const city = (address as Record<string, unknown>).city;
      if (typeof city === 'string' && city.trim()) return city.trim();
    }
    return 'the customer';
  }

  private deliveryCopy(status: DeliveryStatus, orderNumber: string): { title: string; body: string } {
    switch (status) {
      case DeliveryStatus.ASSIGNED:
        return { title: `Delivery assigned · ${orderNumber}`, body: 'A courier has been assigned to your order.' };
      case DeliveryStatus.PICKED_UP:
        return { title: `Order picked up · ${orderNumber}`, body: 'Your parcel has been picked up and is on its way.' };
      case DeliveryStatus.IN_TRANSIT:
        return { title: `Out for delivery · ${orderNumber}`, body: 'Your parcel is out for delivery today.' };
      case DeliveryStatus.DELIVERED:
        return { title: `Order delivered · ${orderNumber}`, body: 'Your parcel has been delivered. Enjoy your new gear!' };
      case DeliveryStatus.FAILED:
        return { title: `Delivery failed · ${orderNumber}`, body: 'The courier could not complete delivery. Our team will follow up.' };
      case DeliveryStatus.CANCELLED:
        return { title: `Delivery cancelled · ${orderNumber}`, body: 'The delivery for this order was cancelled.' };
      default:
        return { title: `Delivery update · ${orderNumber}`, body: 'There is a new update on your delivery.' };
    }
  }

  private round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private serializePartner(row: PartnerRow) {
    return {
      id: row.id,
      userId: row.userId,
      available: row.available,
      phone: row.phone,
      vehicleType: row.vehicleType,
      zone: row.zone,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      user: row.user,
    };
  }

  private serializeDelivery(row: DeliveryRow | DeliveryListRow) {
    return {
      id: row.id,
      orderId: row.orderId,
      status: row.status,
      distanceKm: row.distanceKm !== null ? Number(row.distanceKm) : null,
      currency: row.order.currency,
      fee: Number(row.fee),
      notes: row.notes,
      assignedAt: row.assignedAt,
      pickedUpAt: row.pickedUpAt,
      deliveredAt: row.deliveredAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      partner: row.partner ? this.serializePartner(row.partner) : null,
      warehouse: row.warehouse
        ? {
            id: row.warehouse.id,
            name: row.warehouse.name,
            code: row.warehouse.code,
            location: row.warehouse.location,
            line1: row.warehouse.line1,
            city: row.warehouse.city,
            state: row.warehouse.state,
            postalCode: row.warehouse.postalCode,
            country: row.warehouse.country,
            latitude: row.warehouse.latitude !== null ? Number(row.warehouse.latitude) : null,
            longitude: row.warehouse.longitude !== null ? Number(row.warehouse.longitude) : null,
            phone: row.warehouse.phone,
            isDefault: row.warehouse.isDefault,
          }
        : null,
      events: row.events.map((event) => ({
        id: event.id,
        status: event.status,
        note: event.note,
        actorId: event.actorId,
        createdAt: event.createdAt,
      })),
      order: {
        id: row.order.id,
        orderNumber: row.order.orderNumber,
        status: row.order.status,
        paymentStatus: row.order.paymentStatus,
        totalAmount: Number(row.order.totalAmount),
        shippingAmount: Number(row.order.shippingAmount),
        notes: row.order.notes,
        createdAt: row.order.createdAt,
        shippingAddress: row.order.shippingAddress,
        customer: row.order.user,
        items: row.order.items.map((item) => ({
          id: item.id,
          name: item.name,
          sku: item.sku,
          quantity: item.quantity,
          imageUrl: item.imageUrl,
          variantName: item.variantName,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
          store: item.product?.shop
            ? {
                id: item.product.shop.id,
                name: item.product.shop.name,
                slug: item.product.shop.slug,
                logoUrl: item.product.shop.logoUrl ?? null,
              }
            : null,
        })),
        paymentMethod: row.order.payments[0]?.method ?? null,
      },
    };
  }

  private async getOne(id: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id }, include: deliveryInclude });
    if (!delivery) throw new NotFoundException('Delivery not found.');
    return this.serializeDelivery(delivery);
  }

  /** Full delivery detail (timeline, route info) for the "View more" panel. */
  async getDetail(id: string) {
    return this.getOne(id);
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.DeliveryWhereInput = {};
    if (query.status && Object.values(DeliveryStatus).includes(query.status as DeliveryStatus)) {
      where.status = query.status as DeliveryStatus;
    }
    if (query.partnerId) where.partnerId = query.partnerId;
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.order = {
        OR: [
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { user: { name: { contains: q, mode: 'insensitive' } } },
          { user: { email: { contains: q, mode: 'insensitive' } } },
          { user: { phone: { contains: q, mode: 'insensitive' } } },
          { items: { some: { product: { shop: { name: { contains: q, mode: 'insensitive' } } } } } },
        ],
      };
    }

    const summaryView = query.view === 'summary';
    const [total, rows, statusGroups, feeAgg] = await Promise.all([
      this.prisma.delivery.count({ where }),
      this.prisma.delivery.findMany({
        where,
        include: summaryView ? deliveryListInclude : deliveryInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.delivery.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.delivery.aggregate({ where: { order: { currency: 'LKR' } }, _sum: { fee: true } }),
    ]);

    const counts: Record<string, number> = {};
    for (const status of Object.values(DeliveryStatus)) counts[status] = 0;
    for (const group of statusGroups) counts[group.status] = group._count._all;

    return {
      items: rows.map((row) => this.serializeDelivery(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: {
          total: Object.values(counts).reduce((sum, count) => sum + count, 0),
          counts,
          totalFees: Number(feeAgg._sum.fee ?? 0),
        },
      },
    };
  }

  async availableOrders() {
    const orders = await this.prisma.order.findMany({
      where: {
        status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.DELIVERED] },
        delivery: { is: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 60,
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        items: { select: { name: true, quantity: true } },
        payments: { select: { method: true, status: true } },
      },
    });
    return orders.map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber, currency: order.currency,
      status: order.status,
      paymentStatus: order.paymentStatus,
      totalAmount: Number(order.totalAmount),
      createdAt: order.createdAt,
      shippingAddress: order.shippingAddress,
      customer: order.user,
      itemsCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
      itemNames: order.items.map((item) => item.name),
      paymentMethod: order.payments[0]?.method ?? null,
    }));
  }

  async calculateFee(distanceKm: number) {
    const rules = await this.prisma.deliveryFeeRule.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { minKm: 'asc' }],
    });
    const match = rules.find((rule) => distanceKm >= Number(rule.minKm) && distanceKm <= Number(rule.maxKm));
    return match ? Number(match.fee) : 0;
  }

  async create(dto: CreateDeliveryDto, actorId: string, req: ReqMeta) {
    const order = await this.prisma.order.findUnique({ where: { id: dto.orderId }, include: { delivery: true } });
    if (!order) throw new NotFoundException('Order not found.');
    if (order.delivery) throw new ConflictException('This order already has a delivery.');
    if (([OrderStatus.CANCELLED, OrderStatus.REFUNDED] as OrderStatus[]).includes(order.status)) {
      throw new BadRequestException('Cannot create a delivery for a cancelled or refunded order.');
    }

    const fee = dto.fee ?? await this.calculateFee(dto.distanceKm);
    const delivery = await this.prisma.$transaction(async tx => {
      await this.lockQueue(tx);
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
      if (['DELIVERED', 'CANCELLED', 'REFUNDED'].includes(current.status)) throw new BadRequestException('Order already closed.');
      const warehouseId = await this.resolveWarehouseId(tx, order.id, dto.warehouseId);
      return this.createAssignment(tx, actorId, order.id, fee, dto.distanceKm, dto.partnerId, dto.notes, warehouseId);
    });

    await this.audit.log({ userId: actorId, action: 'DELIVERY_CREATED', entity: 'Delivery', entityId: delivery.id,
      description: `Created delivery for order ${order.orderNumber} (fee ${order.currency} ${fee}, ${dto.distanceKm} km)`,
      ...requestMeta(req),
    });
    const serialized = await this.getOne(delivery.id);
    this.notifyDeliveryCreated(serialized);
    return serialized;
  }

  private notifyDeliveryCreated(serialized: ReturnType<DeliveriesService['serializeDelivery']>) {
    const orderId = serialized.order.id;
    const orderNumber = serialized.order.orderNumber;
    const link = `/account/orders/${orderId}`;
    if (serialized.partner?.userId) {
      void this.notifications?.push({
        userIds: serialized.partner.userId,
        type: 'DELIVERY',
        title: `New delivery assigned · ${orderNumber}`,
        body: `Pick up from ${serialized.warehouse?.name ?? 'the warehouse'} and deliver to ${this.deliveryCity(serialized.order.shippingAddress)}.`,
        link: '/delivery',
        data: { deliveryId: serialized.id, orderId, orderNumber },
      });
    }
    void this.notifications?.push({
      userIds: serialized.order.customer.id,
      type: 'DELIVERY',
      title: `Delivery scheduled · ${orderNumber}`,
      body: serialized.partner
        ? `${serialized.partner.user?.name ?? 'A courier'} will deliver your order.`
        : 'Your order is waiting for a courier to pick it up.',
      link,
      data: { deliveryId: serialized.id, orderId, orderNumber },
    });
  }

  /**
   * Admin order-detail helper: assigns (or clears) the delivery partner for an
   * order. Creates the delivery automatically (base fee + default warehouse)
   * when the order does not have one yet.
   */
  async assignCourierToOrder(orderId: string, dto: AssignDeliveryDto, actorId: string, req: ReqMeta) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { delivery: { select: { id: true } } },
    });
    if (!order) throw new NotFoundException('Order not found.');
    if (order.delivery) {
      return this.assign(order.delivery.id, dto, actorId, req);
    }
    if (([OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.DELIVERED] as OrderStatus[]).includes(order.status)) {
      throw new BadRequestException('This order is closed and cannot be dispatched.');
    }
    if (dto.partnerId === null) {
      throw new BadRequestException('Choose a delivery partner to create the delivery.');
    }
    const base = await this.prisma.deliveryFeeRule.findFirst({
      where: { isActive: true, minKm: 0 },
      orderBy: [{ sortOrder: 'asc' }, { maxKm: 'asc' }, { id: 'asc' }],
    });
    const fee = base ? Number(base.fee) : 0;
    const delivery = await this.prisma.$transaction(async (tx) => {
      await this.lockQueue(tx);
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId}::uuid FOR UPDATE`;
      const current = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { delivery: { select: { id: true } } } });
      if (current.delivery) return tx.delivery.findUniqueOrThrow({ where: { id: current.delivery.id } });
      if (([OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.DELIVERED] as OrderStatus[]).includes(current.status)) {
        throw new BadRequestException('This order is closed and cannot be dispatched.');
      }
      const warehouseId = await this.resolveWarehouseId(tx, orderId);
      return this.createAssignment(tx, actorId, orderId, fee, null, dto.partnerId ?? undefined, undefined, warehouseId);
    });
    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_CREATED',
      entity: 'Delivery',
      entityId: delivery.id,
      description: `Created delivery for order ${order.orderNumber} (base fee ${fee})`,
      ...requestMeta(req),
    });
    const serialized = await this.getOne(delivery.id);
    this.notifyDeliveryCreated(serialized);
    return serialized;
  }

  // Orders without a measured distance use the configured local base fee.
  async dispatchShippedOrder(tx: Prisma.TransactionClient, orderId: string, actorId: string) {
    await this.lockQueue(tx);
    if (await tx.delivery.findUnique({ where: { orderId } })) return;
    const base = await tx.deliveryFeeRule.findFirst({ where: { isActive: true, minKm: 0 },
      orderBy: [{ sortOrder: 'asc' }, { maxKm: 'asc' }, { id: 'asc' }] });
    if (base) {
      const warehouseId = await this.resolveWarehouseId(tx, orderId);
      await this.createAssignment(tx, actorId, orderId, Number(base.fee), null, undefined, undefined, warehouseId);
    }
  }

  private async resolveWarehouseId(
    tx: Prisma.TransactionClient,
    orderId: string,
    requestedWarehouseId?: string,
  ): Promise<string | null> {
    if (requestedWarehouseId) {
      const requested = await tx.warehouse.findUnique({ where: { id: requestedWarehouseId } });
      if (!requested) throw new BadRequestException('Selected pickup warehouse does not exist.');
      return requested.id;
    }
    const items = await tx.orderItem.findMany({
      where: { orderId, warehouseId: { not: null } },
      select: { warehouseId: true },
    });
    const ids = Array.from(new Set(items.map((item) => item.warehouseId).filter((value): value is string => Boolean(value))));
    if (ids.length > 0) {
      const warehouses = await tx.warehouse.findMany({ where: { id: { in: ids } } });
      const picked = warehouses.find((warehouse) => warehouse.isDefault) ?? warehouses[0];
      if (picked) return picked.id;
    }
    const fallback =
      (await tx.warehouse.findFirst({ where: { isActive: true, isDefault: true } })) ??
      (await tx.warehouse.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' } })) ??
      (await tx.warehouse.findFirst({ orderBy: { createdAt: 'asc' } }));
    return fallback?.id ?? null;
  }

  private async createAssignment(tx: Prisma.TransactionClient, actorId: string, orderId: string,
    fee: number, distanceKm: number | null, partnerId?: string, notes?: string, warehouseId?: string | null) {
    const partner = await this.nextPartner(tx, { selected: partnerId });
    const status = partner ? DeliveryStatus.ASSIGNED : DeliveryStatus.UNASSIGNED;
    return tx.delivery.create({ data: {
      orderId, partnerId: partner?.id, warehouseId: warehouseId ?? null, status, fee, distanceKm,
      notes: notes?.trim() || null, assignedAt: partner ? new Date() : null,
      events: { create: { status, note: partner ? 'Assigned to ' + partner.user.name : 'Waiting for an available courier', actorId } },
    } });
  }

  private async lockQueue(tx: Prisma.TransactionClient) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(82644302)`;
  }

  private async nextPartner(tx: Prisma.TransactionClient, options: { selected?: string | null; exclude?: string }) {
    const partner = await tx.deliveryPartner.findFirst({
      where: { id: options.selected ?? (options.exclude ? { not: options.exclude } : undefined),
        isActive: true, available: true, user: { isActive: true } },
      orderBy: [{ lastTurn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }], include: partnerInclude,
    });
    if (options.selected && !partner) throw new BadRequestException('Selected courier is unavailable.');
    if (partner) await tx.$executeRaw`UPDATE "DeliveryPartner" SET "lastTurn" = nextval('delivery_rotation_turn') WHERE id = ${partner.id}::uuid`;
    return partner;
  }

  private async changeAssignment(tx: Prisma.TransactionClient, delivery: { id: string; status: DeliveryStatus; partnerId: string | null },
    partner: PartnerRow | null, actorId: string, note: string) {
    const status = partner ? DeliveryStatus.ASSIGNED : DeliveryStatus.UNASSIGNED;
    const changed = await tx.delivery.updateMany({
      where: { id: delivery.id, status: delivery.status, partnerId: delivery.partnerId },
      data: { partnerId: partner?.id ?? null, status, assignedAt: partner ? new Date() : null },
    });
    if (!changed.count) throw new ConflictException('Assignment changed. Refresh your deliveries.');
    await tx.deliveryEvent.create({ data: { deliveryId: delivery.id, status, actorId, note } });
  }

  async assign(id: string, dto: AssignDeliveryDto, actorId: string, req: ReqMeta) {
    await this.prisma.$transaction(async tx => {
      await this.lockQueue(tx);
      const delivery = await tx.delivery.findUniqueOrThrow({ where: { id } });
      if (['DELIVERED', 'CANCELLED'].includes(delivery.status)) throw new BadRequestException('Delivery is closed.');
      const partner = dto.partnerId ? await this.nextPartner(tx, { selected: dto.partnerId }) : null;
      await this.changeAssignment(tx, delivery, partner, actorId, partner ? 'Assigned to ' + partner.user.name : 'Unassigned');
    });
    await this.audit.log({ userId: actorId, action: 'DELIVERY_REASSIGNED', entity: 'Delivery', entityId: id,
      description: 'Updated delivery assignment', ...requestMeta(req) });
    const serialized = await this.getOne(id);
    const orderNumber = serialized.order.orderNumber;
    const link = `/account/orders/${serialized.order.id}`;
    if (serialized.partner?.userId) {
      void this.notifications?.push({
        userIds: serialized.partner.userId,
        type: 'DELIVERY',
        title: `New delivery assigned · ${orderNumber}`,
        body: `Deliver to ${serialized.order.customer.name} · ${this.deliveryCity(serialized.order.shippingAddress)}.`,
        link: '/delivery',
        data: { deliveryId: id, orderId: serialized.order.id, orderNumber },
      });
    }
    void this.notifications?.push({
      userIds: serialized.order.customer.id,
      type: 'DELIVERY',
      title: serialized.partner ? `Delivery assigned · ${orderNumber}` : `Delivery update · ${orderNumber}`,
      body: serialized.partner
        ? `${serialized.partner.user?.name ?? 'A courier'} will deliver your order.`
        : 'Your order is waiting for a courier to pick it up.',
      link,
      data: { deliveryId: id, orderId: serialized.order.id, orderNumber },
    });
    return serialized;
  }

  private async ensureMemberPartner(
    tx: Prisma.TransactionClient,
    userId: string,
    options: { available?: boolean } = {},
  ): Promise<PartnerRow> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      include: { deliveryPartner: true },
    });
    if (!user || !user.isActive) throw new ForbiddenException('An active member account is required for deliveries.');
    const hasDeliveryRole = user.role === Role.DELIVERY || user.roles.includes(Role.DELIVERY);
    const accessGranted = hasDeliveryRole || Boolean(user.deliveryPartner?.isActive);
    if (!accessGranted) {
      throw new ForbiddenException('Delivery access is not enabled for your account. Ask an administrator to grant delivery access.');
    }
    if (user.deliveryPartner) {
      if (!user.deliveryPartner.isActive && !hasDeliveryRole) {
        throw new ForbiddenException('Delivery access is not enabled for your account.');
      }
      if (options.available !== undefined && user.deliveryPartner.available !== options.available) {
        return tx.deliveryPartner.update({
          where: { id: user.deliveryPartner.id },
          data: { available: options.available },
          include: partnerInclude,
        });
      }
      return tx.deliveryPartner.findUniqueOrThrow({ where: { id: user.deliveryPartner.id }, include: partnerInclude });
    }
    return tx.deliveryPartner.create({
      data: {
        userId,
        phone: user.phone,
        vehicleType: 'Motorcycle',
        available: options.available ?? true,
        isActive: true,
      },
      include: partnerInclude,
    });
  }

  async listMembers(currentUserId: string) {
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        id: { not: currentUserId },
        OR: [
          { role: Role.DELIVERY },
          { roles: { has: Role.DELIVERY } },
          { deliveryPartner: { is: { isActive: true } } },
        ],
      },
      orderBy: [{ name: 'asc' }],
      take: 200,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        deliveryPartner: { select: { id: true, available: true, isActive: true, vehicleType: true, zone: true } },
      },
    });
    return users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      partnerId: user.deliveryPartner?.id ?? null,
      isDeliveryPartner: Boolean(user.deliveryPartner?.isActive),
      available: Boolean(user.deliveryPartner?.isActive && user.deliveryPartner?.available),
      vehicleType: user.deliveryPartner?.vehicleType ?? null,
      zone: user.deliveryPartner?.zone ?? null,
    }));
  }

  async forward(id: string, userId: string, dto?: { userId?: string; toQueue?: boolean; note?: string }) {
    const partner = await this.prisma.$transaction(async tx => {
      await this.lockQueue(tx);
      const delivery = await tx.delivery.findFirst({ where: { id, status: 'ASSIGNED', partner: { userId } } });
      if (!delivery) throw new BadRequestException('Only your assigned deliveries can be forwarded before pickup.');
      if (dto?.userId) {
        if (dto.userId === userId) throw new BadRequestException('Choose another member to forward this delivery to.');
        const target = await tx.user.findUnique({ where: { id: dto.userId }, select: { name: true } });
        if (!target) throw new BadRequestException('Selected member does not exist.');
        const targetPartner = await this.ensureMemberPartner(tx, dto.userId);
        const note = dto.note?.trim().slice(0, 500) || `Forwarded to ${target.name}`;
        await this.changeAssignment(tx, delivery, targetPartner, userId, note);
        return targetPartner;
      }
      if (dto?.toQueue) {
        await this.changeAssignment(tx, delivery, null, userId, dto.note?.trim().slice(0, 500) || 'Forwarded to the waiting queue');
        return null;
      }
      // Legacy behaviour: hand the parcel to the next available member in rotation.
      const next = await this.nextPartner(tx, { exclude: delivery.partnerId! });
      await this.changeAssignment(tx, delivery, next, userId, next ? 'Forwarded to ' + next.user.name : 'Returned to waiting queue');
      return next;
    });
    if (partner) {
      const row = await this.prisma.delivery.findUnique({ where: { id }, include: deliveryInclude }).catch(() => null);
      const orderNumber = row?.order.orderNumber ?? 'Delivery';
      void this.notifications?.push({
        userIds: partner.userId,
        type: 'DELIVERY',
        title: `Delivery forwarded to you · ${orderNumber}`,
        body: `${dto?.note?.trim() || 'A member forwarded a delivery to you.'} Deliver to ${row?.order.user.name ?? 'the customer'}.`,
        link: '/delivery',
        data: { deliveryId: id, orderId: row?.orderId, orderNumber },
      });
    }
    return { forwarded: true, partner: partner ? this.serializePartner(partner) : null };
  }

  async availability(userId: string, available: boolean) {
    await this.prisma.$transaction(async (tx) => {
      await this.ensureMemberPartner(tx, userId, { available });
    });
    return { available };
  }

  async claim(userId: string) {
    await this.prisma.$transaction(async tx => {
      await this.lockQueue(tx);
      const self = await this.ensureMemberPartner(tx, userId);
      if (!self.isActive || !self.available) throw new ForbiddenException('Go available to pick up a waiting order.');
      const delivery = await tx.delivery.findFirst({ where: { status: 'UNASSIGNED', partnerId: null,
        order: { status: { notIn: ['CANCELLED', 'REFUNDED', 'DELIVERED'] } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      if (!delivery) throw new BadRequestException('No deliveries are waiting.');
      const partner = await this.nextPartner(tx, { selected: self.id });
      await this.changeAssignment(tx, delivery, partner, userId, 'Picked from waiting queue');
    });
    return { claimed: true };
  }

  async updateStatus(
    id: string,
    dto: UpdateDeliveryStatusDto,
    actorId: string,
    req: ReqMeta,
    options: { requirePartnerUserId?: string } = {},
  ) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id }, include: deliveryInclude });
    if (!delivery) throw new NotFoundException('Delivery not found.');

    if (options.requirePartnerUserId) {
      if (!delivery.partner || delivery.partner.userId !== options.requirePartnerUserId) {
        throw new ForbiddenException('This delivery is not assigned to you.');
      }
    }

    if (delivery.status === dto.status) return this.serializeDelivery(delivery);
    const allowed = ALLOWED_TRANSITIONS[delivery.status] ?? [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(`Cannot change delivery status from ${delivery.status} to ${dto.status}.`);
    }
    if (options.requirePartnerUserId && dto.status === DeliveryStatus.CANCELLED) {
      throw new ForbiddenException('Only an administrator can cancel a delivery.');
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.delivery.updateMany({ where: { id, status: delivery.status, partnerId: delivery.partnerId,
        ...(options.requirePartnerUserId ? { partner: { userId: actorId, isActive: true } } : {}) },
        data: { status: dto.status, pickedUpAt: dto.status === 'PICKED_UP' ? now : undefined, deliveredAt: dto.status === 'DELIVERED' ? now : undefined } });
      if (!changed.count) throw new ConflictException('Assignment changed. Refresh your deliveries.');
      await tx.deliveryEvent.create({ data: { deliveryId: id, status: dto.status, note: dto.note?.trim() || null, actorId } });
      if (dto.status === DeliveryStatus.DELIVERED) {
        const orderChanged = await tx.order.updateMany({
          where: { id: delivery.orderId, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
          data: { status: OrderStatus.DELIVERED, deliveredAt: now },
        });
        if (!orderChanged.count) throw new BadRequestException('This order is cancelled or refunded.');
        const codPaid = await tx.payment.updateMany({
          where: { orderId: delivery.orderId, method: PaymentMethod.COD, status: PaymentStatus.PENDING },
          data: { status: PaymentStatus.PAID, paidAt: now },
        });
        if (codPaid.count > 0) {
          await tx.order.update({
            where: { id: delivery.orderId },
            data: { paymentStatus: PaymentStatus.PAID },
          });
        }
      }
    });

    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_STATUS_UPDATED',
      entity: 'Delivery',
      entityId: id,
      description: `Delivery for ${delivery.order.orderNumber} marked ${dto.status}`,
      ...requestMeta(req),
    });
    const copy = this.deliveryCopy(dto.status, delivery.order.orderNumber);
    const note = dto.note?.trim().slice(0, 500);
    void this.notifications?.push({
      userIds: delivery.order.user.id,
      type: 'DELIVERY',
      title: copy.title,
      body: note ? `${note} ${copy.body}` : copy.body,
      link: `/account/orders/${delivery.orderId}`,
      data: { deliveryId: id, orderId: delivery.orderId, orderNumber: delivery.order.orderNumber, status: dto.status },
    });
    if (dto.status === DeliveryStatus.DELIVERED) {
      // Follow-up prompt: the parcel arrived, invite the buyer to review it.
      const names = delivery.order.items.map((item) => item.name).filter(Boolean);
      const summary =
        names.length === 0
          ? 'your delivered products'
          : names.length === 1
            ? names[0]
            : `${names[0]} and ${names.length - 1} more item${names.length - 1 === 1 ? '' : 's'}`;
      void this.notifications?.push({
        userIds: delivery.order.user.id,
        type: 'REVIEW',
        title: 'How was your order?',
        body: `Rate ${summary} from ${delivery.order.orderNumber} — it takes a minute and helps other shoppers.`,
        link: `/account/orders/${delivery.orderId}`,
        imageUrl: delivery.order.items[0]?.imageUrl ?? null,
        data: {
          deliveryId: id,
          orderId: delivery.orderId,
          orderNumber: delivery.order.orderNumber,
          prompt: 'REVIEW',
        },
      });
    }
    if (delivery.partner?.userId && delivery.partner.userId !== actorId) {
      void this.notifications?.push({
        userIds: delivery.partner.userId,
        type: 'DELIVERY',
        title: `Delivery ${dto.status.toLowerCase().replace(/_/g, ' ')} · ${delivery.order.orderNumber}`,
        body: `An administrator updated the delivery status${note ? `: ${note}` : '.'}`,
        link: '/delivery',
        data: { deliveryId: id, orderId: delivery.orderId, orderNumber: delivery.order.orderNumber, status: dto.status },
      });
    }
    return this.getOne(id);
  }

  async listPartners() {
    const rows = await this.prisma.deliveryPartner.findMany({ include: partnerInclude, orderBy: { createdAt: 'desc' } });
    return rows.map((row) => this.serializePartner(row));
  }

  /**
   * Delivery-access couriers for the admin "assign delivery person" search.
   * Only active members whose delivery access is enabled by an administrator
   * (or whose primary role is DELIVERY) are returned, filtered by the query.
   */
  async searchCouriers(query: Record<string, string | undefined>) {
    const q = (query.search || '').trim().slice(0, 80);
    const rows = await this.prisma.deliveryPartner.findMany({
      where: {
        isActive: true,
        user: {
          isActive: true,
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: 'insensitive' as const } },
                  { email: { contains: q, mode: 'insensitive' as const } },
                  { phone: { contains: q, mode: 'insensitive' as const } },
                  { deliveryPartner: { is: { zone: { contains: q, mode: 'insensitive' as const } } } },
                  { deliveryPartner: { is: { vehicleType: { contains: q, mode: 'insensitive' as const } } } },
                ],
              }
            : {}),
        },
      },
      include: partnerInclude,
      orderBy: [{ available: 'desc' }, { createdAt: 'asc' }],
      take: 50,
    });
    // Delivery-role members whose courier profile is missing or was never activated are not assignable.
    return rows
      .filter((row) => row.user.isActive && row.isActive)
      .map((row) => this.serializePartner(row));
  }

  async createPartner(dto: CreateDeliveryPartnerDto, actorId: string, req: ReqMeta) {
    const user = await this.prisma.user.findUnique({ where: { id: dto.userId } });
    if (!user) throw new NotFoundException('User not found.');
    const existing = await this.prisma.deliveryPartner.findUnique({ where: { userId: dto.userId } });
    if (existing?.isActive) throw new ConflictException('This user already has delivery access.');

    // Granting delivery access: activate the courier profile (creating it when
    // the member never had one) and remember the admin's vehicle/zone details.
    const partner = await this.prisma.$transaction(async (tx) => {
      const details = {
        phone: dto.phone?.trim() || user.phone || null,
        vehicleType: dto.vehicleType?.trim() || 'Motorcycle',
        zone: dto.zone?.trim() || null,
        isActive: true,
      };
      // Keep the member's primary role unchanged (a buyer stays a buyer);
      // delivery access is the active courier profile, which adds the
      // DELIVERY capability on the next request.
      return existing
        ? tx.deliveryPartner.update({ where: { id: existing.id }, data: details, include: partnerInclude })
        : tx.deliveryPartner.create({ data: { userId: dto.userId, ...details }, include: partnerInclude });
    });

    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_PARTNER_ADDED',
      entity: 'DeliveryPartner',
      entityId: partner.id,
      description: `Granted delivery access to ${user.email}`,
      ...requestMeta(req),
    });
    return this.serializePartner(partner);
  }

  async updatePartner(id: string, dto: UpdateDeliveryPartnerDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.deliveryPartner.findUnique({ where: { id }, include: partnerInclude });
    if (!existing) throw new NotFoundException('Delivery partner not found.');
    const updated = await this.prisma.deliveryPartner.update({
      where: { id },
      data: {
        phone: dto.phone !== undefined ? dto.phone.trim() || null : undefined,
        vehicleType: dto.vehicleType !== undefined ? dto.vehicleType.trim() || 'Motorcycle' : undefined,
        zone: dto.zone !== undefined ? dto.zone.trim() || null : undefined,
        isActive: dto.isActive,
      },
      include: partnerInclude,
    });
    await this.audit.log({
      userId: actorId,
      action: dto.isActive !== undefined ? (dto.isActive ? 'DELIVERY_ACCESS_GRANTED' : 'DELIVERY_ACCESS_REVOKED') : 'DELIVERY_PARTNER_UPDATED',
      entity: 'DeliveryPartner',
      entityId: id,
      description: dto.isActive === false
        ? `Revoked delivery access for ${updated.user.email}`
        : dto.isActive === true
          ? `Granted delivery access to ${updated.user.email}`
          : `Updated delivery partner ${updated.user.email}`,
      ...requestMeta(req),
    });
    if (dto.isActive !== undefined && dto.isActive !== existing.isActive) {
      void this.notifications?.push({
        userIds: updated.userId,
        type: 'ACCOUNT',
        title: dto.isActive ? 'Delivery access enabled' : 'Delivery access removed',
        body: dto.isActive
          ? 'An administrator gave you delivery access. Open My deliveries to start accepting parcels.'
          : 'Your delivery access was turned off by an administrator.',
        link: dto.isActive ? '/delivery' : '/account',
        data: { deliveryAccess: dto.isActive },
      });
    }
    return this.serializePartner(updated);
  }

  async listFeeRules() {
    const rows = await this.prisma.deliveryFeeRule.findMany({ orderBy: [{ sortOrder: 'asc' }, { minKm: 'asc' }] });
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      minKm: Number(row.minKm),
      maxKm: Number(row.maxKm),
      fee: Number(row.fee),
      isActive: row.isActive,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async createFeeRule(dto: CreateFeeRuleDto, actorId: string, req: ReqMeta) {
    if (dto.maxKm < dto.minKm) throw new BadRequestException('Maximum distance must be greater than or equal to minimum distance.');
    const row = await this.prisma.deliveryFeeRule.create({
      data: {
        label: dto.label.trim().slice(0, 60),
        minKm: dto.minKm,
        maxKm: dto.maxKm,
        fee: this.round2(dto.fee),
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_FEE_RULE_CREATED',
      entity: 'DeliveryFeeRule',
      entityId: row.id,
      description: `Created delivery fee rule "${row.label}"`,
      ...requestMeta(req),
    });
    return this.listFeeRules();
  }

  async updateFeeRule(id: string, dto: UpdateFeeRuleDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.deliveryFeeRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Delivery fee rule not found.');
    const nextMin = dto.minKm ?? Number(existing.minKm);
    const nextMax = dto.maxKm ?? Number(existing.maxKm);
    if (nextMax < nextMin) throw new BadRequestException('Maximum distance must be greater than or equal to minimum distance.');
    await this.prisma.deliveryFeeRule.update({
      where: { id },
      data: {
        label: dto.label !== undefined ? dto.label.trim().slice(0, 60) : undefined,
        minKm: dto.minKm,
        maxKm: dto.maxKm,
        fee: dto.fee !== undefined ? this.round2(dto.fee) : undefined,
        isActive: dto.isActive,
        sortOrder: dto.sortOrder,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_FEE_RULE_UPDATED',
      entity: 'DeliveryFeeRule',
      entityId: id,
      description: `Updated delivery fee rule "${existing.label}"`,
      ...requestMeta(req),
    });
    return this.listFeeRules();
  }

  async deleteFeeRule(id: string, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.deliveryFeeRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Delivery fee rule not found.');
    await this.prisma.deliveryFeeRule.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'DELIVERY_FEE_RULE_DELETED',
      entity: 'DeliveryFeeRule',
      entityId: id,
      description: `Deleted delivery fee rule "${existing.label}"`,
      ...requestMeta(req),
    });
    return this.listFeeRules();
  }

  async partnerAssignments(userId: string, status?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isActive: true, role: true, roles: true, name: true, deliveryPartner: true },
    });
    if (!user?.isActive) return { partner: null, assignments: [], claims: [], deliveryAccess: { enabled: false, reason: 'inactive' } };
    const partner = user.deliveryPartner;
    const enabled =
      user.role === Role.DELIVERY ||
      user.roles.includes(Role.DELIVERY) ||
      Boolean(partner?.isActive);
    if (!partner || !enabled) {
      return {
        partner: null,
        assignments: [],
        claims: [],
        deliveryAccess: {
          enabled: false,
          reason: partner ? 'revoked' : 'not_granted',
        },
      };
    }
    if (!partner.isActive) {
      // A DELIVERY-role account whose courier profile was disabled by an admin.
      return { partner: null, assignments: [], claims: [], deliveryAccess: { enabled: false, reason: 'revoked' } };
    }
    const where: Prisma.DeliveryWhereInput = { partnerId: partner.id };
    if (status && Object.values(DeliveryStatus).includes(status as DeliveryStatus)) {
      where.status = status as DeliveryStatus;
    }
    const rows = await this.prisma.delivery.findMany({
      where,
      include: deliveryInclude,
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
    const [earnings, pendingClaim, claims] = await Promise.all([
      this.financeService.earnings(this.prisma, userId),
      this.prisma.earningsClaim.findFirst({ where: { userId, status: 'PENDING' }, orderBy: { createdAt: 'desc' } }),
      this.prisma.earningsClaim.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 25 }),
    ]);
    return {
      partner: {
        id: partner.id,
        phone: partner.phone,
        vehicleType: partner.vehicleType,
        zone: partner.zone,
        available: partner.available,
        earned: earnings.deliveryEarned,
        walletBalance: earnings.deliveryAvailable,
        pendingClaim: pendingClaim ? this.serializeClaim(pendingClaim) : null,
        isActive: partner.isActive,
      },
      assignments: rows.map((row) => this.serializeDelivery(row)),
      claims: claims.map((claim) => this.serializeClaim(claim)),
      deliveryAccess: { enabled: true, reason: null },
    };
  }

  private serializeClaim(row: {
    id: string; userId: string; source: string; amount: Prisma.Decimal; note: string | null; status: string;
    reviewedBy: string | null; reviewedAt: Date | null; reviewNote: string | null; createdAt: Date;
  }) {
    return {
      id: row.id,
      userId: row.userId,
      source: row.source,
      amount: Number(row.amount),
      note: row.note,
      status: row.status,
      reviewedBy: row.reviewedBy,
      reviewedAt: row.reviewedAt,
      reviewNote: row.reviewNote,
      createdAt: row.createdAt,
    };
  }

  async listClaims(userId: string) {
    const rows = await this.prisma.earningsClaim.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((row) => this.serializeClaim(row));
  }

  async requestClaim(userId: string, dto: CreateEarningsClaimDto, req: ReqMeta) {
    const partner = await this.prisma.deliveryPartner.findUnique({ where: { userId } });
    if (!partner || !partner.isActive) throw new ForbiddenException('An active courier profile is required.');
    const amount = new Prisma.Decimal(dto.amount);
    const claim = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      const pending = await tx.earningsClaim.findFirst({ where: { userId, status: 'PENDING' } });
      if (pending) throw new BadRequestException('You already have a pending claim. Wait for the admin to review it.');
      const earnings = await this.financeService.earnings(tx, userId);
      if (amount.gt(earnings.deliveryAvailable)) {
        throw new BadRequestException('Amount exceeds your available delivery wallet.');
      }
      return tx.earningsClaim.create({
        data: { userId, source: 'DELIVERY', amount, note: dto.note?.trim().slice(0, 500) || null },
      });
    });
    await this.audit.log({
      userId,
      action: 'DELIVERY_CLAIM_REQUESTED',
      entity: 'EarningsClaim',
      entityId: claim.id,
      description: `Requested delivery wallet claim of LKR ${amount}`,
      ...requestMeta(req),
    });
    void this.notifications?.notifyFinance({
      type: 'FINANCE',
      title: 'Delivery wallet claim requested',
      body: `A member requested a payout of Rs ${Number(claim.amount).toLocaleString('en-LK', { minimumFractionDigits: 2 })} from their delivery wallet.`,
      link: '/admin/finance?section=claims',
      data: { claimId: claim.id, amount: Number(amount), source: 'DELIVERY' },
    });
    return this.serializeClaim(claim);
  }
}
