import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { AdjustInventoryDto } from './dto/inventory.dto';

const inventoryInclude = {
  product: {
    select: {
      id: true,
      name: true,
      sku: true,
      slug: true,
      isActive: true,
      images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
      variants: { where: { isActive: true }, select: { id: true } },
    },
  },
  variant: { select: { id: true, name: true, sku: true, isActive: true } },
  warehouse: { select: { id: true, name: true, code: true, location: true, city: true, isDefault: true, isActive: true } },
} satisfies Prisma.InventoryInclude;

type InventoryRow = Prisma.InventoryGetPayload<{ include: typeof inventoryInclude }>;

@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private trackedRows(rows: InventoryRow[]) {
    // Base inventory of a product with active variants is only a fallback and
    // must not raise false low-stock alerts or inflate unit totals.
    return rows.filter((row) => row.variantId !== null || row.product.variants.length === 0);
  }

  private logicalKey(row: { productId: string; variantId: string | null }) {
    return `${row.productId}:${row.variantId ?? 'base'}`;
  }

  private summarize(rows: InventoryRow[]) {
    const tracked = this.trackedRows(rows);
    const bySku = new Map<string, { units: number; threshold: number; warehouses: number }>();
    for (const row of tracked) {
      const key = this.logicalKey(row);
      const bucket = bySku.get(key) ?? { units: 0, threshold: row.lowStockThreshold, warehouses: 0 };
      bucket.units += row.quantity;
      bucket.threshold = Math.min(bucket.threshold, row.lowStockThreshold);
      bucket.warehouses += 1;
      bySku.set(key, bucket);
    }
    const skus = Array.from(bySku.values());
    return {
      totalSkus: skus.length,
      totalUnits: skus.reduce((sum, sku) => sum + sku.units, 0),
      lowStock: skus.filter((sku) => sku.units > 0 && sku.units <= sku.threshold).length,
      outOfStock: skus.filter((sku) => sku.units <= 0).length,
      locations: tracked.length,
    };
  }

  private serialize(row: InventoryRow, otherRows: InventoryRow[]) {
    const { variants, images, ...productRest } = row.product;
    const tracked = row.variantId !== null || variants.length === 0;
    const lowStock = tracked && row.quantity <= row.lowStockThreshold;
    const outOfStock = tracked && row.quantity <= 0;
    const status = !tracked
      ? 'variant_managed'
      : outOfStock
        ? 'out_of_stock'
        : lowStock
          ? 'low_stock'
          : 'in_stock';
    const peers = otherRows.filter(
      (item) => item.productId === row.productId && item.variantId === row.variantId,
    );
    const totalAcrossWarehouses = peers.reduce((sum, item) => sum + item.quantity, 0);
    return {
      id: row.id,
      productId: row.productId,
      variantId: row.variantId,
      warehouseId: row.warehouseId,
      warehouse: row.warehouse,
      product: { ...productRest, imageUrl: images[0]?.url ?? null },
      variant: row.variant,
      label: row.variant ? `${row.product.name} - ${row.variant.name}` : row.product.name,
      sku: row.variant?.sku ?? row.product.sku,
      quantity: row.quantity,
      reserved: row.reserved,
      lowStockThreshold: row.lowStockThreshold,
      tracked,
      status,
      lowStock,
      outOfStock,
      totalAcrossWarehouses,
      otherLocations: peers
        .filter((item) => item.id !== row.id)
        .map((item) => ({
          warehouseId: item.warehouseId,
          warehouseName: item.warehouse?.name ?? 'Warehouse',
          quantity: item.quantity,
        })),
      updatedAt: row.updatedAt,
    };
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const warehouseId = query.warehouseId && query.warehouseId !== 'all' ? query.warehouseId : undefined;
    const where: Prisma.InventoryWhereInput = {
      product: { deletedAt: null },
    };
    if (warehouseId) where.warehouseId = warehouseId;
    if (q) {
      where.OR = [
        { product: { name: { contains: q, mode: 'insensitive' } } },
        { product: { sku: { contains: q, mode: 'insensitive' } } },
        { variant: { name: { contains: q, mode: 'insensitive' } } },
        { variant: { sku: { contains: q, mode: 'insensitive' } } },
        { warehouse: { name: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [rows, allRows, warehouses] = await Promise.all([
      this.prisma.inventory.findMany({ where, include: inventoryInclude, orderBy: [{ quantity: 'asc' }, { updatedAt: 'desc' }] }),
      this.prisma.inventory.findMany({ where: { product: { deletedAt: null } }, include: inventoryInclude }),
      this.prisma.warehouse.findMany({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }),
    ]);

    const mapped = rows
      .map((row) => this.serialize(row, allRows))
      .filter((row) => {
        if (query.lowStock === 'true') return row.lowStock;
        if (query.outOfStock === 'true') return row.outOfStock;
        return true;
      })
      .sort((a, b) => {
        if (a.tracked !== b.tracked) return a.tracked ? -1 : 1;
        return a.quantity - b.quantity;
      });

    const summary = this.summarize(allRows);
    const perWarehouse = warehouses.map((warehouse) => {
      const warehouseRows = allRows.filter((row) => row.warehouseId === warehouse.id);
      const stats = this.summarize(warehouseRows);
      return {
        id: warehouse.id,
        name: warehouse.name,
        code: warehouse.code,
        location: warehouse.location,
        city: warehouse.city,
        isDefault: warehouse.isDefault,
        isActive: warehouse.isActive,
        totalSkus: stats.totalSkus,
        totalUnits: stats.totalUnits,
        lowStock: stats.lowStock,
        outOfStock: stats.outOfStock,
      };
    });

    return {
      items: mapped.slice(skip, skip + limit),
      meta: {
        page,
        limit,
        total: mapped.length,
        totalPages: Math.ceil(mapped.length / limit),
        summary,
        warehouses: perWarehouse,
      },
    };
  }

  async adjust(
    id: string,
    dto: AdjustInventoryDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    if (dto.quantity === undefined && dto.adjustment === undefined) {
      throw new BadRequestException('Provide either an absolute quantity or an adjustment.');
    }
    const existing = await this.prisma.inventory.findUnique({
      where: { id },
      include: inventoryInclude,
    });
    if (!existing) throw new NotFoundException('Inventory record not found.');
    const previous = existing.quantity;
    const next = dto.quantity !== undefined ? dto.quantity : previous + (dto.adjustment ?? 0);
    if (next < 0) throw new BadRequestException('Stock quantity cannot be negative.');

    const updated = await this.prisma.inventory.update({
      where: { id },
      data: {
        quantity: next,
        ...(dto.lowStockThreshold !== undefined ? { lowStockThreshold: dto.lowStockThreshold } : {}),
      },
      include: inventoryInclude,
    });

    await this.audit.log({
      userId: actorId,
      action: 'INVENTORY_ADJUSTED',
      entity: 'Inventory',
      entityId: id,
      description: `Stock for ${existing.variant?.sku ?? existing.product.sku} at ${existing.warehouse?.name ?? 'warehouse'} changed from ${previous} to ${next}`,
      metadata: { previous, next, reason: dto.reason, warehouseId: existing.warehouseId },
      ...requestMeta(req),
    });

    if (next <= 0 || (next <= updated.lowStockThreshold && previous > updated.lowStockThreshold)) {
      const label = existing.variant ? `${existing.product.name} (${existing.variant.name})` : existing.product.name;
      const place = existing.warehouse?.name ?? 'warehouse';
      void this.notifications?.notifyAdmins({
        type: 'INVENTORY',
        title: next <= 0 ? 'Out of stock' : 'Low stock alert',
        body: next <= 0
          ? `${label} is out of stock at ${place}.`
          : `${label} is running low at ${place} — ${next} left (threshold ${updated.lowStockThreshold}).`,
        link: '/admin/inventory?lowStock=true',
        data: { inventoryId: updated.id, quantity: next, threshold: updated.lowStockThreshold },
      });
    }

    return {
      id: updated.id,
      warehouseId: updated.warehouseId,
      warehouse: updated.warehouse,
      quantity: updated.quantity,
      lowStockThreshold: updated.lowStockThreshold,
      lowStock: updated.quantity <= updated.lowStockThreshold,
      product: { id: updated.product.id, name: updated.product.name },
      variant: updated.variant,
    };
  }
}
