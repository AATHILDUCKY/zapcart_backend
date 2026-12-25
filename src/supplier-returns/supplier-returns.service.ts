import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InspectionOutcome, Prisma, Role, SupplierReturnStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, roundMoney, sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateSupplierReturnDto,
  UpdateSupplierReturnStatusDto,
} from './dto/supplier-return.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const CLAIM_TRANSITIONS: Record<SupplierReturnStatus, SupplierReturnStatus[]> = {
  DRAFT: [SupplierReturnStatus.SENT],
  SENT: [SupplierReturnStatus.ACCEPTED, SupplierReturnStatus.REJECTED],
  ACCEPTED: [
    SupplierReturnStatus.CREDIT_NOTE_RECEIVED,
    SupplierReturnStatus.REPLACED,
    SupplierReturnStatus.REJECTED,
  ],
  CREDIT_NOTE_RECEIVED: [],
  REPLACED: [],
  REJECTED: [],
};

const claimInclude = {
  supplier: { select: { id: true, code: true, name: true, type: true, phone: true, email: true, returnWindowDays: true, warrantyDays: true } },
  items: {
    include: {
      returnRequest: {
        include: {
          sale: { select: { id: true, orderNumber: true } },
          saleItem: { select: { id: true, name: true, sku: true, variantName: true, unitPrice: true, quantity: true, warehouseId: true, productId: true, variantId: true, serialNo: true } },
          customer: { select: { id: true, name: true, email: true, phone: true } },
        },
      },
    },
  },
} satisfies Prisma.SupplierReturnInclude;

type ClaimRow = Prisma.SupplierReturnGetPayload<{ include: typeof claimInclude }>;

