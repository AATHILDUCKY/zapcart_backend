import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { sanitizeText, toSlug } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateBrandDto, UpdateBrandDto } from './dto/brand.dto';

@Injectable()
export class BrandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listPublic() {
    const brands = await this.prisma.brand.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      include: {
        _count: { select: { products: { where: { isActive: true, deletedAt: null } } } },
      },
    });
    return brands.map(({ _count, ...brand }) => ({ ...brand, productCount: _count.products }));
  }

  async listAdmin() {
    const brands = await this.prisma.brand.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
    return brands.map(({ _count, ...brand }) => ({ ...brand, productCount: _count.products }));
  }

  /** Allowed icon keys are short lowercase identifiers picked in the admin app. */
  private cleanIconKey(value: string | null | undefined): string | null {
    const key = String(value ?? '').trim().toLowerCase();
    return /^[a-z0-9-]{1,40}$/.test(key) ? key : null;
  }

  /** Normalises a hex accent colour to upper-case #RRGGBB. */
  private cleanColor(value: string | null | undefined): string | null {
    const raw = String(value ?? '').trim();
    if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw)) return null;
    const hex = raw.length === 4 ? `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}` : raw;
    return hex.toUpperCase();
  }

  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = toSlug(base);
    let candidate = root;
    let counter = 2;
    while (true) {
      const existing = await this.prisma.brand.findUnique({ where: { slug: candidate } });
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${root}-${counter++}`;
    }
  }

  async create(dto: CreateBrandDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const brand = await this.prisma.brand.create({
      data: {
        name: sanitizeText(dto.name, 80),
        slug: await this.uniqueSlug(dto.slug || dto.name),
        description: dto.description ? sanitizeText(dto.description, 500) : null,
        logoUrl: dto.logoUrl?.trim() || null,
        iconKey: this.cleanIconKey(dto.iconKey),
        accentColor: this.cleanColor(dto.accentColor),
        website: dto.website?.trim() || null,
        isActive: dto.isActive ?? true,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'BRAND_CREATED',
      entity: 'Brand',
      entityId: brand.id,
      description: `Created brand "${brand.name}"`,
      ...requestMeta(req),
    });
    return brand;
  }

  async update(
    id: string,
    dto: UpdateBrandDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.brand.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Brand not found.');
    const slug = dto.slug && dto.slug !== existing.slug ? await this.uniqueSlug(dto.slug, id) : undefined;
    const data: Prisma.BrandUpdateInput = {
      name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
      slug,
      description: dto.description !== undefined ? sanitizeText(dto.description, 500) || null : undefined,
      logoUrl: dto.logoUrl !== undefined ? dto.logoUrl.trim() || null : undefined,
      iconKey: dto.iconKey !== undefined ? this.cleanIconKey(dto.iconKey) : undefined,
      accentColor: dto.accentColor !== undefined ? this.cleanColor(dto.accentColor) : undefined,
      website: dto.website !== undefined ? dto.website.trim() || null : undefined,
      isActive: dto.isActive,
    };
    const brand = await this.prisma.brand.update({ where: { id }, data });
    await this.audit.log({
      userId: actorId,
      action: 'BRAND_UPDATED',
      entity: 'Brand',
      entityId: id,
      description: `Updated brand "${brand.name}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    return brand;
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.brand.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Brand not found.');
    await this.prisma.brand.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'BRAND_DELETED',
      entity: 'Brand',
      entityId: id,
      description: `Deleted brand "${existing.name}"`,
      ...requestMeta(req),
    });
    return { success: true };
  }
}
