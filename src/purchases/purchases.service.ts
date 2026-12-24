import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, StockUnitStatus } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, roundMoney, sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreatePurchaseWithEntriesDto,
  PurchaseItemWithEntriesDto,
  ReceivePurchaseDto,
} from './dto/purchase.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const batchInclude = {
  supplier: { select: { id: true, code: true, name: true, type: true, returnWindowDays: true, warrantyDays: true } },
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      stockLots: {
        include: { warehouse: { select: { id: true, name: true, code: true, isDefault: true } } },
      },
    },
  },
  _count: { select: { orderItems: true } },
} satisfies Prisma.PurchaseBatchInclude;

type BatchRow = Prisma.PurchaseBatchGetPayload<{ include: typeof batchInclude }>;

@Injectable()
export class PurchasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private serializeBatch(row: BatchRow) {
    const { _count, ...batch } = row;
    return {
      ...batch,
      totalCost: Number(batch.totalCost),
      soldItemCount: _count.orderItems,
      items: batch.items.map((item) => ({
        ...item,
        unitCost: Number(item.unitCost),
        lineTotal: roundMoney(Number(item.unitCost) * item.quantity),
        stockLots: item.stockLots.map((lot) => ({
          ...lot,
          unitCost: Number(lot.unitCost),
        })),
      })),
    };
  }

  private async generateBatchNo(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    for (let i = 0; i < 6; i += 1) {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const batchNo = `GRN-${date}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const clash = await tx.purchaseBatch.findUnique({ where: { batchNo } });
      if (!clash) return batchNo;
    }
    return `GRN-${Date.now().toString(36).toUpperCase()}`;
  }

  private async defaultWarehouseId(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    const warehouse =
      (await tx.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
      (await tx.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })) ??
      (await tx.warehouse.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
    if (!warehouse) throw new BadRequestException('Create a warehouse before receiving purchase stock.');
    return warehouse.id;
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.PurchaseBatchWhereInput = {};
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.from || query.to) {
      where.receivedAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}),
      };
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.OR = [
        { batchNo: { contains: q, mode: 'insensitive' } },
        { invoiceNo: { contains: q, mode: 'insensitive' } },
        { supplier: { name: { contains: q, mode: 'insensitive' } } },
        { items: { some: { name: { contains: q, mode: 'insensitive' } } } },
        { items: { some: { sku: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    const [total, rows, totals] = await Promise.all([
      this.prisma.purchaseBatch.count({ where }),
      this.prisma.purchaseBatch.findMany({
        where,
        include: batchInclude,
        orderBy: { receivedAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.purchaseBatch.aggregate({ _sum: { totalCost: true }, where }),
    ]);
    return {
      items: rows.map((row) => this.serializeBatch(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: { totalCost: Number(totals._sum.totalCost ?? 0) },
      },
    };
  }

  async get(id: string) {
    const row = await this.prisma.purchaseBatch.findUnique({ where: { id }, include: batchInclude });
    if (!row) throw new NotFoundException('Purchase batch not found.');
    return this.serializeBatch(row);
  }

  private async validateItems(items: PurchaseItemWithEntriesDto[]) {
    const productIds = Array.from(new Set(items.map((item) => item.productId)));
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, deletedAt: null },
      include: { variants: { select: { id: true, name: true, sku: true } } },
    });
    const byId = new Map(products.map((product) => [product.id, product]));
    return items.map((item) => {
      const product = byId.get(item.productId);
      if (!product) throw new BadRequestException('One of the purchase items references an unknown product.');
      let name = product.name;
      let sku = product.sku;
      if (item.variantId) {
        const variant = product.variants.find((entry) => entry.id === item.variantId);
        if (!variant) throw new BadRequestException(`Variant does not belong to "${product.name}".`);
        name = `${product.name} - ${variant.name}`;
        sku = variant.sku;
      }
      const unitCost = Number(item.unitCost);
      if (!Number.isFinite(unitCost) || unitCost < 0) {
        throw new BadRequestException('Unit cost must be a valid positive amount.');
      }
      return { item, productId: product.id, variantId: item.variantId ?? null, name, sku, unitCost: roundMoney(unitCost) };
    });
  }

  private normalizeStockPlan(
    item: PurchaseItemWithEntriesDto,
    defaultWarehouseId: string,
  ): { warehouseId: string; quantity: number }[] {
    if (item.entries && item.entries.length > 0) {
      const seen = new Set<string>();
      let total = 0;
      const plan = item.entries.map((entry) => {
        if (seen.has(entry.warehouseId)) throw new BadRequestException('The same warehouse cannot appear twice for one purchase item.');
        seen.add(entry.warehouseId);
        const quantity = Math.max(0, Math.floor(Number(entry.quantity ?? item.quantity)));
        total += quantity;
        return { warehouseId: entry.warehouseId, quantity };
      });
      if (total !== item.quantity) {
        throw new BadRequestException(`Stock split across warehouses must equal the received quantity (${item.quantity}).`);
      }
      return plan;
    }
    return [{ warehouseId: defaultWarehouseId, quantity: item.quantity }];
  }

  async create(dto: CreatePurchaseWithEntriesDto, actorId: string, req: ReqMeta, options: { receive?: boolean } = { receive: true }) {
    if (!dto.items || dto.items.length === 0) throw new BadRequestException('Add at least one purchase item.');
    const supplier = await this.prisma.supplier.findUnique({ where: { id: dto.supplierId } });
    if (!supplier) throw new BadRequestException('Selected supplier does not exist.');
    if (!supplier.isActive) throw new BadRequestException('Selected supplier is inactive.');
    const validated = await this.validateItems(dto.items);
    const receivedAt = dto.receivedAt ? new Date(dto.receivedAt) : new Date();
    if (Number.isNaN(receivedAt.getTime())) throw new BadRequestException('Invalid received date.');
    const serials = dto.serials?.map((value) => value.trim().toUpperCase()).filter(Boolean) ?? [];
    if (serials.length > 0) {
      const uniqueSerials = new Set(serials);
      if (uniqueSerials.size !== serials.length) throw new BadRequestException('Duplicate serial / IMEI numbers in the request.');
      const totalUnits = dto.items.reduce((sum, item) => sum + item.quantity, 0);
      if (serials.length !== totalUnits) {
        throw new BadRequestException(`Provide one serial / IMEI per received unit (${totalUnits} expected, ${serials.length} given).`);
      }
      const existing = await this.prisma.stockUnit.findMany({ where: { serialNo: { in: serials } }, select: { serialNo: true } });
      if (existing.length > 0) {
        throw new BadRequestException(`Serial / IMEI already exists: ${existing.map((row) => row.serialNo).join(', ')}`);
      }
    }

    const receive = options.receive !== false && dto.receiveStock !== false;
    const defaultWarehouseId = await this.defaultWarehouseId();

    const batch = await this.prisma.$transaction(async (tx) => {
      const batchNo = dto.batchNo?.trim() ? dto.batchNo.trim().toUpperCase() : await this.generateBatchNo(tx);
      const clash = await tx.purchaseBatch.findUnique({ where: { batchNo } });
      if (clash) throw new BadRequestException(`Batch number "${batchNo}" already exists.`);

      // Validate warehouse split before creating any rows.
      const plans = validated.map((entry) => this.normalizeStockPlan(entry.item, defaultWarehouseId));
      const warehouseIds = new Set(plans.flatMap((plan) => plan.map((row) => row.warehouseId)));
      if (warehouseIds.size > 0) {
        const found = await tx.warehouse.findMany({ where: { id: { in: Array.from(warehouseIds) }, isActive: true }, select: { id: true } });
        if (found.length !== warehouseIds.size) throw new BadRequestException('One or more selected warehouses do not exist or are inactive.');
      }

      const totalCost = roundMoney(validated.reduce((sum, entry) => sum + entry.unitCost * entry.item.quantity, 0));
      const created = await tx.purchaseBatch.create({
        data: {
          batchNo,
          supplierId: supplier.id,
          invoiceNo: dto.invoiceNo ? sanitizeText(dto.invoiceNo, 60) : null,
          receivedAt,
          notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
          totalCost,
          createdById: actorId,
        },
      });

      let serialCursor = 0;
      for (const entry of validated) {
        const item = entry.item;
        const batchItem = await tx.purchaseBatchItem.create({
          data: {
            batchId: created.id,
            productId: entry.productId,
            variantId: entry.variantId,
            name: entry.name,
            sku: entry.sku,
            quantity: item.quantity,
            remainingQty: receive ? item.quantity : 0,
            unitCost: entry.unitCost,
          },
        });
        const plan = this.normalizeStockPlan(item, defaultWarehouseId);
        // Always create batch-level stock lot rows so the batch stays traceable even for draft GRNs.
        for (const row of plan) {
          await tx.stockLot.create({
            data: {
              batchItemId: batchItem.id,
              batchId: created.id,
              supplierId: supplier.id,
              warehouseId: row.warehouseId,
              productId: entry.productId,
              variantId: entry.variantId,
              quantity: row.quantity,
              remainingQty: receive ? row.quantity : 0,
              unitCost: entry.unitCost,
            },
          });
          if (receive && row.quantity > 0) {
            const existingInventory = await tx.inventory.findFirst({
              where: { productId: entry.productId, variantId: entry.variantId, warehouseId: row.warehouseId },
            });
            if (existingInventory) {
              await tx.inventory.update({
                where: { id: existingInventory.id },
                data: { quantity: { increment: row.quantity }, purchasedQuantity: { increment: row.quantity } },
              });
            } else {
              await tx.inventory.create({
                data: {
                  productId: entry.productId,
                  variantId: entry.variantId,
                  warehouseId: row.warehouseId,
                  quantity: row.quantity,
                  purchasedQuantity: row.quantity,
                  lowStockThreshold: 5,
                },
              });
            }
          }
        }
        // Serial / IMEI units apply to the whole item (single-warehouse or split) and only when received.
        if (serials.length > 0) {
          for (let i = 0; i < item.quantity; i += 1) {
            const serialNo = serials[serialCursor++];
            if (!serialNo) continue;
            const targetWarehouse = plan[0]?.warehouseId ?? defaultWarehouseId;
            await tx.stockUnit.create({
              data: {
                serialNo,
                productId: entry.productId,
                variantId: entry.variantId,
                batchItemId: batchItem.id,
                supplierId: supplier.id,
                warehouseId: targetWarehouse,
                status: receive ? StockUnitStatus.IN_STOCK : StockUnitStatus.IN_STOCK,
              },
            });
          }
        }
        if (receive) {
          await tx.purchaseBatchItem.update({
            where: { id: batchItem.id },
            data: { remainingQty: item.quantity },
          });
        }
      }
      return created;
    });

    await this.audit.log({
      userId: actorId,
      action: receive ? 'PURCHASE_BATCH_RECEIVED' : 'PURCHASE_BATCH_CREATED',
      entity: 'PurchaseBatch',
      entityId: batch.id,
      description: `${receive ? 'Received' : 'Created'} GRN ${batch.batchNo} from ${supplier.name} (${dto.items.length} item${dto.items.length === 1 ? '' : 's'})`,
      metadata: { supplierId: supplier.id, totalCost: Number(batch.totalCost) },
      ...requestMeta(req),
    });
    return this.get(batch.id);
  }

  /** Adds stock for a draft batch that was created without receiving stock. */
  async receive(id: string, dto: ReceivePurchaseDto, actorId: string, req: ReqMeta) {
    const batch = await this.prisma.purchaseBatch.findUnique({
      where: { id },
      include: { items: { include: { stockLots: true } } },
    });
    if (!batch) throw new NotFoundException('Purchase batch not found.');
    await this.prisma.$transaction(async (tx) => {
      const warehouseId = dto.warehouseId ?? batch.items[0]?.stockLots[0]?.warehouseId ?? await this.defaultWarehouseId(tx);
      const lots = batch.items.flatMap((item) => item.stockLots);
      const lotsToReceive = lots.filter((lot) => lot.remainingQty === 0 && lot.quantity > 0);
      if (lotsToReceive.length === 0) throw new BadRequestException('This purchase batch has already been received.');
      for (const lot of lotsToReceive) {
        await tx.stockLot.update({ where: { id: lot.id }, data: { remainingQty: lot.quantity } });
        const targetWarehouseId = dto.warehouseId ?? lot.warehouseId ?? warehouseId;
        const existingInventory = await tx.inventory.findFirst({
          where: { productId: lot.productId, variantId: lot.variantId, warehouseId: targetWarehouseId },
        });
        if (existingInventory) {
          await tx.inventory.update({
            where: { id: existingInventory.id },
            data: { quantity: { increment: lot.quantity }, purchasedQuantity: { increment: lot.quantity } },
          });
        } else {
          await tx.inventory.create({
            data: {
              productId: lot.productId,
              variantId: lot.variantId,
              warehouseId: targetWarehouseId,
              quantity: lot.quantity,
              purchasedQuantity: lot.quantity,
              lowStockThreshold: 5,
            },
          });
        }
      }
      if (dto.serials && dto.serials.length > 0) {
        const normalised = dto.serials.map((value) => value.trim().toUpperCase()).filter(Boolean);
        const existing = await tx.stockUnit.findMany({ where: { serialNo: { in: normalised } }, select: { serialNo: true } });
        if (existing.length > 0) throw new BadRequestException(`Serial / IMEI already exists: ${existing.map((row) => row.serialNo).join(', ')}`);
        const expected = batch.items.reduce((sum, entry) => sum + entry.quantity, 0);
        if (normalised.length !== expected) {
          throw new BadRequestException(`Provide one serial / IMEI per unit in the batch (${expected} expected, ${normalised.length} given).`);
        }
        let cursor = 0;
        for (const entry of batch.items) {
          for (let i = 0; i < entry.quantity; i += 1) {
            await tx.stockUnit.create({
              data: {
                serialNo: normalised[cursor++],
                productId: entry.productId,
                variantId: entry.variantId,
                batchItemId: entry.id,
                supplierId: batch.supplierId,
                warehouseId,
              },
            });
          }
        }
      }
    });
    await this.audit.log({
      userId: actorId,
      action: 'PURCHASE_BATCH_RECEIVED',
      entity: 'PurchaseBatch',
      entityId: id,
      description: `Received stock for GRN ${batch.batchNo}`,
      ...requestMeta(req),
    });
    return this.get(id);
  }
}