@Injectable()
export class SupplierReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private serializeClaim(row: ClaimRow) {
    return {
      ...row,
      expectedCredit: Number(row.expectedCredit),
      actualCredit: Number(row.actualCredit),
      items: row.items.map((item) => ({
        ...item,
        unitCost: Number(item.unitCost),
        expectedCredit: Number(item.expectedCredit),
        actualCredit: Number(item.actualCredit),
        returnRequest: item.returnRequest
          ? {
              ...item.returnRequest,
              saleItem: { ...item.returnRequest.saleItem, unitPrice: Number(item.returnRequest.saleItem.unitPrice) },
            }
          : null,
      })),
    };
  }

  private async generateClaimNo(): Promise<string> {
    for (let i = 0; i < 8; i += 1) {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const claimNo = `RTV-${date}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const clash = await this.prisma.supplierReturn.findUnique({ where: { claimNo }, select: { id: true } });
      if (!clash) return claimNo;
    }
    return `RTV-${Date.now().toString(36).toUpperCase()}`;
  }

  private hasRole(actor: { role: Role; capabilities?: Role[] }, ...roles: Role[]) {
    return roles.includes(actor.role) || roles.some((role) => actor.capabilities?.includes(role));
  }

  async create(dto: CreateSupplierReturnDto, actor: { id: string; role: Role; capabilities?: Role[] }, req: ReqMeta) {
    if (!this.hasRole(actor, Role.ADMIN, Role.STAFF)) {
      throw new ForbiddenException('Only staff or administrators can create supplier claims.');
    }
    const supplier = await this.prisma.supplier.findUnique({ where: { id: dto.supplierId } });
    if (!supplier) throw new NotFoundException('Supplier not found.');

    const where: Prisma.ReturnRequestWhereInput = {
      supplierId: dto.supplierId,
      inspectionOutcome: { in: [InspectionOutcome.DEFECTIVE_SUPPLIER_FAULT, InspectionOutcome.SCRAP] },
      ...(dto.returnIds?.length ? { id: { in: dto.returnIds } } : {}),
    };
    const candidates = await this.prisma.returnRequest.findMany({
      where,
      include: {
        saleItem: { select: { id: true, name: true, sku: true, unitPrice: true, unitCost: true, stockLotId: true } },
        supplierReturnItems: { include: { supplierReturn: { select: { id: true, status: true } } } },
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    if (dto.returnIds?.length && candidates.length !== new Set(dto.returnIds).size) {
      throw new BadRequestException('Some selected returns do not exist or do not belong to this supplier.');
    }
    if (candidates.length === 0) {
      throw new BadRequestException('No inspected defective returns are available for a supplier claim.');
    }
    const eligible = candidates.filter((row) => !row.supplierReturnItems.some((item) => item.supplierReturn?.status !== SupplierReturnStatus.REJECTED));
    if (eligible.length === 0) {
      throw new BadRequestException('All selected defective returns are already included in a supplier claim.');
    }
    if (dto.returnIds?.length) {
      const eligibleIds = new Set(eligible.map((row) => row.id));
      const missing = dto.returnIds.filter((id) => !eligibleIds.has(id));
      if (missing.length > 0) {
        throw new BadRequestException('Some selected returns are not inspected defective units or are already in another claim.');
      }
    }

    const lotIds = Array.from(new Set(eligible.map((row) => row.stockLotId).filter((value): value is string => Boolean(value))));
    const lots = lotIds.length
      ? await this.prisma.stockLot.findMany({ where: { id: { in: lotIds } }, include: { batchItem: { select: { unitCost: true } } } })
      : [];
    const lotMap = new Map(lots.map((lot) => [lot.id, lot]));

    const claimNo = await this.generateClaimNo();
    const prepared = eligible.map((row) => {
      const lot = row.stockLotId ? lotMap.get(row.stockLotId) : null;
      const unitCost = roundMoney(
        Number(row.saleItem.unitCost ?? lot?.batchItem.unitCost ?? lot?.unitCost ?? 0),
      );
      const expectedCredit = roundMoney(unitCost * row.quantity);
      return { row, unitCost, expectedCredit };
    });
    const expectedTotal = roundMoney(prepared.reduce((sum, item) => sum + item.expectedCredit, 0));

    const claim = await this.prisma.supplierReturn.create({
      data: {
        claimNo,
        supplierId: supplier.id,
        status: SupplierReturnStatus.DRAFT,
        expectedCredit: expectedTotal,
        notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
        items: {
          create: prepared.map((item) => ({
            returnId: item.row.id,
            quantity: item.row.quantity,
            unitCost: item.unitCost,
            expectedCredit: item.expectedCredit,
          })),
        },
      },
      include: claimInclude,
    });
    await this.audit.log({
      userId: actor.id,
      action: 'SUPPLIER_RETURN_CREATED',
      entity: 'SupplierReturn',
      entityId: claim.id,
      description: `Created supplier claim ${claim.claimNo} for ${supplier.name} (${prepared.length} defective return${prepared.length === 1 ? '' : 's'}, expected credit ${expectedTotal.toFixed(2)})`,
      metadata: { supplierId: supplier.id, returnIds: prepared.map((item) => item.row.id), expectedCredit: expectedTotal },
      ...requestMeta(req),
    });
    return this.serializeClaim(claim);
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.SupplierReturnWhereInput = {};
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.status && Object.values(SupplierReturnStatus).includes(query.status as SupplierReturnStatus)) {
      where.status = query.status as SupplierReturnStatus;
    }
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}),
      };
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.OR = [
        { claimNo: { contains: q, mode: 'insensitive' } },
        { supplier: { name: { contains: q, mode: 'insensitive' } } },
        { notes: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [total, rows, agg] = await Promise.all([
      this.prisma.supplierReturn.count({ where }),
      this.prisma.supplierReturn.findMany({
        where,
        include: claimInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.supplierReturn.aggregate({ where, _sum: { expectedCredit: true, actualCredit: true } }),
    ]);
    return {
      items: rows.map((row) => this.serializeClaim(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: {
          expectedCredit: roundMoney(Number(agg._sum.expectedCredit ?? 0)),
          actualCredit: roundMoney(Number(agg._sum.actualCredit ?? 0)),
        },
      },
    };
  }

  async get(id: string) {
    const row = await this.prisma.supplierReturn.findUnique({ where: { id }, include: claimInclude });
    if (!row) throw new NotFoundException('Supplier return claim not found.');
    return this.serializeClaim(row);
  }

  async updateStatus(
    id: string,
    dto: UpdateSupplierReturnStatusDto,
    actor: { id: string; role: Role; capabilities?: Role[] },
    req: ReqMeta,
  ) {
    if (!this.hasRole(actor, Role.ADMIN, Role.STAFF)) {
      throw new ForbiddenException('Only staff or administrators can update supplier claims.');
    }
    const existing = await this.prisma.supplierReturn.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Supplier return claim not found.');
    const allowed = CLAIM_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(`Cannot change supplier claim status from ${existing.status} to ${dto.status}.`);
    }
    const now = new Date();
    const note = dto.note ? sanitizeText(dto.note, 500) : null;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "SupplierReturn" WHERE id = ${id}::uuid FOR UPDATE`;
      if (dto.status === SupplierReturnStatus.SENT) {
        await tx.supplierReturn.update({
          where: { id },
          data: { status: dto.status, sentAt: now, ...(note ? { notes: note } : {}) },
        });
        // Units leave the warehouse defective bucket while with the supplier.
        const items = await tx.supplierReturnItem.findMany({
          where: { supplierReturnId: id },
          include: { returnRequest: { include: { saleItem: { select: { productId: true, variantId: true, warehouseId: true } } } } },
        });
        for (const item of items) {
          const saleItem = item.returnRequest?.saleItem;
          if (saleItem && item.returnRequest) {
            if (item.returnRequest.serialNo) {
              await tx.stockUnit.updateMany({ where: { serialNo: item.returnRequest.serialNo }, data: { status: 'CLAIMED' } });
            }
            const inventory = await tx.inventory.findFirst({
              where: { productId: saleItem.productId, variantId: saleItem.variantId, ...(saleItem.warehouseId ? { warehouseId: saleItem.warehouseId } : {}) },
            });
            if (inventory) {
              await tx.inventory.update({
                where: { id: inventory.id },
                data: { defectiveQuantity: Math.max(0, inventory.defectiveQuantity - item.quantity) },
              });
            }
          }
        }
      } else if (dto.status === SupplierReturnStatus.REJECTED) {
        await tx.supplierReturn.update({ where: { id }, data: { status: dto.status, resolvedAt: now, ...(note ? { notes: note } : {}) } });
        // Rejected units come back into the defective bucket.
        const items = await tx.supplierReturnItem.findMany({
          where: { supplierReturnId: id },
          include: { returnRequest: { include: { saleItem: { select: { productId: true, variantId: true, warehouseId: true } } } } },
        });
        for (const item of items) {
          const saleItem = item.returnRequest?.saleItem;
          if (!saleItem || !item.returnRequest) continue;
          if (item.returnRequest.serialNo) {
            await tx.stockUnit.updateMany({ where: { serialNo: item.returnRequest.serialNo }, data: { status: 'DEFECTIVE' } });
          }
          const inventory = await tx.inventory.findFirst({
            where: { productId: saleItem.productId, variantId: saleItem.variantId, ...(saleItem.warehouseId ? { warehouseId: saleItem.warehouseId } : {}) },
          });
          if (inventory) {
            await tx.inventory.update({
              where: { id: inventory.id },
              data: { defectiveQuantity: { increment: item.quantity } },
            });
          }
        }
      } else if (dto.status === SupplierReturnStatus.ACCEPTED) {
        await tx.supplierReturn.update({ where: { id }, data: { status: dto.status, acceptedAt: now, ...(note ? { notes: note } : {}) } });
      } else if (dto.status === SupplierReturnStatus.CREDIT_NOTE_RECEIVED || dto.status === SupplierReturnStatus.REPLACED) {
        const items = await tx.supplierReturnItem.findMany({ where: { supplierReturnId: id } });
        const expected = items.reduce((sum, item) => sum + Number(item.expectedCredit), 0);
        const actual = roundMoney(dto.actualCredit !== undefined ? dto.actualCredit : expected);
        await tx.supplierReturn.update({
          where: { id },
          data: { status: dto.status, actualCredit: actual, resolvedAt: now, ...(note ? { notes: note } : {}) },
        });
        // Distribute the actual credit across items proportionally to expected credit.
        if (expected > 0) {
          for (const item of items) {
            const share = roundMoney(actual * (Number(item.expectedCredit) / expected));
            await tx.supplierReturnItem.update({ where: { id: item.id }, data: { actualCredit: share } });
          }
        }
      }
    });

    await this.audit.log({
      userId: actor.id,
      action: 'SUPPLIER_RETURN_STATUS_UPDATED',
      entity: 'SupplierReturn',
      entityId: id,
      description: `Supplier claim ${existing.claimNo}: ${existing.status} → ${dto.status}${note ? ` (${note})` : ''}`,
      metadata: { from: existing.status, to: dto.status, actualCredit: dto.actualCredit },
      ...requestMeta(req),
    });
    return this.get(id);
  }
}
