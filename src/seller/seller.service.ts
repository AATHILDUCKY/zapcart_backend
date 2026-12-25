import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { OrderStatus, Prisma, Role, ShopStatus } from '@prisma/client';
import { saleTotals } from '../finance/accounting';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, sanitizeText, toSlug } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { detailInclude, listInclude, ProductsService } from '../products/products.service';
import { AddProductStockDto, CreateProductDto, UpdateProductDto } from '../products/dto/product.dto';
import { PrismaService } from '../prisma/prisma.service';
import { CreateShopDto, UpdateShopDto } from '../shops/dto/shop.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

@Injectable()
export class SellerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private async getShop(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId } });
    if (!shop) throw new NotFoundException('You have not created a shop yet.');
    return shop;
  }

  private async getActiveShop(ownerId: string) {
    const shop = await this.getShop(ownerId);
    if (shop.status !== ShopStatus.ACTIVE) {
      throw new ForbiddenException('Your shop is suspended. Please contact the marketplace administrator.');
    }
    return shop;
  }

  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = toSlug(base);
    let candidate = root;
    let counter = 2;
    while (true) {
      const existing = await this.prisma.shop.findUnique({ where: { slug: candidate } });
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${root}-${counter++}`;
    }
  }

  async getShopForOwner(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      include: { _count: { select: { products: { where: { deletedAt: null } } } } },
    });
    if (!shop) return null;
    const { _count, ...rest } = shop;
    return { ...rest, productCount: _count.products };
  }

  async createShop(ownerId: string, dto: CreateShopDto, req: ReqMeta) {
    const existing = await this.prisma.shop.findUnique({ where: { ownerId } });
    if (existing) throw new ConflictException('You already have a shop.');
    const owner = await this.prisma.user.findUnique({ where: { id: ownerId } });
    if (!owner) throw new NotFoundException('Account not found.');
    const platformPercentage = 10;
    const shop = await this.prisma.$transaction(async (tx) => {
      const created = await tx.shop.create({
        data: {
          ownerId,
          name: sanitizeText(dto.name, 80),
          slug: await this.uniqueSlug(dto.slug || dto.name),
          description: dto.description ? sanitizeText(dto.description, 2000) : null,
          logoUrl: dto.logoUrl?.trim() || null,
          bannerUrl: dto.bannerUrl?.trim() || null,
          phone: dto.phone ? sanitizeText(dto.phone, 30) : null,
          location: dto.location ? sanitizeText(dto.location, 120) : null,
          platformPercentage,
        },
      });
      // Anyone can open a store — add the seller role while preserving other roles.
      const nextRoles = Array.from(new Set([...owner.roles, Role.SELLER]));
      if (owner.role === Role.CUSTOMER) {
        await tx.user.update({ where: { id: ownerId }, data: { role: Role.SELLER, roles: nextRoles } });
      } else if (!owner.roles.includes(Role.SELLER)) {
        await tx.user.update({ where: { id: ownerId }, data: { roles: nextRoles } });
      }
      return created;
    });
    await this.audit.log({
      userId: ownerId,
      action: 'SHOP_CREATED',
      entity: 'Shop',
      entityId: shop.id,
      description: `Seller created shop "${shop.name}" (platform share ${platformPercentage}%)`,
      ...requestMeta(req),
    });
    void this.notifications?.push({
      userIds: ownerId,
      type: 'ACCOUNT',
      title: 'Your store is live',
      body: `"${shop.name}" is ready. Add your first products to start selling.`,
      link: '/seller',
      imageUrl: shop.logoUrl ?? null,
      data: { shopId: shop.id, slug: shop.slug },
    });
    void this.notifications?.notifyAdmins({
      type: 'ACCOUNT',
      title: 'New store opened',
      body: `${owner.name} opened "${shop.name}" on ZapCart.`,
      link: '/admin/shops',
      data: { shopId: shop.id, ownerId },
    });
    return this.getShopForOwner(ownerId);
  }

  async updateShop(ownerId: string, dto: UpdateShopDto, req: ReqMeta) {
    const existing = await this.getShop(ownerId);
    let slug: string | undefined;
    if (dto.slug && dto.slug !== existing.slug) slug = await this.uniqueSlug(dto.slug, existing.id);
    await this.prisma.shop.update({
      where: { id: existing.id },
      data: {
        name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
        slug,
        description: dto.description !== undefined ? sanitizeText(dto.description, 2000) || null : undefined,
        logoUrl: dto.logoUrl !== undefined ? dto.logoUrl.trim() || null : undefined,
        bannerUrl: dto.bannerUrl !== undefined ? dto.bannerUrl.trim() || null : undefined,
        phone: dto.phone !== undefined ? sanitizeText(dto.phone, 30) || null : undefined,
        location: dto.location !== undefined ? sanitizeText(dto.location, 120) || null : undefined,

      },
    });
    await this.audit.log({
      userId: ownerId,
      action: 'SHOP_UPDATED',
      entity: 'Shop',
      entityId: existing.id,
      description: `Seller updated shop "${dto.name || existing.name}"`,
      ...requestMeta(req),
    });
    return this.getShopForOwner(ownerId);
  }

  async listProducts(ownerId: string, query: Record<string, string | undefined>) {
    const shop = await this.getShop(ownerId);
    const { page, limit, skip } = parsePagination(query.page, query.limit, 12, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const where: Prisma.ProductWhereInput = {
      shopId: shop.id,
      deletedAt: null,
      isActive: query.isActive === 'true' ? true : query.isActive === 'false' ? false : undefined,
    };
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { sku: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [total, products] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        include: listInclude,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    const serialized = products.map((product) =>
      this.productsService.serializeProductList(product, { includeCost: true }),
    );
    if (query.lowStock === 'true') {
      const low = serialized.filter((product) => product.stock <= product.lowStockThreshold);
      return {
        items: low.slice(skip, skip + limit),
        meta: { page, limit, total: low.length, totalPages: Math.ceil(low.length / limit) },
      };
    }
    return {
      items: serialized,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getWarehouse(ownerId: string) {
    const shop = await this.getShop(ownerId);
    return this.productsService.ensureShopWarehouse(shop.id);
  }

  async getProduct(ownerId: string, id: string) {
    const shop = await this.getShop(ownerId);
    // Reuse findOne so rating, review count, distribution and the review preview
    // are computed the same way as the storefront product page.
    return this.productsService.findOne(id, true, { shopId: shop.id });
  }

  async createProduct(ownerId: string, dto: CreateProductDto, req: ReqMeta) {
    const shop = await this.getActiveShop(ownerId);
    return this.productsService.create(dto, ownerId, req, { shopId: shop.id });
  }

  async updateProduct(ownerId: string, id: string, dto: UpdateProductDto, req: ReqMeta) {
    const shop = await this.getActiveShop(ownerId);
    return this.productsService.update(id, dto, ownerId, req, { shopId: shop.id });
  }

  async deleteProduct(ownerId: string, id: string, req: ReqMeta) {
    const shop = await this.getShop(ownerId);
    return this.productsService.remove(id, ownerId, req, { shopId: shop.id });
  }

  async addStock(ownerId: string, id: string, dto: AddProductStockDto, req: ReqMeta) {
    const shop = await this.getActiveShop(ownerId);
    return this.productsService.addStock(id, dto, ownerId, req, { shopId: shop.id });
  }

  private serializeSellerOrder(order: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    paymentStatus: string;
    createdAt: Date;
    currency: string;
    totalAmount: Prisma.Decimal;
    user: { id: string; name: string; email: string; phone: string | null };
    items: {
      id: string;
      productId: string | null;
      name: string;
      sku: string;
      variantName: string | null;
      imageUrl: string | null;
      unitPrice: Prisma.Decimal;
      quantity: number;
      totalPrice: Prisma.Decimal;
    }[];
  }) {
    const items = order.items.map((item) => ({
      ...item,
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
    }));
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
      createdAt: order.createdAt,
      totalAmount: Number(order.totalAmount),
      currency: order.currency,
      sellerTotal: items.reduce((sum, item) => sum + item.totalPrice, 0),
      customer: { id: order.user.id, name: order.user.name, email: order.user.email, phone: order.user.phone },
      items,
    };
  }

  private sellerLines(ownerId: string, shopId: string): Prisma.OrderItemWhereInput {
    return { OR: [{ sellerOwnerId: ownerId }, { netSales: null, product: { shopId } }] };
  }

  async listOrders(ownerId: string, query: Record<string, string | undefined>) {
    const shop = await this.getShop(ownerId);
    const { page, limit, skip } = parsePagination(query.page, query.limit, 10, 50);
    const where: Prisma.OrderWhereInput = {
      items: { some: this.sellerLines(ownerId, shop.id) },
    };
    if (query.status && Object.values(OrderStatus).includes(query.status as OrderStatus)) {
      where.status = query.status as OrderStatus;
    }
    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          user: { select: { id: true, name: true, email: true, phone: true } },
          items: {
            where: this.sellerLines(ownerId, shop.id),
            orderBy: { createdAt: 'asc' },
          },
        },
      }),
    ]);
    return {
      items: orders.map((order) => this.serializeSellerOrder(order)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async dashboard(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({ where: { ownerId } });
    if (!shop) {
      return {
        shop: null,
        summary: { products: 0, activeProducts: 0, lowStock: 0, outOfStock: 0, totalUnits: 0, orders: 0, revenue: 0, pendingOrders: 0 },
        lowStock: [],
        recentOrders: [],
      };
    }

    const [productsRaw, ordersCount, pendingOrders, settlement, recentOrders] = await Promise.all([
      this.prisma.product.findMany({
        where: { shopId: shop.id, deletedAt: null },
        include: listInclude,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.order.count({ where: { items: { some: this.sellerLines(ownerId, shop.id) } } }),
      this.prisma.order.count({
        where: { status: OrderStatus.PENDING, items: { some: this.sellerLines(ownerId, shop.id) } },
      }),
      saleTotals(this.prisma, ownerId),
      this.prisma.order.findMany({
        where: { items: { some: this.sellerLines(ownerId, shop.id) } },
        orderBy: { createdAt: 'desc' },
        take: 6,
        include: {
          user: { select: { id: true, name: true, email: true, phone: true } },
          items: { where: this.sellerLines(ownerId, shop.id), orderBy: { createdAt: 'asc' } },
        },
      }),
    ]);

    const products = productsRaw.map((product) => this.productsService.serializeProductList(product));
    const lowStockProducts = products
      .filter((product) => product.stock <= product.lowStockThreshold)
      .slice(0, 6)
      .map((product) => ({
        id: product.id,
        name: product.name,
        sku: product.sku,
        imageUrl: product.images[0]?.url ?? null,
        stock: product.stock,
        lowStockThreshold: product.lowStockThreshold,
      }));

    return {
      shop: { id: shop.id, name: shop.name, slug: shop.slug, status: shop.status, logoUrl: shop.logoUrl },
      summary: {
        products: products.length,
        activeProducts: products.filter((product) => product.isActive).length,
        lowStock: products.filter((product) => product.stock > 0 && product.stock <= product.lowStockThreshold).length,
        outOfStock: products.filter((product) => product.stock <= 0).length,
        totalUnits: products.reduce((sum, product) => sum + product.stock, 0),
        orders: ordersCount,
        pendingOrders,
        revenue: Number(settlement.proceeds), commission: Number(settlement.commission), costedMargin: Number(settlement.margin),
      },
      lowStock: lowStockProducts,
      recentOrders: recentOrders.map((order) => this.serializeSellerOrder(order)),
    };
  }
}
