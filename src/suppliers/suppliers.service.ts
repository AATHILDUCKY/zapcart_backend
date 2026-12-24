import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SupplierType } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateSupplierDto, UpdateSupplierDto } from './dto/supplier.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const supplierInclude = {
  _count: { select: { purchaseBatches: true, supplierReturns: true } },
} satisfies Prisma.SupplierInclude;

@Injectable()
export class SuppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private serialize<T extends { returnWindowDays?: number; warrantyDays?: number }>(row: T) {
    return row;
  }

  private cleanCode(value: string | null | undefined): string | null {
    const raw = String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    return raw ? raw.slice(0, 30) : null;
  }

  private async generateCode(): Promise<string> {
    for (let i = 0; i < 5; i += 1) {
      const code = `SUP-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
      const exists = await this.prisma.supplier.findUnique({ where: { code } });
      if (!exists) return code;
    }
    return `SUP-${Date.now().toString(36).toUpperCase()}`;
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.SupplierWhereInput = {};
    const and: Prisma.SupplierWhereInput[] = [];
    if (query.type && Object.values(SupplierType).includes(query.type as SupplierType)) {
      and.push({ type: query.type as SupplierType });
    }
    if (query.status === 'active') and.push({ isActive: true });
    if (query.status === 'inactive') and.push({ isActive: false });
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      and.push({
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { code: { contains: q, mode: 'insensitive' } },
          { contactPerson: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    if (and.length) where.AND = and;
    const [total, rows] = await Promise.all([
      this.prisma.supplier.count({ where }),
      this.prisma.supplier.findMany({
        where,
        include: supplierInclude,
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
        skip,
        take: limit,
      }),
    ]);
    return {
      items: rows.map(({ _count, ...supplier }) => this.serialize({
        ...supplier,
        batchCount: _count.purchaseBatches,
        claimCount: _count.supplierReturns,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async get(id: string) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id }, include: supplierInclude });
    if (!supplier) throw new NotFoundException('Supplier not found.');
    const { _count, ...rest } = supplier;
    return this.serialize({ ...rest, batchCount: _count.purchaseBatches, claimCount: _count.supplierReturns });
  }

  async create(dto: CreateSupplierDto, actorId: string, req: ReqMeta) {
    let code = this.cleanCode(dto.code);
    if (code) {
      const clash = await this.prisma.supplier.findUnique({ where: { code } });
      if (clash) throw new ConflictException(`Supplier code "${code}" is already in use.`);
    } else {
      code = await this.generateCode();
    }
    const supplier = await this.prisma.supplier.create({
      data: {
        code,
        name: sanitizeText(dto.name, 120),
        type: dto.type ?? SupplierType.DEALER,
        contactPerson: dto.contactPerson ? sanitizeText(dto.contactPerson, 120) : null,
        phone: dto.phone ? sanitizeText(dto.phone, 40) : null,
        email: dto.email ? dto.email.trim().toLowerCase() : null,
        address: dto.address ? sanitizeText(dto.address, 300) : null,
        paymentTerms: dto.paymentTerms ? sanitizeText(dto.paymentTerms, 160) : null,
        returnWindowDays: dto.returnWindowDays ?? 7,
        warrantyDays: dto.warrantyDays ?? 0,
        warrantyTerms: dto.warrantyTerms ? sanitizeText(dto.warrantyTerms, 500) : null,
        notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
        isActive: dto.isActive ?? true,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'SUPPLIER_CREATED',
      entity: 'Supplier',
      entityId: supplier.id,
      description: `Created ${supplier.type.toLowerCase()} supplier "${supplier.name}"`,
      ...requestMeta(req),
    });
    return this.serialize(supplier);
  }

  async update(id: string, dto: UpdateSupplierDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.supplier.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Supplier not found.');
    let code: string | undefined;
    if (dto.code !== undefined) {
      const next = this.cleanCode(dto.code);
      if (!next) throw new BadRequestException('Supplier code cannot be empty.');
      if (next !== existing.code) {
        const clash = await this.prisma.supplier.findUnique({ where: { code: next } });
        if (clash) throw new ConflictException(`Supplier code "${next}" is already in use.`);
        code = next;
      }
    }
    const updated = await this.prisma.supplier.update({
      where: { id },
      data: {
        code,
        name: dto.name !== undefined ? sanitizeText(dto.name, 120) : undefined,
        type: dto.type,
        contactPerson: dto.contactPerson !== undefined ? (dto.contactPerson ? sanitizeText(dto.contactPerson, 120) : null) : undefined,
        phone: dto.phone !== undefined ? (dto.phone ? sanitizeText(dto.phone, 40) : null) : undefined,
        email: dto.email !== undefined ? (dto.email ? dto.email.trim().toLowerCase() : null) : undefined,
        address: dto.address !== undefined ? (dto.address ? sanitizeText(dto.address, 300) : null) : undefined,
        paymentTerms: dto.paymentTerms !== undefined ? (dto.paymentTerms ? sanitizeText(dto.paymentTerms, 160) : null) : undefined,
        returnWindowDays: dto.returnWindowDays,
        warrantyDays: dto.warrantyDays,
        warrantyTerms: dto.warrantyTerms !== undefined ? (dto.warrantyTerms ? sanitizeText(dto.warrantyTerms, 500) : null) : undefined,
        notes: dto.notes !== undefined ? (dto.notes ? sanitizeText(dto.notes, 500) : null) : undefined,
        isActive: dto.isActive,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'SUPPLIER_UPDATED',
      entity: 'Supplier',
      entityId: id,
      description: `Updated supplier "${updated.name}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    return this.serialize(updated);
  }

  async remove(id: string, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.supplier.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Supplier not found.');
    const [batches, claims] = await Promise.all([
      this.prisma.purchaseBatch.count({ where: { supplierId: id } }),
      this.prisma.supplierReturn.count({ where: { supplierId: id } }),
    ]);
    if (batches > 0 || claims > 0) {
      const updated = await this.prisma.supplier.update({ where: { id }, data: { isActive: false } });
      await this.audit.log({
        userId: actorId,
        action: 'SUPPLIER_DEACTIVATED',
        entity: 'Supplier',
        entityId: id,
        description: `Deactivated supplier "${existing.name}" (purchase/claim history kept)`,
        ...requestMeta(req),
      });
      return { success: true, deactivated: true, supplier: updated };
    }
    await this.prisma.supplier.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'SUPPLIER_DELETED',
      entity: 'Supplier',
      entityId: id,
      description: `Deleted supplier "${existing.name}"`,
      ...requestMeta(req),
    });
    return { success: true, deactivated: false };
  }
}
