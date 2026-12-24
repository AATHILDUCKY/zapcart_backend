import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateWarehouseDto, UpdateWarehouseDto } from './dto/warehouse.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

type WarehouseRow = Prisma.WarehouseGetPayload<Record<string, never>>;

@Injectable()
export class WarehousesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private serialize(row: WarehouseRow, stats?: { skuCount: number; units: number; lowStock: number }) {
    return {
      id: row.id,
      name: row.name,
      code: row.code,
      location: row.location,
      line1: row.line1,
      line2: row.line2,
      city: row.city,
      state: row.state,
      postalCode: row.postalCode,
      country: row.country,
      latitude: row.latitude !== null ? Number(row.latitude) : null,
      longitude: row.longitude !== null ? Number(row.longitude) : null,
      phone: row.phone,
      notes: row.notes,
      isDefault: row.isDefault,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(stats ? { stats } : {}),
    };
  }

  private cleanCode(value: string | null | undefined): string | null {
    const raw = String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    return raw ? raw.slice(0, 20) : null;
  }

  private cleanCoord(lat: number | null | undefined, lng: number | null | undefined) {
    const hasLat = lat !== undefined && lat !== null;
    const hasLng = lng !== undefined && lng !== null;
    if (hasLat !== hasLng) {
      throw new BadRequestException('Provide both latitude and longitude for the warehouse location.');
    }
    return {
      latitude: hasLat ? lat : null,
      longitude: hasLng ? lng : null,
    };
  }

  private computedLocation(data: {
    location?: string | null;
    line1?: string | null;
    city?: string | null;
    state?: string | null;
    country?: string | null;
  }): string | null {
    if (data.location && data.location.trim()) return data.location.trim();
    const parts = [data.line1, data.city, data.state, data.country]
      .map((part) => (part ? String(part).trim() : ''))
      .filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  }

  async listPublic() {
    const rows = await this.prisma.warehouse.findMany({
      where: { isActive: true },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      code: row.code,
      location: row.location,
      city: row.city,
      latitude: row.latitude !== null ? Number(row.latitude) : null,
      longitude: row.longitude !== null ? Number(row.longitude) : null,
      isDefault: row.isDefault,
    }));
  }

  async listAdmin() {
    const [rows, stockRows] = await Promise.all([
      this.prisma.warehouse.findMany({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }),
      this.prisma.inventory.findMany({
        select: { warehouseId: true, variantId: true, productId: true, quantity: true, lowStockThreshold: true },
      }),
    ]);
    const stats = new Map<string, { skuCount: number; units: number; lowStock: number }>();
    const seen = new Map<string, Set<string>>();
    for (const row of stockRows) {
      const key = row.variantId ?? `${row.productId}:base`;
      const bucket = stats.get(row.warehouseId) ?? { skuCount: 0, units: 0, lowStock: 0 };
      bucket.units += row.quantity;
      const count = row.quantity <= row.lowStockThreshold && row.quantity > 0 ? 1 : 0;
      bucket.lowStock += count;
      stats.set(row.warehouseId, bucket);
      const set = seen.get(row.warehouseId) ?? new Set<string>();
      set.add(key);
      seen.set(row.warehouseId, set);
    }
    for (const [warehouseId, set] of seen.entries()) {
      const bucket = stats.get(warehouseId);
      if (bucket) bucket.skuCount = set.size;
    }
    return rows.map((row) => this.serialize(row, stats.get(row.id) ?? { skuCount: 0, units: 0, lowStock: 0 }));
  }

  async getDefault(tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    const warehouse =
      (await tx.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
      (await tx.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })) ??
      (await tx.warehouse.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
    return warehouse;
  }

  async requireDefaultId(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    const warehouse = await this.getDefault(tx);
    if (!warehouse) throw new BadRequestException('Create a warehouse before adding stock.');
    return warehouse.id;
  }

  async create(dto: CreateWarehouseDto, actorId: string, req: ReqMeta) {
    const code = this.cleanCode(dto.code);
    if (code) {
      const clash = await this.prisma.warehouse.findUnique({ where: { code } });
      if (clash) throw new ConflictException(`Warehouse code "${code}" is already in use.`);
    }
    if (dto.latitude === null && dto.longitude !== undefined && dto.longitude !== null) {
      throw new BadRequestException('Provide both latitude and longitude for the warehouse location.');
    }
    const coords = this.cleanCoord(
      dto.latitude === undefined ? null : dto.latitude,
      dto.longitude === undefined ? null : dto.longitude,
    );
    const existingCount = await this.prisma.warehouse.count();
    const makeDefault = dto.isDefault === true || existingCount === 0;
    const created = await this.prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.warehouse.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
      }
      return tx.warehouse.create({
        data: {
          name: sanitizeText(dto.name, 100),
          code,
          location: this.computedLocation({
            location: dto.location ? sanitizeText(dto.location, 160) : null,
            line1: dto.line1 ? sanitizeText(dto.line1, 200) : null,
            city: dto.city ? sanitizeText(dto.city, 100) : null,
            state: dto.state ? sanitizeText(dto.state, 100) : null,
            country: dto.country ? sanitizeText(dto.country, 80) : 'Sri Lanka',
          }),
          line1: dto.line1 ? sanitizeText(dto.line1, 200) : null,
          line2: dto.line2 ? sanitizeText(dto.line2, 200) : null,
          city: dto.city ? sanitizeText(dto.city, 100) : null,
          state: dto.state ? sanitizeText(dto.state, 100) : null,
          postalCode: dto.postalCode ? sanitizeText(dto.postalCode, 30) : null,
          country: dto.country ? sanitizeText(dto.country, 80) || 'Sri Lanka' : 'Sri Lanka',
          latitude: coords.latitude,
          longitude: coords.longitude,
          phone: dto.phone ? sanitizeText(dto.phone, 30) : null,
          notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
          isDefault: makeDefault,
          isActive: dto.isActive ?? true,
        },
      });
    });
    await this.audit.log({
      userId: actorId,
      action: 'WAREHOUSE_CREATED',
      entity: 'Warehouse',
      entityId: created.id,
      description: `Created warehouse "${created.name}"${created.location ? ` (${created.location})` : ''}`,
      ...requestMeta(req),
    });
    return this.serialize(created, { skuCount: 0, units: 0, lowStock: 0 });
  }

  async update(id: string, dto: UpdateWarehouseDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.warehouse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Warehouse not found.');

    let code: string | null | undefined;
    if (dto.code !== undefined) {
      code = this.cleanCode(dto.code);
      if (code) {
        const clash = await this.prisma.warehouse.findUnique({ where: { code } });
        if (clash && clash.id !== id) throw new ConflictException(`Warehouse code "${code}" is already in use.`);
      }
    }

    const nextLatitude = dto.latitude !== undefined ? dto.latitude : existing.latitude !== null ? Number(existing.latitude) : null;
    const nextLongitude = dto.longitude !== undefined ? dto.longitude : existing.longitude !== null ? Number(existing.longitude) : null;
    const coords = this.cleanCoord(nextLatitude, nextLongitude);

    const nextIsDefault = dto.isDefault !== undefined ? dto.isDefault : existing.isDefault;
    const nextIsActive = dto.isActive !== undefined ? dto.isActive : existing.isActive;
    if (existing.isDefault && !nextIsDefault) {
      throw new BadRequestException('Choose another default warehouse before changing this one.');
    }
    if (existing.isDefault && !nextIsActive) {
      throw new BadRequestException('The default warehouse cannot be deactivated. Set another default warehouse first.');
    }
    if (nextIsDefault && !nextIsActive) {
      throw new BadRequestException('The default warehouse must stay active.');
    }

    const mergedLocation = this.computedLocation({
      location: dto.location !== undefined ? dto.location : existing.location,
      line1: dto.line1 !== undefined ? dto.line1 : existing.line1,
      city: dto.city !== undefined ? dto.city : existing.city,
      state: dto.state !== undefined ? dto.state : existing.state,
      country: dto.country !== undefined ? dto.country : existing.country,
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) {
        await tx.warehouse.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } });
      }
      return tx.warehouse.update({
        where: { id },
        data: {
          name: dto.name !== undefined ? sanitizeText(dto.name, 100) : undefined,
          code,
          location: dto.location !== undefined ? sanitizeText(dto.location ?? '', 160) || null : dto.line1 !== undefined || dto.city !== undefined || dto.state !== undefined || dto.country !== undefined ? mergedLocation : undefined,
          line1: dto.line1 !== undefined ? sanitizeText(dto.line1 ?? '', 200) || null : undefined,
          line2: dto.line2 !== undefined ? sanitizeText(dto.line2 ?? '', 200) || null : undefined,
          city: dto.city !== undefined ? sanitizeText(dto.city ?? '', 100) || null : undefined,
          state: dto.state !== undefined ? sanitizeText(dto.state ?? '', 100) || null : undefined,
          postalCode: dto.postalCode !== undefined ? sanitizeText(dto.postalCode ?? '', 30) || null : undefined,
          country: dto.country !== undefined ? sanitizeText(dto.country ?? '', 80) || 'Sri Lanka' : undefined,
          latitude: coords.latitude,
          longitude: coords.longitude,
          phone: dto.phone !== undefined ? sanitizeText(dto.phone ?? '', 30) || null : undefined,
          notes: dto.notes !== undefined ? sanitizeText(dto.notes ?? '', 500) || null : undefined,
          isDefault: dto.isDefault,
          isActive: dto.isActive,
        },
      });
    });

    await this.audit.log({
      userId: actorId,
      action: 'WAREHOUSE_UPDATED',
      entity: 'Warehouse',
      entityId: id,
      description: `Updated warehouse "${updated.name}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    return this.serialize(updated);
  }

  async remove(id: string, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.warehouse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Warehouse not found.');
    if (existing.isDefault) {
      throw new BadRequestException('The default warehouse cannot be deleted. Set another default warehouse first.');
    }
    const stock = await this.prisma.inventory.aggregate({ where: { warehouseId: id }, _sum: { quantity: true }, _count: { _all: true } });
    if ((stock._sum.quantity ?? 0) > 0) {
      throw new BadRequestException(`This warehouse still holds ${stock._sum.quantity} units. Transfer or clear its stock before deleting it.`);
    }
    const [orderRefs, deliveryRefs] = await Promise.all([
      this.prisma.orderItem.count({ where: { warehouseId: id } }),
      this.prisma.delivery.count({ where: { warehouseId: id } }),
    ]);

    if (orderRefs > 0 || deliveryRefs > 0) {
      const updated = await this.prisma.warehouse.update({ where: { id }, data: { isActive: false } });
      await this.audit.log({
        userId: actorId,
        action: 'WAREHOUSE_DEACTIVATED',
        entity: 'Warehouse',
        entityId: id,
        description: `Deactivated warehouse "${existing.name}" (order history kept)`,
        ...requestMeta(req),
      });
      return { success: true, deactivated: true, warehouse: this.serialize(updated) };
    }

    await this.prisma.$transaction([
      this.prisma.inventory.deleteMany({ where: { warehouseId: id } }),
      this.prisma.warehouse.delete({ where: { id } }),
    ]);
    await this.audit.log({
      userId: actorId,
      action: 'WAREHOUSE_DELETED',
      entity: 'Warehouse',
      entityId: id,
      description: `Deleted warehouse "${existing.name}"`,
      ...requestMeta(req),
    });
    return { success: true, deactivated: false };
  }

  async assertActiveIds(ids: string[], tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    const unique = Array.from(new Set(ids));
    if (unique.length === 0) return [];
    const rows = await tx.warehouse.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, isActive: true } });
    const found = new Set(rows.map((row) => row.id));
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length > 0) throw new BadRequestException('One or more selected warehouses do not exist.');
    const inactive = rows.filter((row) => !row.isActive);
    if (inactive.length > 0) throw new BadRequestException(`Warehouse "${inactive[0].name}" is inactive. Choose an active warehouse.`);
    return rows;
  }
}
