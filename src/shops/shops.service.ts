import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, Role, ShopStatus } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, sanitizeText, toSlug } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { AdminCreateShopDto, AdminUpdateShopDto } from './dto/shop.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const shopPublicSelect = {
  id: true,
  name: true,
  slug: true,
  description: true,
  logoUrl: true,
  bannerUrl: true,
  location: true,
  isFeatured: true,
  createdAt: true,
  owner: { select: { id: true, name: true } },
  _count: { select: { products: { where: { isActive: true, deletedAt: null } } } },
} satisfies Prisma.ShopSelect;

@Injectable()
export class ShopsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private serializePublic(shop: Prisma.ShopGetPayload<{ select: typeof shopPublicSelect }>) {
    const { _count, ...rest } = shop;
    return { ...rest, productCount: _count.products };
  }

  async listPublic() {
    const shops = await this.prisma.shop.findMany({
      where: { status: ShopStatus.ACTIVE, owner: { isActive: true } },
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
      take: 60,
      select: shopPublicSelect,
    });
    return shops.map((shop) => this.serializePublic(shop));
  }

  async findBySlug(slug: string) {
    const shop = await this.prisma.shop.findFirst({
      where: { slug, status: ShopStatus.ACTIVE, owner: { isActive: true } },
      select: { ...shopPublicSelect, phone: true },
    });
    if (!shop) throw new NotFoundException('Shop not found.');
    return this.serializePublic(shop);
  }

  async listAdmin(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const where: Prisma.ShopWhereInput = {};
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { slug: { contains: q, mode: 'insensitive' } },
        { owner: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }
    if (query.status === 'ACTIVE' || query.status === 'SUSPENDED') {
      where.status = query.status as ShopStatus;
    }
    const [total, shops] = await Promise.all([
      this.prisma.shop.count({ where }),
      this.prisma.shop.findMany({
        where,
        orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
        include: {
          owner: { select: { id: true, name: true, email: true, isActive: true } },
          _count: { select: { products: { where: { deletedAt: null } } } },
        },
      }),
    ]);
    return {
      items: shops.map(({ _count, ...shop }) => ({ ...shop, productCount: _count.products })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  private async uniqueSlug(base: string): Promise<string> {
    const root = toSlug(base) || 'shop';
    let candidate = root;
    let counter = 2;
    while (await this.prisma.shop.findUnique({ where: { slug: candidate }, select: { id: true } })) {
      candidate = `${root}-${counter++}`;
    }
    return candidate;
  }

  async adminCreate(dto: AdminCreateShopDto, actorId: string, req: ReqMeta) {
    const owner = await this.prisma.user.findUnique({ where: { id: dto.ownerId } });
    if (!owner) throw new NotFoundException('Selected member was not found.');
    const existing = await this.prisma.shop.findUnique({ where: { ownerId: dto.ownerId }, select: { id: true } });
    if (existing) throw new ConflictException('This member already has a store.');
    const slug = await this.uniqueSlug(dto.slug || dto.name);
    const shop = await this.prisma.$transaction(async (tx) => {
      const created = await tx.shop.create({
        data: {
          ownerId: dto.ownerId,
          name: sanitizeText(dto.name, 80),
          slug,
          description: dto.description ? sanitizeText(dto.description, 2000) : null,
          logoUrl: dto.logoUrl?.trim() || null,
          bannerUrl: dto.bannerUrl?.trim() || null,
          phone: dto.phone ? sanitizeText(dto.phone, 30) : null,
          location: dto.location ? sanitizeText(dto.location, 120) : null,
          platformPercentage: dto.platformPercentage ?? 10,
          status: ShopStatus.ACTIVE,
        },
        include: {
          owner: { select: { id: true, name: true, email: true, isActive: true } },
          _count: { select: { products: { where: { deletedAt: null } } } },
        },
      });
      const nextRoles = Array.from(new Set([...owner.roles, Role.SELLER]));
      if (owner.role === Role.CUSTOMER) {
        await tx.user.update({ where: { id: owner.id }, data: { role: Role.SELLER, roles: nextRoles } });
      } else if (!owner.roles.includes(Role.SELLER)) {
        await tx.user.update({ where: { id: owner.id }, data: { roles: nextRoles } });
      }
      return created;
    });
    await this.audit.log({
      userId: actorId,
      action: 'SHOP_CREATED',
      entity: 'Shop',
      entityId: shop.id,
      description: `Admin created shop "${shop.name}" for ${owner.email}`,
      ...requestMeta(req),
    });
    void this.notifications?.push({
      userIds: owner.id,
      type: 'ACCOUNT',
      title: 'Your store is ready',
      body: `"${shop.name}" was created for you. Add products and start selling on ZapCart.`,
      link: '/seller',
      imageUrl: shop.logoUrl ?? null,
      data: { shopId: shop.id, slug: shop.slug },
    });
    const { _count, ...rest } = shop;
    return { ...rest, productCount: _count.products };
  }

  async adminUpdate(id: string, dto: AdminUpdateShopDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.shop.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Shop not found.');
    const shop = await this.prisma.shop.update({
      where: { id },
      data: {
        name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
        description: dto.description !== undefined ? sanitizeText(dto.description, 2000) || null : undefined,
        logoUrl: dto.logoUrl !== undefined ? dto.logoUrl.trim() || null : undefined,
        bannerUrl: dto.bannerUrl !== undefined ? dto.bannerUrl.trim() || null : undefined,
        phone: dto.phone !== undefined ? sanitizeText(dto.phone, 30) || null : undefined,
        location: dto.location !== undefined ? sanitizeText(dto.location, 120) || null : undefined,
        platformPercentage: dto.platformPercentage !== undefined ? dto.platformPercentage : undefined,
        status: dto.status,
        isFeatured: dto.isFeatured,
      },
      include: {
        owner: { select: { id: true, name: true, email: true, isActive: true } },
        _count: { select: { products: { where: { deletedAt: null } } } },
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'SHOP_UPDATED',
      entity: 'Shop',
      entityId: id,
      description: `Admin updated shop "${shop.name}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    if (dto.status && dto.status !== existing.status) {
      void this.notifications?.push({
        userIds: shop.ownerId,
        type: 'ACCOUNT',
        title: dto.status === ShopStatus.SUSPENDED ? 'Store suspended' : 'Store reactivated',
        body: dto.status === ShopStatus.SUSPENDED
          ? `"${shop.name}" has been suspended. Contact the main administrator for details.`
          : `"${shop.name}" is active again and visible to shoppers.`,
        link: '/seller',
        data: { shopId: shop.id, status: dto.status },
      });
    }
    const { _count, ...rest } = shop;
    return { ...rest, productCount: _count.products };
  }
}
