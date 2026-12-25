import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  OrderStatus,
  PaymentStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import bcrypt from 'bcrypt';
import { sanitizeText, parsePagination } from '../common/utils/helpers';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { orderInclude, serializeOrder } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { sanitizeUser } from '../auth/auth.service';
import { isMainAdminAccount, userCapabilities } from '../common/utils/privileges';
import { CreateAdminUserDto, EmailTestDto, UpdateAdminUserDto, UpdateCustomerDto } from './dto/admin.dto';

const INVESTOR_MANAGED_MESSAGE =
  'Investor profiles, profit shares and capital are managed in Finance by the finance manager and main admin.';

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async dashboard() {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const start14 = new Date(now.getTime() - 13 * 86_400_000);
    start14.setUTCHours(0, 0, 0, 0);
    const validOrder = { currency: 'LKR', status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] } };

    const [
      revenueAgg,
      totalOrders,
      ordersToday,
      pendingOrders,
      customersCount,
      newCustomersThisMonth,
      pendingReviews,
      statusGroups,
      recentOrders,
      inventoryRows,
      salesRows,
      topProducts,
      shopsCount,
      activeShopsCount,
      sellersCount,
    ] = await Promise.all([
      this.prisma.order.aggregate({ where: validOrder, _sum: { totalAmount: true }, _avg: { totalAmount: true }, _count: { _all: true } }),
      this.prisma.order.count(),
      this.prisma.order.count({ where: { createdAt: { gte: startOfToday } } }),
      this.prisma.order.count({ where: { status: OrderStatus.PENDING } }),
      this.prisma.user.count({ where: { role: Role.CUSTOMER } }),
      this.prisma.user.count({ where: { role: Role.CUSTOMER, createdAt: { gte: startOfMonth } } }),
      this.prisma.review.count({ where: { isApproved: false } }),
      this.prisma.order.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.order.findMany({ orderBy: { createdAt: 'desc' }, take: 8, include: orderInclude }),
      this.prisma.inventory.findMany({
        where: {
          product: { deletedAt: null },
          // Ignore base rows of products that are stocked per active variant.
          OR: [{ variantId: { not: null } }, { product: { variants: { none: { isActive: true } } } }],
        },
        include: {
          product: { select: { id: true, name: true, sku: true, images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 } } },
          variant: { select: { id: true, name: true, sku: true } },
        },
        orderBy: { quantity: 'asc' },
        take: 500,
      }),
      this.prisma.$queryRaw<{ day: string; revenue: number; orders: number }[]>(Prisma.sql`
        SELECT TO_CHAR("createdAt", 'YYYY-MM-DD') AS day,
               COALESCE(SUM("totalAmount"), 0)::float AS revenue,
               COUNT(*)::int AS orders
        FROM "Order"
        WHERE currency='LKR' AND "status" NOT IN ('CANCELLED', 'REFUNDED')
          AND "createdAt" >= ${start14}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
      this.prisma.$queryRaw<{ id: string; name: string; unitsSold: number; revenue: number }[]>(Prisma.sql`
        SELECT oi."productId" AS id,
               MAX(oi.name) AS name,
               SUM(oi.quantity)::int AS "unitsSold",
               SUM(oi."totalPrice")::float AS revenue
        FROM "OrderItem" oi
        JOIN "Order" o ON o.id = oi."orderId"
        WHERE o.currency='LKR' AND o."status" NOT IN ('CANCELLED', 'REFUNDED')
          AND oi."productId" IS NOT NULL
        GROUP BY oi."productId"
        ORDER BY revenue DESC
        LIMIT 5
      `),
      this.prisma.shop.count(),
      this.prisma.shop.count({ where: { status: 'ACTIVE' } }),
      this.prisma.user.count({ where: { role: Role.SELLER } }),
    ]);

    const salesMap = new Map(salesRows.map((row) => [row.day, row]));
    const salesTrend: { date: string; label: string; revenue: number; orders: number }[] = [];
    for (let i = 13; i >= 0; i -= 1) {
      const date = new Date(now.getTime() - i * 86_400_000);
      const key = date.toISOString().slice(0, 10);
      const row = salesMap.get(key);
      salesTrend.push({
        date: key,
        label: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
        revenue: Number(row?.revenue ?? 0),
        orders: Number(row?.orders ?? 0),
      });
    }

    const lowStockBySku = new Map<string, {
      id: string; productId: string; name: string; sku: string; variantName: string | null;
      imageUrl: string | null; quantity: number; lowStockThreshold: number;
    }>();
    for (const row of inventoryRows) {
      const key = `${row.productId}:${row.variantId ?? 'base'}`;
      const existing = lowStockBySku.get(key);
      if (existing) {
        existing.quantity += row.quantity;
        existing.lowStockThreshold = Math.min(existing.lowStockThreshold, row.lowStockThreshold);
      } else {
        lowStockBySku.set(key, {
          id: row.id,
          productId: row.productId,
          name: row.product.name,
          sku: row.variant?.sku ?? row.product.sku,
          variantName: row.variant?.name ?? null,
          imageUrl: row.product.images[0]?.url ?? null,
          quantity: row.quantity,
          lowStockThreshold: row.lowStockThreshold,
        });
      }
    }
    const lowStockAll = Array.from(lowStockBySku.values())
      .filter((item) => item.quantity <= item.lowStockThreshold)
      .sort((a, b) => a.quantity - b.quantity);
    const lowStock = lowStockAll.slice(0, 8);

    const revenue = Number(revenueAgg._sum.totalAmount ?? 0);
    const validOrderCount = revenueAgg._count._all;

    return {
      summary: {
        revenue,
        averageOrderValue: Number(revenueAgg._avg.totalAmount ?? 0),
        totalOrders,
        validOrders: validOrderCount,
        ordersToday,
        pendingOrders,
        customersCount,
        newCustomersThisMonth,
        pendingReviews,
        lowStockCount: lowStockAll.length,
        shopsCount,
        activeShopsCount,
        sellersCount,
      },
      salesTrend,
      statusBreakdown: statusGroups.map((group) => ({ status: group.status, count: group._count._all })),
      topProducts: topProducts.map((row) => ({ ...row, revenue: Number(row.revenue), unitsSold: Number(row.unitsSold) })),
      lowStock,
      recentOrders: recentOrders.map(serializeOrder),
    };
  }

  async listCustomers(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const where: Prisma.UserWhereInput = { role: Role.CUSTOMER };
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [total, users] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { _count: { select: { orders: true, addresses: true, reviews: true } } },
      }),
    ]);
    const spendRows = users.length
      ? await this.prisma.order.groupBy({
          by: ['userId'],
          where: {
            currency: 'LKR', userId: { in: users.map((user) => user.id) },
            status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] },
          },
          _sum: { totalAmount: true },
          _count: { _all: true },
        })
      : [];
    const spendMap = new Map(spendRows.map((row) => [row.userId, row]));

    return {
      items: users.map((user) => ({
        ...sanitizeUser(user),
        orderCount: spendMap.get(user.id)?._count._all ?? 0,
        totalSpent: Number(spendMap.get(user.id)?._sum.totalAmount ?? 0),
        counts: user._count,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async customerDetail(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        addresses: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] },
        orders: { orderBy: { createdAt: 'desc' }, take: 20, include: orderInclude },
        _count: { select: { orders: true, reviews: true } },
      },
    });
    if (!user) throw new NotFoundException('Customer not found.');
    const spent = user.orders
      .filter((order) => order.currency === 'LKR' && !([OrderStatus.CANCELLED, OrderStatus.REFUNDED] as OrderStatus[]).includes(order.status))
      .reduce((sum, order) => sum + Number(order.totalAmount), 0);
    return {
      ...sanitizeUser(user),
      addresses: user.addresses,
      orders: user.orders.map(serializeOrder),
      counts: user._count,
      totalSpent: spent,
    };
  }

  async updateCustomer(
    id: string,
    dto: UpdateCustomerDto,
    actorId: string,
    actorRole: Role,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const target = await this.prisma.user.findUnique({ where: { id } });
    if (!target) throw new NotFoundException('Customer not found.');
    if (actorRole !== Role.ADMIN && target.role !== Role.CUSTOMER) {
      throw new ForbiddenException('Only administrators can modify staff or administrator accounts.');
    }
    if (dto.role !== undefined && dto.role !== target.role && actorRole !== Role.ADMIN) {
      throw new ForbiddenException('Only administrators can change user roles.');
    }
    if (id === actorId && ((dto.isActive === false) || (dto.role !== undefined && dto.role !== Role.ADMIN))) {
      throw new BadRequestException('You cannot deactivate or demote your own account.');
    }
    const removingAdmin =
      target.role === Role.ADMIN &&
      target.isActive &&
      ((dto.role !== undefined && dto.role !== Role.ADMIN) || dto.isActive === false);
    if (removingAdmin) {
      const otherAdmins = await this.prisma.user.count({
        where: { role: Role.ADMIN, isActive: true, id: { not: id } },
      });
      if (otherAdmins === 0) throw new BadRequestException('At least one active administrator is required.');
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: {
        name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
        isActive: dto.isActive,
        role: dto.role,
      },
    });
    if (dto.isActive === false) {
      await this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await this.audit.log({
      userId: actorId,
      action: 'USER_UPDATED',
      entity: 'User',
      entityId: id,
      description: `Updated user ${target.email}`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    if (dto.isActive === false) {
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Account deactivated',
        body: 'Your ZapCart account was deactivated by an administrator.',
        link: '/account',
      });
    } else if (dto.isActive === true && target.isActive === false) {
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Account reactivated',
        body: 'Your ZapCart account is active again. Welcome back!',
        link: '/account',
      });
    } else if (dto.role !== undefined && dto.role !== target.role) {
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Account role updated',
        body: `Your account role is now ${dto.role.toLowerCase().replace(/_/g, ' ')}.`,
        link: '/account',
        data: { role: dto.role },
      });
    }
    return sanitizeUser(updated);
  }

  private normalizeCapabilities(input?: Role[]): Role[] {
    const allowed = new Set<Role>(Object.values(Role));
    const unique = Array.from(new Set((input ?? []).filter((role): role is Role => allowed.has(role))));
    if (unique.includes(Role.INVESTOR)) {
      throw new BadRequestException(INVESTOR_MANAGED_MESSAGE);
    }
    // Members may hold any combination of workspaces and operational roles.
    return unique.length ? unique : [Role.CUSTOMER];
  }

  private primaryRole(capabilities: Role[]): Role {
    if (capabilities.includes(Role.ADMIN)) return Role.ADMIN;
    if (capabilities.includes(Role.FINANCE)) return Role.FINANCE;
    if (capabilities.includes(Role.STAFF)) return Role.STAFF;
    if (capabilities.includes(Role.PRODUCT_MANAGER)) return Role.PRODUCT_MANAGER;
    if (capabilities.includes(Role.CUSTOMER_SUPPORT)) return Role.CUSTOMER_SUPPORT;
    if (capabilities.includes(Role.SELLER)) return Role.SELLER;
    if (capabilities.includes(Role.INVESTOR)) return Role.INVESTOR;
    if (capabilities.includes(Role.DELIVERY)) return Role.DELIVERY;
    return Role.CUSTOMER;
  }

  async listUsers(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const where: Prisma.UserWhereInput = {};
    const and: Prisma.UserWhereInput[] = [];
    if (query.role && Object.values(Role).includes(query.role as Role)) {
      const role = query.role as Role;
      const roleMatches: Prisma.UserWhereInput[] = [{ role }, { roles: { has: role } }];
      if (role === Role.DELIVERY) {
        roleMatches.push({ deliveryPartner: { is: { isActive: true } } });
      } else if (role === Role.INVESTOR) {
        roleMatches.push({ investorProfile: { isNot: null } });
      } else if (role === Role.SELLER) {
        roleMatches.push({ ownedShop: { isNot: null } });
      }
      and.push({ OR: roleMatches });
    }
    if (q) {
      and.push({
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    if (and.length) where.AND = and;
    const [total, users] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          ownedShop: { select: { id: true, name: true, slug: true, status: true, platformPercentage: true, createdAt: true } },
          investorProfile: {
            select: {
              id: true, profitPercentage: true, totalInvested: true, profitBalance: true, totalProfit: true, totalWithdrawn: true,
              legacyTotalInvested: true, legacyProfitBalance: true, legacyTotalProfit: true, legacyTotalWithdrawn: true, isActive: true,
            },
          },
          deliveryPartner: { select: { id: true, phone: true, vehicleType: true, zone: true, available: true, isActive: true, createdAt: true } },
          _count: { select: { orders: true, addresses: true, reviews: true } },
        },
      }),
    ]);
    return {
      items: users.map((user) => ({
        ...sanitizeUser(user),
        shop: user.ownedShop,
        investorProfile: user.investorProfile
          ? {
              id: user.investorProfile.id,
              profitPercentage: Number(user.investorProfile.profitPercentage),
              totalInvested: Number(user.investorProfile.totalInvested),
              profitBalance: Number(user.investorProfile.profitBalance),
              totalProfit: Number(user.investorProfile.totalProfit),
              totalWithdrawn: Number(user.investorProfile.totalWithdrawn),
              isActive: user.investorProfile.isActive,
              legacy: {
                invested: Number(user.investorProfile.legacyTotalInvested),
                balance: Number(user.investorProfile.legacyProfitBalance),
                earned: Number(user.investorProfile.legacyTotalProfit),
                withdrawn: Number(user.investorProfile.legacyTotalWithdrawn),
              },
            }
          : null,
        deliveryPartner: user.deliveryPartner,
        capabilities: userCapabilities({
          role: user.role,
          roles: user.roles,
          ownedShop: user.ownedShop,
          investorProfile: user.investorProfile,
          deliveryPartner: user.deliveryPartner,
        }),
        counts: user._count,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async createUser(
    dto: CreateAdminUserDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const email = dto.email.trim().toLowerCase();
    if (dto.investorProfitPercentage !== undefined) {
      throw new BadRequestException(INVESTOR_MANAGED_MESSAGE);
    }
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new ConflictException('An account with this email already exists.');
    const capabilities = this.normalizeCapabilities(
      dto.capabilities?.length ? dto.capabilities : dto.role ? [dto.role] : undefined,
    );
    const role = this.primaryRole(capabilities);
    const wantsDelivery = capabilities.includes(Role.DELIVERY);
    const phone = dto.phone ? sanitizeText(dto.phone, 30) : null;
    const deliveryVehicle = dto.deliveryVehicleType ? sanitizeText(dto.deliveryVehicleType, 40) || 'Motorcycle' : 'Motorcycle';
    const deliveryZone = dto.deliveryZone ? sanitizeText(dto.deliveryZone, 80) || null : null;
    const passwordHash = await bcrypt.hash(dto.password, 12);
    const user = await this.prisma.$transaction(async (tx) => {
      return tx.user.create({
        data: {
          email,
          name: sanitizeText(dto.name, 80),
          phone,
          passwordHash,
          role,
          roles: capabilities,
          isActive: dto.isActive ?? true,
          // A courier profile is created only when the member is granted delivery access.
          ...(wantsDelivery
            ? {
                deliveryPartner: {
                  create: {
                    phone,
                    vehicleType: deliveryVehicle,
                    zone: deliveryZone,
                    available: dto.deliveryAvailable ?? true,
                    isActive: true,
                  },
                },
              }
            : {}),
        },
        include: { deliveryPartner: { select: { id: true, isActive: true } } },
      });
    });
    await this.audit.log({
      userId: actorId,
      action: 'USER_CREATED',
      entity: 'User',
      entityId: user.id,
      description: `Admin created ${user.role} account: ${user.email} (${capabilities.join(', ')})`,
      ...requestMeta(req),
    });
    return sanitizeUser(user);
  }

  async updateUser(
    id: string,
    dto: UpdateAdminUserDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const target = await this.prisma.user.findUnique({
      where: { id },
      include: { ownedShop: { select: { id: true } }, investorProfile: true, deliveryPartner: true },
    });
    if (!target) throw new NotFoundException('User not found.');
    if (dto.role === Role.INVESTOR || dto.investorProfitPercentage !== undefined) {
      throw new BadRequestException(INVESTOR_MANAGED_MESSAGE);
    }

    const hasCapabilities = Array.isArray(dto.capabilities);
    let capabilities: Role[] | undefined;
    let nextRole: Role | undefined;
    if (hasCapabilities) {
      capabilities = this.normalizeCapabilities(dto.capabilities);
      if (target.ownedShop) capabilities = Array.from(new Set([...capabilities, Role.SELLER]));
      nextRole = this.primaryRole(capabilities);
      // Investor profiles are read-only here; editing other team settings must not remove or alter them.
      if (target.investorProfile && target.role === Role.INVESTOR && nextRole === Role.CUSTOMER) {
        nextRole = Role.INVESTOR;
      }
    } else if (dto.role !== undefined) {
      nextRole = dto.role;
    }

    if (id === actorId && dto.isActive === false) {
      throw new BadRequestException('You cannot deactivate your own account.');
    }
    if (isMainAdminAccount(target) && (dto.isActive === false || (nextRole !== undefined && nextRole !== Role.ADMIN))) {
      throw new BadRequestException('The main administrator account cannot be deactivated or demoted.');
    }
    if (id === actorId && target.role === Role.ADMIN && nextRole !== undefined && nextRole !== Role.ADMIN) {
      throw new BadRequestException('You cannot demote your own account.');
    }
    const removingAdmin =
      target.role === Role.ADMIN &&
      target.isActive &&
      ((nextRole !== undefined && nextRole !== Role.ADMIN) || dto.isActive === false);
    if (removingAdmin) {
      const otherAdmins = await this.prisma.user.count({
        where: {
          isActive: true,
          id: { not: id },
          OR: [{ role: Role.ADMIN }, { roles: { has: Role.ADMIN } }],
        },
      });
      if (otherAdmins === 0) throw new BadRequestException('At least one active administrator is required.');
    }

    const passwordHash = dto.password ? await bcrypt.hash(dto.password, 12) : undefined;
    const deliveryDetails: Prisma.DeliveryPartnerUpdateInput = {
      ...(dto.deliveryVehicleType !== undefined ? { vehicleType: sanitizeText(dto.deliveryVehicleType, 40) || 'Motorcycle' } : {}),
      ...(dto.deliveryZone !== undefined ? { zone: sanitizeText(dto.deliveryZone, 80) || null } : {}),
      ...(dto.deliveryAvailable !== undefined ? { available: dto.deliveryAvailable } : {}),
    };
    const hasDeliveryDetails = Object.keys(deliveryDetails).length > 0;
    const updated = await this.prisma.$transaction(async (tx) => {
      if (capabilities) {
        // Delivery access is granted/revoked by the admin: enabling the
        // capability activates (or creates) the courier profile; removing it
        // deactivates the profile so the member can no longer take deliveries.
        const wantsDelivery = capabilities.includes(Role.DELIVERY);
        const partner = target.deliveryPartner;
        if (partner) {
          await tx.deliveryPartner.update({
            where: { id: partner.id },
            data: { isActive: wantsDelivery, ...deliveryDetails },
          });
        } else if (wantsDelivery) {
          const phone = dto.phone !== undefined ? sanitizeText(dto.phone, 30) || null : target.phone;
          await tx.deliveryPartner.create({
            data: {
              userId: id,
              phone,
              vehicleType: dto.deliveryVehicleType ? sanitizeText(dto.deliveryVehicleType, 40) || 'Motorcycle' : 'Motorcycle',
              zone: dto.deliveryZone ? sanitizeText(dto.deliveryZone, 80) || null : null,
              available: dto.deliveryAvailable ?? true,
              isActive: true,
            },
          });
        }
      } else if (hasDeliveryDetails) {
        if (target.deliveryPartner) {
          await tx.deliveryPartner.update({ where: { id: target.deliveryPartner.id }, data: deliveryDetails });
        } else {
          // Courier details edited without a capability change: keep the
          // profile as granted (active) — never auto-grant access here.
          const phone = dto.phone !== undefined ? sanitizeText(dto.phone, 30) || null : target.phone;
          await tx.deliveryPartner.create({
            data: {
              userId: id,
              phone,
              vehicleType: dto.deliveryVehicleType ? sanitizeText(dto.deliveryVehicleType, 40) || 'Motorcycle' : 'Motorcycle',
              zone: dto.deliveryZone ? sanitizeText(dto.deliveryZone, 80) || null : null,
              available: dto.deliveryAvailable ?? true,
              isActive: nextRole === Role.DELIVERY,
            },
          });
        }
      }

      return tx.user.update({
        where: { id },
        data: {
          name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
          phone: dto.phone !== undefined ? sanitizeText(dto.phone, 30) || null : undefined,
          isActive: dto.isActive,
          role: nextRole,
          ...(capabilities
            ? { roles: capabilities }
            : nextRole !== undefined
              ? { roles: [nextRole] }
              : {}),
          passwordHash,
        },
      });
    });

    if (dto.isActive === false || passwordHash) {
      await this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await this.audit.log({
      userId: actorId,
      action: 'USER_UPDATED',
      entity: 'User',
      entityId: id,
      description: `Admin updated ${target.email}`,
      metadata: { changes: { ...dto, password: dto.password ? '***' : undefined } as Record<string, unknown> },
      ...requestMeta(req),
    });
    if (dto.isActive === false) {
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Account deactivated',
        body: 'Your ZapCart account was deactivated by an administrator.',
        link: '/account',
      });
    } else if (dto.isActive === true && target.isActive === false) {
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Account reactivated',
        body: 'Your ZapCart account is active again. Welcome back!',
        link: '/account',
      });
    } else if (capabilities) {
      const primary = this.primaryRole(capabilities);
      const linkByRole: Partial<Record<Role, string>> = {
        [Role.ADMIN]: '/admin',
        [Role.STAFF]: '/admin',
        [Role.FINANCE]: '/admin/finance',
        [Role.PRODUCT_MANAGER]: '/admin/products',
        [Role.CUSTOMER_SUPPORT]: '/support',
        [Role.SELLER]: '/seller',
        [Role.DELIVERY]: '/delivery',
      };
      const roleSummary = capabilities
        .map((role) => role.toLowerCase().replace(/_/g, ' '))
        .join(', ');
      void this.notifications?.push({
        userIds: id,
        type: 'ACCOUNT',
        title: 'Workspace access updated',
        body: `Your roles are now: ${roleSummary}.`,
        link: linkByRole[primary] ?? '/account',
        data: {
          capabilities,
          roles: capabilities,
          primaryRole: primary,
          deliveryAccess: capabilities.includes(Role.DELIVERY),
          supportAccess: capabilities.includes(Role.CUSTOMER_SUPPORT),
          productAccess: capabilities.includes(Role.PRODUCT_MANAGER),
        },
      });
    }
    return sanitizeUser(updated);
  }

  async deleteUser(
    id: string,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const target = await this.prisma.user.findUnique({
      where: { id },
      include: {
        ownedShop: { select: { id: true, name: true } },
        investorProfile: {
          include: {
            _count: { select: { transactions: true, distributions: true } },
          },
        },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    if (!target) throw new NotFoundException('User not found.');
    if (isMainAdminAccount(target)) throw new BadRequestException('The main administrator account cannot be deleted.');
    if (id === actorId) throw new BadRequestException('You cannot delete your own account.');

    if (target.role === Role.ADMIN && target.isActive) {
      const otherAdmins = await this.prisma.user.count({
        where: {
          isActive: true,
          id: { not: id },
          OR: [{ role: Role.ADMIN }, { roles: { has: Role.ADMIN } }],
        },
      });
      if (otherAdmins === 0) throw new BadRequestException('At least one active administrator is required.');
    }

    const orders = await this.prisma.order.count({ where: { userId: id } });
    if (orders > 0) {
      throw new BadRequestException('This member has order history and cannot be deleted. Deactivate the account instead.');
    }
    if (target.ownedShop) {
      throw new BadRequestException('This member owns a store and cannot be deleted. Remove or transfer the store first.');
    }
    const payouts = await this.prisma.earningsPayout.count({ where: { userId: id } });
    if (payouts > 0) {
      throw new BadRequestException('This member has payout history and cannot be deleted. Deactivate the account instead.');
    }
    const profile = target.investorProfile;
    if (profile) {
      const hasInvestorHistory =
        profile._count.transactions > 0 ||
        profile._count.distributions > 0 ||
        !profile.totalInvested.isZero() ||
        !profile.legacyTotalInvested.isZero() ||
        !profile.profitBalance.isZero() ||
        !profile.legacyProfitBalance.isZero() ||
        !profile.totalProfit.isZero() ||
        !profile.legacyTotalProfit.isZero() ||
        !profile.totalWithdrawn.isZero() ||
        !profile.legacyTotalWithdrawn.isZero();
      if (hasInvestorHistory) {
        throw new BadRequestException('This member has investor transactions or balances and cannot be deleted. Deactivate the investor profile instead.');
      }
    }
    const partner = target.deliveryPartner;
    if (partner) {
      const deliveries = await this.prisma.delivery.count({ where: { partnerId: partner.id } });
      if (deliveries > 0) {
        throw new BadRequestException('This member has delivery history and cannot be deleted. Deactivate the delivery partner instead.');
      }
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.user.delete({ where: { id } });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException('This member has related records and cannot be deleted. Deactivate the account instead.');
      }
      throw error;
    }

    await this.audit.log({
      userId: actorId,
      action: 'USER_DELETED',
      entity: 'User',
      entityId: id,
      description: `Admin deleted ${target.role} account: ${target.email}`,
      ...requestMeta(req),
    });
    return { deleted: true };
  }

  async listAuditLogs(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 25, 100);
    const where: Prisma.AuditLogWhereInput = {};
    if (query.action) where.action = { contains: String(query.action).slice(0, 80), mode: 'insensitive' };
    if (query.entity) where.entity = { contains: String(query.entity).slice(0, 80), mode: 'insensitive' };
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.OR = [
        { description: { contains: q, mode: 'insensitive' } },
        { action: { contains: q, mode: 'insensitive' } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }
    const [total, logs] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { user: { select: { id: true, name: true, email: true, role: true } } },
      }),
    ]);
    return {
      items: logs,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async sendTestEmail(dto: EmailTestDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    if (!this.mail.isConfigured()) {
      throw new BadRequestException('SMTP is not configured. Set SMTP_HOST and SMTP_USER in backend/.env.');
    }
    try {
      await this.mail.verify();
      const info = await this.mail.sendTest(dto.to, dto.subject || 'Zapcart SMTP test', dto.message);
      await this.audit.log({
        userId: actorId,
        action: 'EMAIL_TEST_SENT',
        entity: 'Mail',
        description: `SMTP test email sent to ${dto.to}`,
        ...requestMeta(req),
      });
      return {
        success: true,
        message: `Test email sent to ${dto.to}.`,
        messageId: info.messageId,
        accepted: info.accepted,
        response: info.response,
      };
    } catch (error) {
      const message = (error as Error).message || 'Unknown SMTP error';
      await this.audit.log({
        userId: actorId,
        action: 'EMAIL_TEST_FAILED',
        entity: 'Mail',
        description: `SMTP test to ${dto.to} failed: ${message}`,
        ...requestMeta(req),
      });
      throw new BadRequestException(`SMTP test failed: ${message}`);
    }
  }
}
