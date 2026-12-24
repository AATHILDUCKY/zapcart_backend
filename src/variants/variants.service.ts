import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateVariantDto, UpdateVariantDto } from './dto/variant.dto';

@Injectable()
export class VariantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listByProduct(productId: string) {
    const variants = await this.prisma.productVariant.findMany({
      where: { productId, isActive: true },
      include: { inventory: true },
      orderBy: { createdAt: 'asc' },
    });
    return variants.map((variant) => ({
      id: variant.id,
      name: variant.name,
      sku: variant.sku,
      price: variant.price !== null ? Number(variant.price) : null,
      compareAtPrice: variant.compareAtPrice !== null ? Number(variant.compareAtPrice) : null,
      attributes: Array.isArray(variant.attributes) ? variant.attributes : [],
      stock: variant.inventory.reduce((sum, row) => sum + row.quantity, 0),
      lowStockThreshold: variant.inventory[0]?.lowStockThreshold ?? 5,
      stockEntries: variant.inventory.map((row) => ({
        inventoryId: row.id,
        warehouseId: row.warehouseId,
        quantity: row.quantity,
        lowStockThreshold: row.lowStockThreshold,
      })),
    }));
  }

  private async defaultWarehouseId(): Promise<string> {
    const warehouse =
      (await this.prisma.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
      (await this.prisma.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
    if (!warehouse) throw new BadRequestException('Create a warehouse before adding stock.');
    return warehouse.id;
  }

  private async ensureSku(sku: string, excludeVariantId?: string) {
    const normalized = sku.trim().toUpperCase();
    const [variant, product] = await Promise.all([
      this.prisma.productVariant.findUnique({ where: { sku: normalized } }),
      this.prisma.product.findUnique({ where: { sku: normalized } }),
    ]);
    if (variant && variant.id !== excludeVariantId) {
      throw new ConflictException(`SKU "${normalized}" is already used by another variant.`);
    }
    if (product) throw new ConflictException(`SKU "${normalized}" is already used by a product.`);
    return normalized;
  }

  private normalizeAttributes(attributes: { name: string; value: string }[] | undefined) {
    if (!attributes) return [];
    return attributes
      .filter((attr) => attr && String(attr.name).trim() && String(attr.value).trim())
      .slice(0, 20)
      .map((attr) => ({
        name: sanitizeText(String(attr.name), 60),
        value: sanitizeText(String(attr.value), 120),
      }));
  }

  async create(dto: CreateVariantDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const product = await this.prisma.product.findFirst({ where: { id: dto.productId, deletedAt: null } });
    if (!product) throw new BadRequestException('Product does not exist.');
    const sku = await this.ensureSku(dto.sku);
    const variant = await this.prisma.productVariant.create({
      data: {
        productId: dto.productId,
        name: sanitizeText(dto.name, 120),
        sku,
        price: dto.price ?? null,
        compareAtPrice: dto.compareAtPrice ?? null,
        attributes: this.normalizeAttributes(dto.attributes) as unknown as Prisma.InputJsonValue,
        isActive: dto.isActive ?? true,
      },
    });
    const warehouseId = await this.defaultWarehouseId();
    await this.prisma.inventory.create({
      data: {
        productId: dto.productId,
        variantId: variant.id,
        warehouseId,
        quantity: dto.quantity ?? 0,
        lowStockThreshold: dto.lowStockThreshold ?? 5,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'VARIANT_CREATED',
      entity: 'ProductVariant',
      entityId: variant.id,
      description: `Created variant "${variant.name}" for product "${product.name}"`,
      ...requestMeta(req),
    });
    return variant;
  }

  async update(
    id: string,
    dto: UpdateVariantDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.productVariant.findUnique({ where: { id }, include: { inventory: true } });
    if (!existing) throw new NotFoundException('Variant not found.');
    let sku: string | undefined;
    if (dto.sku && dto.sku.trim().toUpperCase() !== existing.sku) sku = await this.ensureSku(dto.sku, id);

    const variant = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.productVariant.update({
        where: { id },
        data: {
          name: dto.name !== undefined ? sanitizeText(dto.name, 120) : undefined,
          sku,
          price: dto.price !== undefined ? dto.price : undefined,
          compareAtPrice: dto.compareAtPrice !== undefined ? dto.compareAtPrice : undefined,
          attributes:
            dto.attributes !== undefined
              ? (this.normalizeAttributes(dto.attributes) as unknown as Prisma.InputJsonValue)
              : undefined,
          isActive: dto.isActive,
        },
        include: { inventory: true },
      });
      if (dto.quantity !== undefined || dto.lowStockThreshold !== undefined) {
        const warehouseId = await this.defaultWarehouseId();
        const inv = existing.inventory.find((row) => row.warehouseId === warehouseId) ?? existing.inventory[0];
        if (inv) {
          await tx.inventory.update({
            where: { id: inv.id },
            data: { quantity: dto.quantity, lowStockThreshold: dto.lowStockThreshold },
          });
        } else {
          await tx.inventory.create({
            data: {
              productId: existing.productId,
              variantId: id,
              warehouseId,
              quantity: dto.quantity ?? 0,
              lowStockThreshold: dto.lowStockThreshold ?? 5,
            },
          });
        }
      }
      return updated;
    });
    await this.audit.log({
      userId: actorId,
      action: 'VARIANT_UPDATED',
      entity: 'ProductVariant',
      entityId: id,
      description: `Updated variant "${variant.name}"`,
      ...requestMeta(req),
    });
    return variant;
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.productVariant.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Variant not found.');
    await this.prisma.$transaction([
      this.prisma.productVariant.update({ where: { id }, data: { isActive: false } }),
      this.prisma.cartItem.deleteMany({ where: { variantId: id } }),
    ]);
    await this.audit.log({
      userId: actorId,
      action: 'VARIANT_DEACTIVATED',
      entity: 'ProductVariant',
      entityId: id,
      description: `Deactivated variant "${existing.name}"`,
      ...requestMeta(req),
    });
    return { success: true };
  }
}
