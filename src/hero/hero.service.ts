import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateHeroSlideDto, UpdateHeroSlideDto } from './dto/hero-slide.dto';

const productSelect = {
  id: true,
  name: true,
  slug: true,
  price: true,
  compareAtPrice: true,
  isActive: true,
  images: {
    orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }],
    take: 1,
    select: { url: true, altText: true },
  },
};

@Injectable()
export class HeroService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listPublic() {
    return this.prisma.heroSlide.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: { product: { select: productSelect } },
    });
  }

  async listAdmin() {
    return this.prisma.heroSlide.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: { product: { select: productSelect } },
    });
  }

  /** Only allows local hero assets, uploaded files or http(s) URLs. */
  private cleanImageUrl(value: string, field: string): string {
    const url = String(value ?? '').trim();
    if (!url) throw new BadRequestException(`${field} is required.`);
    if (url.startsWith('/hero/') || url.startsWith('/uploads/') || /^https?:\/\//i.test(url)) return url.slice(0, 600);
    throw new BadRequestException(`${field} must be an uploaded image, a /hero/ asset or an https URL.`);
  }

  private cleanHref(value: string | undefined, fallback: string): string {
    const href = String(value ?? '').trim();
    if (!href) return fallback;
    if (href.startsWith('/') || /^https?:\/\//i.test(href)) return href.slice(0, 500);
    return fallback;
  }

  private async assertProduct(productId: string | null | undefined) {
    if (!productId) return null;
    const product = await this.prisma.product.findFirst({ where: { id: productId, deletedAt: null }, select: { id: true } });
    if (!product) throw new NotFoundException('Linked product was not found.');
    return product.id;
  }

  async create(dto: CreateHeroSlideDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const productId = await this.assertProduct(dto.productId);
    const slide = await this.prisma.heroSlide.create({
      data: {
        eyebrow: sanitizeText(dto.eyebrow || 'New season drop', 60),
        headline: sanitizeText(dto.headline, 40),
        subtitle: sanitizeText(dto.subtitle || '', 240),
        productName: dto.productName ? sanitizeText(dto.productName, 120) : null,
        productTagline: dto.productTagline ? sanitizeText(dto.productTagline, 140) : null,
        ctaLabel: sanitizeText(dto.ctaLabel || 'Shop Now', 40),
        ctaHref: this.cleanHref(dto.ctaHref, '/products'),
        theme: dto.theme || 'sky',
        imageUrl: this.cleanImageUrl(dto.imageUrl, 'Hero image'),
        imageAlt: dto.imageAlt ? sanitizeText(dto.imageAlt, 160) : null,
        badgeImageUrl: dto.badgeImageUrl ? this.cleanImageUrl(dto.badgeImageUrl, 'Badge image') : null,
        badgeLabel: dto.badgeLabel ? sanitizeText(dto.badgeLabel, 60) : null,
        productId,
        sortOrder: dto.sortOrder ?? 0,
        isActive: dto.isActive ?? true,
      },
      include: { product: { select: productSelect } },
    });
    await this.audit.log({
      userId: actorId,
      action: 'HERO_SLIDE_CREATED',
      entity: 'HeroSlide',
      entityId: slide.id,
      description: `Created hero slide "${slide.headline}"`,
      ...requestMeta(req),
    });
    return slide;
  }

  async update(
    id: string,
    dto: UpdateHeroSlideDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Hero slide not found.');
    const productId = dto.productId !== undefined ? await this.assertProduct(dto.productId) : undefined;
    const data: Prisma.HeroSlideUpdateInput = {
      eyebrow: dto.eyebrow !== undefined ? sanitizeText(dto.eyebrow, 60) : undefined,
      headline: dto.headline !== undefined ? sanitizeText(dto.headline, 40) : undefined,
      subtitle: dto.subtitle !== undefined ? sanitizeText(dto.subtitle, 240) : undefined,
      productName: dto.productName !== undefined ? sanitizeText(dto.productName, 120) || null : undefined,
      productTagline: dto.productTagline !== undefined ? sanitizeText(dto.productTagline, 140) || null : undefined,
      ctaLabel: dto.ctaLabel !== undefined ? sanitizeText(dto.ctaLabel, 40) || 'Shop Now' : undefined,
      ctaHref: dto.ctaHref !== undefined ? this.cleanHref(dto.ctaHref, '/products') : undefined,
      theme: dto.theme,
      imageUrl: dto.imageUrl !== undefined ? this.cleanImageUrl(dto.imageUrl, 'Hero image') : undefined,
      imageAlt: dto.imageAlt !== undefined ? sanitizeText(dto.imageAlt, 160) || null : undefined,
      badgeImageUrl:
        dto.badgeImageUrl !== undefined
          ? dto.badgeImageUrl
            ? this.cleanImageUrl(dto.badgeImageUrl, 'Badge image')
            : null
          : undefined,
      badgeLabel: dto.badgeLabel !== undefined ? sanitizeText(dto.badgeLabel, 60) || null : undefined,
      product: productId !== undefined ? (productId ? { connect: { id: productId } } : { disconnect: true }) : undefined,
      sortOrder: dto.sortOrder,
      isActive: dto.isActive,
    };
    const slide = await this.prisma.heroSlide.update({
      where: { id },
      data,
      include: { product: { select: productSelect } },
    });
    await this.audit.log({
      userId: actorId,
      action: 'HERO_SLIDE_UPDATED',
      entity: 'HeroSlide',
      entityId: id,
      description: `Updated hero slide "${slide.headline}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    return slide;
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Hero slide not found.');
    await this.prisma.heroSlide.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'HERO_SLIDE_DELETED',
      entity: 'HeroSlide',
      entityId: id,
      description: `Deleted hero slide "${existing.headline}"`,
      ...requestMeta(req),
    });
    return { success: true };
  }
}
