import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  InspectionOutcome,
  Prisma,
  RefundMethod,
  ReturnReason,
  ReturnResolution,
  ReturnStatus,
  Role,
  StockUnitStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, roundMoney, sanitizeText } from '../common/utils/helpers';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { paymentMethodToRefundMethod, RefundsService } from '../refunds/refunds.service';
import {
  CloseReturnDto,
  CreateReturnDto,
  InspectReturnDto,
  ReceiveReturnDto,
  RejectReturnDto,
  ResolveReturnDto,
} from './dto/return.dto';
import {
  ACTIVE_RETURN_STATUSES,
  assertReturnTransition,
  RESOLUTION_TO_STATUS,
  RETURN_TRANSITIONS,
} from './returns.state';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };
type Actor = { id: string; role: Role; capabilities?: Role[]; isMainAdmin?: boolean };

const returnListInclude = {
  sale: { select: { id: true, orderNumber: true, status: true, paymentStatus: true, totalAmount: true, currency: true, createdAt: true } },
  saleItem: { select: { id: true, name: true, sku: true, variantName: true, quantity: true, unitPrice: true, totalPrice: true, productId: true, warehouseId: true, supplierId: true, purchaseBatchId: true, serialNo: true } },
  customer: { select: { id: true, name: true, email: true, phone: true } },
  handler: { select: { id: true, name: true } },
  refunds: { select: { id: true, amount: true, method: true, status: true, createdAt: true } },
} satisfies Prisma.ReturnRequestInclude;

type ReturnListRow = Prisma.ReturnRequestGetPayload<{ include: typeof returnListInclude }>;

