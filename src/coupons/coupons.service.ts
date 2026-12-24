import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Coupon, DiscountType, Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { computeDiscount, getPricingConfig } from '../cart/cart-calculator';
import { parsePagination, sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { assertCouponApplicable } from './coupon.util';
import { CreateCouponDto, UpdateCouponDto, ValidateCouponDto } from './dto/coupon.dto';

export function serializeCoupon(coupon: Coupon) {
  return {
    ...coupon,
    discountValue: Number(coupon.discountValue),
    minOrderAmount: coupon.minOrderAmount !== null ? Number(coupon.minOrderAmount) : null,
    maxDiscountAmount: coupon.maxDiscountAmount !== null ? Number(coupon.maxDiscountAmount) : null,
  };
}

@Injectable()
export class CouponsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  private normalizeCode(code: string): string {
    const clean = code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (clean.length < 2) throw new BadRequestException('Coupon code is invalid.');
    return clean;
  }

  private validateValues(dto: {
    discountType?: DiscountType;
    discountValue?: number;
    startsAt?: string | null;
    expiresAt?: string | null;
  }) {
    if (dto.discountType === DiscountType.PERCENTAGE && dto.discountValue !== undefined) {
      if (dto.discountValue > 100) {
        throw new BadRequestException('Percentage discount cannot exceed 100%.');
      }
    }
    if (dto.startsAt && dto.expiresAt && new Date(dto.startsAt) >= new Date(dto.expiresAt)) {
      throw new BadRequestException('Coupon expiry must be after its start date.');
    }
  }

  async listAdmin(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const q = (query.search || '').trim().slice(0, 50);
    const where: Prisma.CouponWhereInput = q
      ? { OR: [{ code: { contains: q.toUpperCase() } }, { description: { contains: q, mode: 'insensitive' } }] }
      : {};
    const [total, coupons] = await Promise.all([
      this.prisma.coupon.count({ where }),
      this.prisma.coupon.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
    ]);
    return {
      items: coupons.map(serializeCoupon),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async create(dto: CreateCouponDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    this.validateValues(dto);
    const code = this.normalizeCode(dto.code);
    const existing = await this.prisma.coupon.findUnique({ where: { code } });
    if (existing) throw new ConflictException(`Coupon code "${code}" already exists.`);
    const coupon = await this.prisma.coupon.create({
      data: {
        code,
        description: dto.description ? sanitizeText(dto.description, 300) : null,
        discountType: dto.discountType,
        discountValue: dto.discountValue,
        minOrderAmount: dto.minOrderAmount ?? null,
        maxDiscountAmount: dto.maxDiscountAmount ?? null,
        usageLimit: dto.usageLimit ?? null,
        perUserLimit: dto.perUserLimit ?? 1,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        isActive: dto.isActive ?? true,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'COUPON_CREATED',
      entity: 'Coupon',
      entityId: coupon.id,
      description: `Created coupon "${coupon.code}"`,
      ...requestMeta(req),
    });
    return serializeCoupon(coupon);
  }

  async update(
    id: string,
    dto: UpdateCouponDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');
    this.validateValues({
      discountType: dto.discountType ?? existing.discountType,
      discountValue: dto.discountValue ?? Number(existing.discountValue),
      startsAt: dto.startsAt !== undefined ? dto.startsAt : existing.startsAt?.toISOString(),
      expiresAt: dto.expiresAt !== undefined ? dto.expiresAt : existing.expiresAt?.toISOString(),
    });
    let code: string | undefined;
    if (dto.code && dto.code.trim().toUpperCase() !== existing.code) {
      code = this.normalizeCode(dto.code);
      const clash = await this.prisma.coupon.findUnique({ where: { code } });
      if (clash) throw new ConflictException(`Coupon code "${code}" already exists.`);
    }
    const coupon = await this.prisma.coupon.update({
      where: { id },
      data: {
        code,
        description: dto.description !== undefined ? sanitizeText(dto.description, 300) || null : undefined,
        discountType: dto.discountType,
        discountValue: dto.discountValue,
        minOrderAmount: dto.minOrderAmount !== undefined ? dto.minOrderAmount : undefined,
        maxDiscountAmount: dto.maxDiscountAmount !== undefined ? dto.maxDiscountAmount : undefined,
        usageLimit: dto.usageLimit !== undefined ? dto.usageLimit : undefined,
        perUserLimit: dto.perUserLimit !== undefined ? dto.perUserLimit : undefined,
        startsAt: dto.startsAt !== undefined ? (dto.startsAt ? new Date(dto.startsAt) : null) : undefined,
        expiresAt: dto.expiresAt !== undefined ? (dto.expiresAt ? new Date(dto.expiresAt) : null) : undefined,
        isActive: dto.isActive,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'COUPON_UPDATED',
      entity: 'Coupon',
      entityId: id,
      description: `Updated coupon "${coupon.code}"`,
      ...requestMeta(req),
    });
    return serializeCoupon(coupon);
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');
    await this.prisma.coupon.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'COUPON_DELETED',
      entity: 'Coupon',
      entityId: id,
      description: `Deleted coupon "${existing.code}"`,
      ...requestMeta(req),
    });
    return { success: true };
  }

  async validatePublic(dto: ValidateCouponDto) {
    const code = dto.code.trim().toUpperCase();
    const coupon = await this.prisma.coupon.findUnique({ where: { code } });
    if (!coupon) throw new BadRequestException('Coupon code is invalid.');
    await assertCouponApplicable(this.prisma, coupon, dto.subtotal, null);
    const discount = computeDiscount(dto.subtotal, coupon);
    const pricing = getPricingConfig(this.config);
    return {
      valid: true,
      coupon: { code: coupon.code, description: coupon.description, discountType: coupon.discountType, discountValue: Number(coupon.discountValue) },
      discount,
      pricing,
    };
  }
}