@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
    private readonly refundsService: RefundsService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private hasRole(actor: Pick<Actor, 'role' | 'capabilities'>, ...roles: Role[]) {
    return roles.includes(actor.role) || roles.some((role) => actor.capabilities?.includes(role));
  }

  private isStaff(actor: Pick<Actor, 'role' | 'capabilities'>) {
    return this.hasRole(actor, Role.ADMIN, Role.STAFF);
  }

  private isFinance(actor: Pick<Actor, 'role' | 'capabilities'>) {
    return this.hasRole(actor, Role.FINANCE);
  }

  private returnWindowDays(): number {
    const value = Number(this.config.get('RETURN_WINDOW_DAYS') ?? 14);
    return Number.isFinite(value) && value >= 0 ? value : 14;
  }

  private warrantyDays(): number {
    const value = Number(this.config.get('WARRANTY_DAYS') ?? 30);
    return Number.isFinite(value) && value >= 0 ? value : 30;
  }

  private async generateReturnNo(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    for (let i = 0; i < 8; i += 1) {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const returnNo = `RET-${date}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const clash = await tx.returnRequest.findUnique({ where: { returnNo }, select: { id: true } });
      if (!clash) return returnNo;
    }
    return `RET-${Date.now().toString(36).toUpperCase()}`;
  }

  private async defaultWarehouseId(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    const warehouse =
      (await tx.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
      (await tx.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })) ??
      (await tx.warehouse.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
    if (!warehouse) throw new BadRequestException('Create a warehouse before processing returns.');
    return warehouse.id;
  }

  private serializeReturn(row: ReturnListRow & { supplier?: unknown; purchaseBatch?: unknown; events?: unknown[] }) {
    const refundTotal = row.refunds.reduce((sum, refund) => sum + Number(refund.amount), 0);
    return {
      ...row,
      sale: { ...row.sale, totalAmount: Number(row.sale.totalAmount) },
      saleItem: {
        ...row.saleItem,
        unitPrice: Number(row.saleItem.unitPrice),
        totalPrice: Number(row.saleItem.totalPrice),
      },
      refunds: row.refunds.map((refund) => ({ ...refund, amount: Number(refund.amount) })),
      refundedAmount: roundMoney(refundTotal),
      refundableValue: roundMoney(Number(row.saleItem.unitPrice) * row.quantity),
    };
  }

  private async loadSupplierMap(ids: Array<string | null | undefined>) {
    const unique = Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
    if (unique.length === 0) return new Map<string, { id: string; code: string; name: string; type: string }>();
    const rows = await this.prisma.supplier.findMany({
      where: { id: { in: unique } },
      select: { id: true, code: true, name: true, type: true },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private returnCopy(status: ReturnStatus, returnNo: string, note?: string | null): { title: string; body: string } {
    const tail = note ? ` ${note}` : '';
    switch (status) {
      case ReturnStatus.REQUESTED:
        return { title: `Return ${returnNo} requested`, body: `We received your return request.${tail}` };
      case ReturnStatus.APPROVED:
        return { title: `Return ${returnNo} approved`, body: `Your return was approved. Please send the item back.${tail}` };
      case ReturnStatus.REJECTED:
        return { title: `Return ${returnNo} rejected`, body: `Your return request was rejected.${tail}` };
      case ReturnStatus.RECEIVED:
        return { title: `Return ${returnNo} received`, body: `We received your item and will inspect it shortly.${tail}` };
      case ReturnStatus.INSPECTED:
        return { title: `Return ${returnNo} inspected`, body: `Inspection is complete and your return is being processed.${tail}` };
      case ReturnStatus.REFUNDED:
        return { title: `Refund issued · ${returnNo}`, body: `Your refund for return ${returnNo} has been issued.${tail}` };
      case ReturnStatus.REPLACED:
        return { title: `Replacement arranged · ${returnNo}`, body: `A replacement is being arranged for your return.${tail}` };
      case ReturnStatus.REPAIRED:
        return { title: `Item repaired · ${returnNo}`, body: `Your item has been repaired and is ready.${tail}` };
      case ReturnStatus.CREDITED:
        return { title: `Return ${returnNo} credited`, body: `Your return has been credited.${tail}` };
      case ReturnStatus.CLOSED:
        return { title: `Return ${returnNo} closed`, body: `Your return request is now closed.${tail}` };
      default:
        return { title: `Return ${returnNo} updated`, body: `There is a new update on your return.${tail}` };
    }
  }

  private async notify(row: { customer?: { id?: string; email: string | null; name: string } | null; id?: string; returnNo?: string }, returnNo: string, status: ReturnStatus, note?: string | null) {
    const copy = this.returnCopy(status, returnNo, note);
    const customerId = row.customer?.id ?? row.id;
    if (customerId) {
      void this.notifications?.push({
        userIds: customerId,
        type: status === ReturnStatus.REFUNDED ? 'REFUND' : 'RETURN',
        title: copy.title,
        body: copy.body,
        link: `/returns?return=${encodeURIComponent(row.returnNo ?? returnNo)}`,
        data: { returnNo, status },
      });
    }
    const email = row.customer?.email;
    if (!email) return;
    void this.mail
      .sendReturnStatusUpdate(email, row.customer?.name ?? 'Customer', returnNo, status, note)
      .catch(() => undefined);
  }

  async create(dto: CreateReturnDto, actor: Actor, req: ReqMeta) {
    const staff = this.isStaff(actor);
    const customerId = staff && dto.customerId ? dto.customerId : actor.id;
    if (!staff && dto.customerId && dto.customerId !== actor.id) {
      throw new ForbiddenException('You can only create returns for your own orders.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const saleItem = await tx.orderItem.findUnique({
        where: { id: dto.saleItemId },
        include: {
          order: {
            include: {
              payments: { select: { method: true, status: true, amount: true } },
            },
          },
          returnRequests: { select: { quantity: true, status: true } },
        },
      });
      if (!saleItem) throw new NotFoundException('Sale item not found.');
      const saleSupplier = saleItem.supplierId
        ? await tx.supplier.findUnique({ where: { id: saleItem.supplierId }, select: { id: true, name: true, warrantyDays: true } })
        : null;
      if (dto.saleId && dto.saleId !== saleItem.orderId) {
        throw new BadRequestException('The selected sale item does not belong to this sale.');
      }
      const order = saleItem.order;
      if (order.userId !== customerId) {
        throw new ForbiddenException('This sale does not belong to the selected customer.');
      }
      if (['PENDING', 'CANCELLED', 'REFUNDED'].includes(order.status)) {
        throw new BadRequestException(`Returns cannot be created for an order that is ${order.status.toLowerCase()}.`);
      }
      if (!staff && order.status !== 'DELIVERED' && !(dto.reason === ReturnReason.DAMAGED_IN_TRANSIT && order.status === 'SHIPPED')) {
        throw new BadRequestException('Only delivered orders can be returned.');
      }

      // Atomic-ish guard against concurrent return creation for the same sale item.
      await tx.$executeRaw`SELECT id FROM "OrderItem" WHERE id = ${saleItem.id}::uuid FOR UPDATE`;

      const requestedQty = Math.max(1, Math.floor(dto.quantity ?? 1));
      const alreadyReturned = saleItem.returnRequests
        .filter((row) => ACTIVE_RETURN_STATUSES.includes(row.status))
        .reduce((sum, row) => sum + row.quantity, 0);
      if (alreadyReturned + requestedQty > saleItem.quantity) {
        throw new BadRequestException(
          `Only ${Math.max(0, saleItem.quantity - alreadyReturned)} unit${saleItem.quantity - alreadyReturned === 1 ? '' : 's'} of "${saleItem.name}" remain eligible for return.`,
        );
      }

      const baseDate = order.deliveredAt ?? order.createdAt;
      const elapsedDays = Math.floor((Date.now() - new Date(baseDate).getTime()) / 86_400_000);
      const isWarrantyReason = dto.reason === ReturnReason.DEFECTIVE || dto.reason === ReturnReason.WARRANTY;
      const supplierWarranty = saleSupplier?.warrantyDays ?? 0;
      const windowDays = isWarrantyReason ? Math.max(this.warrantyDays(), supplierWarranty) : this.returnWindowDays();
      if (elapsedDays > windowDays) {
        throw new BadRequestException(
          isWarrantyReason
            ? `The warranty window (${windowDays} days) for this item has expired.`
            : `The return window (${windowDays} days) for this order has expired.`,
        );
      }

      const resolvedSerial = (dto.serialNo?.trim() || saleItem.serialNo || '').toUpperCase() || null;
      if (resolvedSerial) {
        const unit = await tx.stockUnit.findUnique({ where: { serialNo: resolvedSerial } });
        if (unit && unit.productId !== saleItem.productId) {
          throw new BadRequestException('The serial / IMEI does not match the returned product.');
        }
        if (unit?.returnId) {
          const existingReturn = await tx.returnRequest.findUnique({ where: { id: unit.returnId }, select: { status: true } });
          if (existingReturn && ACTIVE_RETURN_STATUSES.includes(existingReturn.status)) {
            throw new ConflictException('This serial / IMEI has already been used in another return.');
          }
        }
      }

      const supplierId = staff && dto.supplierId ? dto.supplierId : (saleItem.supplierId ?? null);
      let stockLotId = staff && dto.stockLotId ? dto.stockLotId : (saleItem.stockLotId ?? null);
      if (dto.stockLotId) {
        const lot = await tx.stockLot.findUnique({ where: { id: dto.stockLotId } });
        if (!lot) throw new BadRequestException('Selected purchase batch / lot does not exist.');
        stockLotId = lot.id;
      }
      if (supplierId) {
        const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { id: true } });
        if (!supplier) throw new BadRequestException('Selected supplier does not exist.');
      }

      const returnNo = await this.generateReturnNo(tx);
      const row = await tx.returnRequest.create({
        data: {
          returnNo,
          saleId: saleItem.orderId,
          saleItemId: saleItem.id,
          customerId,
          quantity: requestedQty,
          reason: dto.reason,
          description: dto.description ? sanitizeText(dto.description, 1000) : null,
          photos: (dto.photos ?? []).map((url) => url.trim()).filter(Boolean).slice(0, 6),
          requestedResolution: dto.requestedResolution ?? ReturnResolution.REFUND,
          supplierId,
          purchaseBatchId: saleItem.purchaseBatchId ?? null,
          stockLotId,
          serialNo: resolvedSerial,
          handledBy: staff ? actor.id : null,
          events: {
            create: {
              action: 'REQUESTED',
              toStatus: ReturnStatus.REQUESTED,
              note: 'Return request created',
              actorId: actor.id,
            },
          },
        },
        include: returnListInclude,
      });
      return row;
    });

    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_CREATED',
      entity: 'ReturnRequest',
      entityId: created.id,
      description: `Return ${created.returnNo} requested for ${created.saleItem.name} (${created.reason})`,
      metadata: { saleId: created.saleId, saleItemId: created.saleItemId, quantity: created.quantity, supplierId: created.supplierId },
      ...requestMeta(req),
    });
    void this.notify(created, created.returnNo, ReturnStatus.REQUESTED, 'We have received your return request.');
    void this.notifications?.notifyAdmins({
      type: 'RETURN',
      title: `New return ${created.returnNo}`,
      body: `${created.customer?.name ?? 'A customer'} requested a return for ${created.saleItem.name} (${created.reason.toLowerCase().replace(/_/g, ' ')}).`,
      link: `/returns?return=${encodeURIComponent(created.returnNo)}`,
      imageUrl: (created.saleItem as { imageUrl?: string | null }).imageUrl ?? null,
      data: { returnId: created.id, returnNo: created.returnNo },
    });
    return this.get(created.id, actor);
  }

  async eligibleItems(query: Record<string, string | undefined>, actor: Actor) {
    const staff = this.isStaff(actor) || this.isFinance(actor);
    const where: Prisma.OrderWhereInput = {
      status: { in: ['DELIVERED', 'SHIPPED'] },
      ...(staff ? {} : { userId: actor.id }),
    };
    const orders = await this.prisma.order.findMany({
      where,
      orderBy: [{ deliveredAt: 'desc' }, { createdAt: 'desc' }],
      take: 60,
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        items: {
          include: {
            returnRequests: { select: { quantity: true, status: true } },
            supplier: { select: { id: true, code: true, name: true } },
            purchaseBatch: { select: { id: true, batchNo: true } },
          },
        },
      },
    });
    const term = (query.search || '').trim().toLowerCase().slice(0, 100);
    const items = orders.flatMap((order) =>
      order.items.map((item) => {
        const usedQty = item.returnRequests
          .filter((row) => ACTIVE_RETURN_STATUSES.includes(row.status))
          .reduce((sum, row) => sum + row.quantity, 0);
        const returnableQty = Math.max(0, item.quantity - usedQty);
        return {
          saleId: order.id,
          orderNumber: order.orderNumber,
          orderStatus: order.status,
          deliveredAt: order.deliveredAt,
          customer: order.user,
          saleItemId: item.id,
          name: item.name,
          sku: item.sku,
          variantName: item.variantName,
          imageUrl: item.imageUrl,
          quantity: item.quantity,
          returnedQty: usedQty,
          returnableQty,
          unitPrice: Number(item.unitPrice),
          serialNo: item.serialNo,
          supplier: item.supplier,
          purchaseBatch: item.purchaseBatch,
        };
      }),
    ).filter((item) => {
      if (item.returnableQty <= 0) return false;
      if (!term) return true;
      return [item.orderNumber, item.name, item.sku, item.variantName, item.serialNo, item.customer.name, item.customer.email, item.supplier?.name]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term));
    });
    return { items: items.slice(0, Number(query.limit) || 60) };
  }

  async list(query: Record<string, string | undefined>, actor: Actor) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.ReturnRequestWhereInput = {};
    const and: Prisma.ReturnRequestWhereInput[] = [];
    if (!this.isStaff(actor) && !this.isFinance(actor)) {
      and.push({ customerId: actor.id });
    } else if (query.customerId) {
      and.push({ customerId: query.customerId });
    }
    if (query.status && Object.values(ReturnStatus).includes(query.status as ReturnStatus)) {
      and.push({ status: query.status as ReturnStatus });
    }
    if (query.reason && Object.values(ReturnReason).includes(query.reason as ReturnReason)) {
      and.push({ reason: query.reason as ReturnReason });
    }
    if (query.supplierId) and.push({ supplierId: query.supplierId });
    if (query.saleId) and.push({ saleId: query.saleId });
    if (query.productId) and.push({ saleItem: { productId: query.productId } });
    if (query.serialNo) and.push({ serialNo: { contains: query.serialNo.trim().toUpperCase() } });
    if (query.from || query.to) {
      and.push({
        createdAt: {
          ...(query.from ? { gte: new Date(query.from) } : {}),
          ...(query.to ? { lte: new Date(`${query.to}T23:59:59.999Z`) } : {}),
        },
      });
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      and.push({
        OR: [
          { returnNo: { contains: q, mode: 'insensitive' } },
          { serialNo: { contains: q.toUpperCase(), mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { sale: { orderNumber: { contains: q, mode: 'insensitive' } } },
          { customer: { name: { contains: q, mode: 'insensitive' } } },
          { customer: { email: { contains: q, mode: 'insensitive' } } },
          { customer: { phone: { contains: q, mode: 'insensitive' } } },
          { saleItem: { name: { contains: q, mode: 'insensitive' } } },
          { saleItem: { sku: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }
    if (and.length) where.AND = and;

    const [total, rows, statusGroups] = await Promise.all([
      this.prisma.returnRequest.count({ where }),
      this.prisma.returnRequest.findMany({
        where,
        include: returnListInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.returnRequest.groupBy({
        by: ['status'],
        where: { ...(this.isStaff(actor) || this.isFinance(actor) ? {} : { customerId: actor.id }) },
        _count: { _all: true },
      }),
    ]);
    const suppliers = await this.loadSupplierMap(rows.map((row) => row.supplierId));
    const counts: Record<string, number> = {};
    for (const status of Object.values(ReturnStatus)) counts[status] = 0;
    for (const group of statusGroups) counts[group.status] = group._count._all;

    return {
      items: rows.map((row) => ({
        ...this.serializeReturn(row),
        supplier: row.supplierId ? suppliers.get(row.supplierId) ?? null : null,
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) },
      },
    };
  }

  async get(id: string, actor: Actor) {
    const row = await this.prisma.returnRequest.findUnique({
      where: { id },
      include: {
        ...returnListInclude,
        events: { orderBy: { createdAt: 'asc' } },
        supplierReturnItems: {
          select: {
            id: true,
            quantity: true,
            expectedCredit: true,
            actualCredit: true,
            supplierReturn: { select: { id: true, claimNo: true, status: true, supplierId: true } },
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Return request not found.');
    if (!this.isStaff(actor) && !this.isFinance(actor) && row.customerId !== actor.id) {
      throw new ForbiddenException('You do not have access to this return.');
    }
    const [supplier, purchaseBatch, stockLot, actorRows, serialUnit] = await Promise.all([
      row.supplierId
        ? this.prisma.supplier.findUnique({
            where: { id: row.supplierId },
            select: {
              id: true,
              code: true,
              name: true,
              type: true,
              contactPerson: true,
              phone: true,
              email: true,
              address: true,
              paymentTerms: true,
              warrantyDays: true,
              warrantyTerms: true,
              returnWindowDays: true,
              notes: true,
            },
          })
        : Promise.resolve(null),
      row.purchaseBatchId
        ? this.prisma.purchaseBatch.findUnique({ where: { id: row.purchaseBatchId }, select: { id: true, batchNo: true, invoiceNo: true, receivedAt: true, supplierId: true } })
        : Promise.resolve(null),
      row.stockLotId
        ? this.prisma.stockLot.findUnique({ where: { id: row.stockLotId }, select: { id: true, batchId: true, batchItemId: true, unitCost: true, quantity: true, remainingQty: true } })
        : Promise.resolve(null),
      this.prisma.user.findMany({
        where: { id: { in: Array.from(new Set(row.events.map((event) => event.actorId).filter((value): value is string => Boolean(value)))) } },
        select: { id: true, name: true, role: true },
      }),
      row.serialNo ? this.prisma.stockUnit.findUnique({ where: { serialNo: row.serialNo }, include: { supplier: { select: { id: true, name: true } }, batchItem: { include: { batch: { select: { batchNo: true, id: true } } } } } }) : Promise.resolve(null),
    ]);
    const actors = new Map(actorRows.map((entry) => [entry.id, entry]));
    const { events, ...rest } = row;
    return {
      ...this.serializeReturn(rest as ReturnListRow),
      supplier,
      purchaseBatch,
      stockLot: stockLot ? { ...stockLot, unitCost: Number(stockLot.unitCost) } : null,
      stockUnit: serialUnit
        ? {
            id: serialUnit.id,
            serialNo: serialUnit.serialNo,
            status: serialUnit.status,
            supplier: serialUnit.supplier,
            batchNo: serialUnit.batchItem?.batch?.batchNo ?? null,
          }
        : null,
      events: events.map((event) => ({
        ...event,
        actor: event.actorId ? actors.get(event.actorId) ?? null : null,
      })),
      supplierReturnItems: row.supplierReturnItems.map((item) => ({
        ...item,
        expectedCredit: Number(item.expectedCredit),
        actualCredit: Number(item.actualCredit),
      })),
    };
  }

  private async getRowForAction(id: string) {
    const row = await this.prisma.returnRequest.findUnique({
      where: { id },
      include: {
        ...returnListInclude,
        events: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!row) throw new NotFoundException('Return request not found.');
    return row;
  }

  private async transition(
    id: string,
    actor: Actor,
    opts: {
      to: ReturnStatus;
      action: string;
      note?: string | null;
      data?: Prisma.ReturnRequestUncheckedUpdateInput;
      extra?: (tx: Prisma.TransactionClient, current: Awaited<ReturnType<ReturnsService['getRowForAction']>>) => Promise<void>;
    },
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ReturnRequest" WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.returnRequest.findUnique({
        where: { id },
        include: returnListInclude,
      });
      if (!current) throw new NotFoundException('Return request not found.');
      assertReturnTransition(current.status, opts.to);
      if (opts.extra) await opts.extra(tx, current as never);
      const row = await tx.returnRequest.update({
        where: { id },
        data: {
          status: opts.to,
          ...((opts.data ?? {}) as Prisma.ReturnRequestUncheckedUpdateInput),
        },
        include: returnListInclude,
      });
      await tx.returnEvent.create({
        data: {
          returnId: id,
          action: opts.action,
          fromStatus: current.status,
          toStatus: opts.to,
          note: opts.note ?? null,
          actorId: actor.id,
        },
      });
      return row;
    });
    return updated;
  }

  async approve(id: string, actor: Actor, dto: { note?: string }, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can approve returns.');
    const existing = await this.getRowForAction(id);
    if (existing.status !== ReturnStatus.REQUESTED) {
      throw new BadRequestException(`Only REQUESTED returns can be approved (current: ${existing.status}).`);
    }
    await this.transition(id, actor, {
      to: ReturnStatus.APPROVED,
      action: 'APPROVED',
      note: dto.note ? sanitizeText(dto.note, 500) : 'Return approved',
      data: { handledBy: actor.id },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_APPROVED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} approved`,
      ...requestMeta(req),
    });
    void this.notify({ customer: existing.customer }, existing.returnNo, ReturnStatus.APPROVED, dto.note ?? 'Your return has been approved. Please send the item back.');
    return this.get(id, actor);
  }

  async reject(id: string, actor: Actor, dto: RejectReturnDto, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can reject returns.');
    const existing = await this.getRowForAction(id);
    const note = dto.note ? sanitizeText(dto.note, 500) : 'Return rejected';
    await this.transition(id, actor, {
      to: ReturnStatus.REJECTED,
      action: 'REJECTED',
      note,
      data: { handledBy: actor.id, resolutionNote: note },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_REJECTED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} rejected`,
      metadata: { note },
      ...requestMeta(req),
    });
    void this.notify({ customer: existing.customer }, existing.returnNo, ReturnStatus.REJECTED, note);
    return this.get(id, actor);
  }

  async receive(id: string, actor: Actor, dto: ReceiveReturnDto, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can receive returns.');
    const existing = await this.getRowForAction(id);
    const condition = dto.conditionOnReceipt ? sanitizeText(dto.conditionOnReceipt, 300) : null;
    await this.transition(id, actor, {
      to: ReturnStatus.RECEIVED,
      action: 'RECEIVED',
      note: dto.note ? sanitizeText(dto.note, 500) : 'Item received at warehouse',
      data: {
        handledBy: actor.id,
        receivedAt: new Date(),
        ...(condition ? { conditionOnReceipt: condition } : {}),
      },
      extra: async (tx, current) => {
        await tx.orderItem.update({
          where: { id: current.saleItemId },
          data: { returnedQty: { increment: current.quantity } },
        });
        if (current.serialNo) {
          await tx.stockUnit.updateMany({
            where: { serialNo: current.serialNo },
            data: { returnId: current.id },
          });
        }
      },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_RECEIVED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} received`,
      ...requestMeta(req),
    });
    void this.notify({ customer: existing.customer }, existing.returnNo, ReturnStatus.RECEIVED, 'We have received your returned item for inspection.');
    return this.get(id, actor);
  }

  async inspect(id: string, actor: Actor, dto: InspectReturnDto, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can inspect returns.');
    const existing = await this.getRowForAction(id);
    if (existing.status !== ReturnStatus.RECEIVED) {
      throw new BadRequestException(`Only RECEIVED returns can be inspected (current: ${existing.status}).`);
    }
    const notes = dto.notes ? sanitizeText(dto.notes, 500) : null;
    const supplierId = dto.supplierId ?? existing.supplierId ?? existing.saleItem.supplierId ?? null;
    if (dto.supplierId) {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: dto.supplierId }, select: { id: true } });
      if (!supplier) throw new BadRequestException('Selected supplier does not exist.');
    }
    const serialNo = dto.serialNo?.trim().toUpperCase() || existing.serialNo || existing.saleItem.serialNo || null;

    await this.transition(id, actor, {
      to: ReturnStatus.INSPECTED,
      action: 'INSPECTED',
      note: `Inspection outcome: ${dto.outcome}${notes ? ` — ${notes}` : ''}`,
      data: {
        handledBy: actor.id,
        inspectedAt: new Date(),
        inspectionOutcome: dto.outcome,
        inspectionNotes: notes,
        ...(supplierId ? { supplierId } : {}),
        ...(serialNo ? { serialNo } : {}),
      },
      extra: async (tx, current) => {
        await this.applyInspectionStock(tx, current, dto.outcome, supplierId, serialNo);
      },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_INSPECTED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} inspected: ${dto.outcome}`,
      metadata: { outcome: dto.outcome, supplierId, serialNo },
      ...requestMeta(req),
    });
    void this.notify(
      { customer: existing.customer },
      existing.returnNo,
      ReturnStatus.INSPECTED,
      `Inspection outcome: ${dto.outcome.toLowerCase().replace(/_/g, ' ')}${notes ? ` — ${notes}` : ''}.`,
    );
    return this.get(id, actor);
  }

  private async applyInspectionStock(
    tx: Prisma.TransactionClient,
    current: Awaited<ReturnType<ReturnsService['getRowForAction']>>,
    outcome: InspectionOutcome,
    supplierId: string | null,
    serialNo: string | null,
  ) {
    void supplierId;
    const qty = current.quantity;
    const saleItem = await tx.orderItem.findUnique({
      where: { id: current.saleItemId },
      select: { productId: true, variantId: true, warehouseId: true, stockLotId: true },
    });
    if (!saleItem) throw new NotFoundException('Sale item not found.');
    const warehouseId = saleItem.warehouseId ?? await this.defaultWarehouseId(tx);
    let inventory = await tx.inventory.findFirst({
      where: { productId: saleItem.productId, variantId: saleItem.variantId, warehouseId },
    });
    const resellable = outcome === InspectionOutcome.RESELLABLE;
    if (!inventory) {
      inventory = await tx.inventory.create({
        data: {
          productId: saleItem.productId,
          variantId: saleItem.variantId,
          warehouseId,
          quantity: resellable ? qty : 0,
          defectiveQuantity: resellable ? 0 : qty,
          lowStockThreshold: 5,
        },
      });
    } else if (resellable) {
      await tx.inventory.update({
        where: { id: inventory.id },
        data: { quantity: { increment: qty } },
      });
    } else {
      await tx.inventory.update({
        where: { id: inventory.id },
        data: { defectiveQuantity: { increment: qty } },
      });
    }

    if (resellable && current.stockLotId) {
      const lot = await tx.stockLot.findUnique({ where: { id: current.stockLotId }, select: { id: true, quantity: true, remainingQty: true } });
      if (lot) {
        const next = Math.min(lot.quantity, lot.remainingQty + qty);
        await tx.stockLot.update({ where: { id: lot.id }, data: { remainingQty: next } });
      }
    }

    if (serialNo) {
      const unitStatus = resellable
        ? StockUnitStatus.IN_STOCK
        : outcome === InspectionOutcome.DEFECTIVE_SUPPLIER_FAULT
          ? StockUnitStatus.DEFECTIVE
          : StockUnitStatus.SCRAP;
      await tx.stockUnit.updateMany({
        where: { serialNo },
        data: {
          status: unitStatus,
          returnId: current.id,
          ...(resellable ? { warehouseId, orderItemId: null } : {}),
        },
      });
    }
    void supplierId;
    void inventory;
  }

  async resolve(id: string, actor: Actor, dto: ResolveReturnDto, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can resolve returns.');
    const existing = await this.getRowForAction(id);
    if (existing.status === ReturnStatus.INSPECTED && !existing.inspectionOutcome) {
      throw new BadRequestException('Inspect the return before resolving it.');
    }
    const resolution = dto.resolution ?? existing.requestedResolution;
    const target = RESOLUTION_TO_STATUS[resolution];

    if (resolution === ReturnResolution.REFUND) {
      if (existing.status === ReturnStatus.INSPECTED) {
        const priorRefunds = existing.refunds.reduce((sum, refund) => sum + Number(refund.amount), 0);
        const due = roundMoney(Number(existing.saleItem.unitPrice) * existing.quantity);
        const amount = dto.refundAmount ? roundMoney(Number(dto.refundAmount)) : roundMoney(Math.max(0, due - priorRefunds));
        if (amount > 0) {
          const paidMethod = await this.prisma.payment.findFirst({ where: { orderId: existing.saleId }, orderBy: { createdAt: 'desc' }, select: { method: true } });
          await this.refundsService.create(
            {
              returnId: existing.id,
              orderId: existing.saleId,
              amount,
              method: dto.refundMethod ?? paymentMethodToRefundMethod(paidMethod?.method),
              idempotencyKey: dto.idempotencyKey ?? `return:${existing.id}:resolve`,
              note: dto.note,
            },
            actor,
            req,
          );
          return this.get(id, actor);
        }
        // Zero remaining value: close out as refunded without extra money movement.
        await this.transition(id, actor, {
          to: ReturnStatus.REFUNDED,
          action: 'REFUNDED',
          note: dto.note ? sanitizeText(dto.note, 500) : 'Resolved with no additional refund due',
          data: { resolvedAt: new Date(), resolutionNote: dto.note ? sanitizeText(dto.note, 500) : null, handledBy: actor.id },
        });
        return this.get(id, actor);
      }
      if (existing.status === ReturnStatus.REFUNDED || existing.status === ReturnStatus.CLOSED) {
        return this.get(id, actor);
      }
      throw new BadRequestException(`Return cannot be resolved from ${existing.status}.`);
    }

    const note = dto.note ? sanitizeText(dto.note, 500) : null;
    await this.transition(id, actor, {
      to: target,
      action: target,
      note: note ?? `Resolved as ${resolution}`,
      data: { resolvedAt: new Date(), resolutionNote: note, handledBy: actor.id },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_RESOLVED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} resolved as ${resolution}`,
      ...requestMeta(req),
    });
    void this.notify({ customer: existing.customer }, existing.returnNo, target, note ?? `Your return has been resolved: ${resolution.toLowerCase()}.`);
    return this.get(id, actor);
  }

  async close(id: string, actor: Actor, dto: CloseReturnDto, req: ReqMeta) {
    if (!this.isStaff(actor)) throw new ForbiddenException('Only staff or administrators can close returns.');
    const existing = await this.getRowForAction(id);
    await this.transition(id, actor, {
      to: ReturnStatus.CLOSED,
      action: 'CLOSED',
      note: dto.note ? sanitizeText(dto.note, 500) : 'Return closed',
      data: { closedAt: new Date(), handledBy: actor.id },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'RETURN_CLOSED',
      entity: 'ReturnRequest',
      entityId: id,
      description: `Return ${existing.returnNo} closed`,
      ...requestMeta(req),
    });
    return this.get(id, actor);
  }

  /** Supplier defect dashboard: all defective returns + open claim / credit totals for one supplier. */
  async supplierDefects(supplierId: string, query: Record<string, string | undefined>) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new NotFoundException('Supplier not found.');
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.ReturnRequestWhereInput = {
      supplierId,
      inspectionOutcome: { in: [InspectionOutcome.DEFECTIVE_SUPPLIER_FAULT, InspectionOutcome.SCRAP] },
    };
    if (query.outcome && Object.values(InspectionOutcome).includes(query.outcome as InspectionOutcome)) {
      where.inspectionOutcome = query.outcome as InspectionOutcome;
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
        { returnNo: { contains: q, mode: 'insensitive' } },
        { sale: { orderNumber: { contains: q, mode: 'insensitive' } } },
        { saleItem: { name: { contains: q, mode: 'insensitive' } } },
        { saleItem: { sku: { contains: q, mode: 'insensitive' } } },
        { serialNo: { contains: q.toUpperCase(), mode: 'insensitive' } },
      ];
    }
    const [total, rows, claims, defectGroups, purchased] = await Promise.all([
      this.prisma.returnRequest.count({ where }),
      this.prisma.returnRequest.findMany({
        where,
        include: returnListInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.supplierReturn.findMany({
        where: { supplierId },
        include: {
          items: {
            include: {
              returnRequest: {
                include: returnListInclude,
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.returnRequest.groupBy({
        by: ['inspectionOutcome'],
        where: { supplierId, inspectionOutcome: { not: null } },
        _count: { _all: true },
        _sum: { quantity: true },
      }),
      this.prisma.stockLot.aggregate({ where: { supplierId }, _sum: { quantity: true } }),
    ]);
    const purchasedQty = Number(purchased._sum.quantity ?? 0);
    const defectiveQty = defectGroups
      .filter((group) => group.inspectionOutcome === InspectionOutcome.DEFECTIVE_SUPPLIER_FAULT)
      .reduce((sum, group) => sum + Number(group._sum.quantity ?? 0), 0);
    const scrapQty = defectGroups
      .filter((group) => group.inspectionOutcome === InspectionOutcome.SCRAP || group.inspectionOutcome === InspectionOutcome.DAMAGED_BY_CUSTOMER)
      .reduce((sum, group) => sum + Number(group._sum.quantity ?? 0), 0);
    const openClaims = claims.filter((claim) => ['DRAFT', 'SENT', 'ACCEPTED'].includes(claim.status));
    const claimExpected = openClaims.reduce((sum, claim) => sum + Number(claim.expectedCredit), 0);
    const claimActual = openClaims.reduce((sum, claim) => sum + Number(claim.actualCredit), 0);
    const totalExpected = claims.reduce((sum, claim) => sum + Number(claim.expectedCredit), 0);
    const totalActual = claims.reduce((sum, claim) => sum + Number(claim.actualCredit), 0);
    return {
      supplier: {
        id: supplier.id,
        code: supplier.code,
        name: supplier.name,
        type: supplier.type,
        returnWindowDays: supplier.returnWindowDays,
        warrantyDays: supplier.warrantyDays,
      },
      summary: {
        purchasedUnits: purchasedQty,
        defectiveUnits: defectiveQty,
        scrapUnits: scrapQty,
        defectRate: purchasedQty > 0 ? Math.round((defectiveQty / purchasedQty) * 10000) / 100 : 0,
        openClaims: openClaims.length,
        totalClaims: claims.length,
        claimValueOpen: roundMoney(claimExpected - claimActual),
        creditDue: roundMoney(Math.max(0, totalExpected - totalActual)),
        expectedCreditTotal: roundMoney(totalExpected),
        actualCreditTotal: roundMoney(totalActual),
      },
      items: rows.map((row) => this.serializeReturn(row)),
      claims: claims.map((claim) => ({
        id: claim.id,
        claimNo: claim.claimNo,
        status: claim.status,
        expectedCredit: Number(claim.expectedCredit),
        actualCredit: Number(claim.actualCredit),
        createdAt: claim.createdAt,
        sentAt: claim.sentAt,
        acceptedAt: claim.acceptedAt,
        resolvedAt: claim.resolvedAt,
        items: claim.items.map((item) => ({
          id: item.id,
          quantity: item.quantity,
          unitCost: Number(item.unitCost),
          expectedCredit: Number(item.expectedCredit),
          actualCredit: Number(item.actualCredit),
          returnRequest: item.returnRequest ? this.serializeReturn(item.returnRequest) : null,
        })),
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }
}
