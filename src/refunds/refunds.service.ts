import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, RefundMethod, ReturnResolution, ReturnStatus, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, roundMoney, sanitizeText } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateRefundDto } from './dto/refund.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const refundInclude = {
  order: { select: { id: true, orderNumber: true, userId: true, totalAmount: true, currency: true } },
  returnRequest: { select: { id: true, returnNo: true, status: true, quantity: true, saleItemId: true } },
  creator: { select: { id: true, name: true, email: true, role: true } },
} satisfies Prisma.RefundInclude;

export function paymentMethodToRefundMethod(method: string | null | undefined): RefundMethod {
  if (method === 'CARD') return RefundMethod.CARD;
  if (method === 'BANK_TRANSFER') return RefundMethod.BANK;
  return RefundMethod.CASH;
}

export function canApproveRefundAboveThreshold(user: { role: Role; capabilities?: Role[] }): boolean {
  return user.role === Role.ADMIN || Boolean(user.capabilities?.includes(Role.ADMIN));
}

@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  refundThreshold(): number {
    const configured = Number(this.config.get('REFUND_APPROVAL_THRESHOLD') ?? 5000);
    return Number.isFinite(configured) && configured >= 0 ? configured : 5000;
  }

  private round(value: number): number {
    return roundMoney(value);
  }

  private serialize(row: Prisma.RefundGetPayload<{ include: typeof refundInclude }>) {
    return {
      ...row,
      amount: Number(row.amount),
      order: {
        ...row.order,
        totalAmount: Number(row.order.totalAmount),
      },
    };
  }

  /** Paid amount on an order (sum of PAID payments, falling back to totalAmount for paid orders). */
  async paidAmountForOrder(
    client: Prisma.TransactionClient | PrismaService,
    orderId: string,
  ): Promise<{ order: { id: string; orderNumber: string; totalAmount: number; paymentStatus: string; userId: string; currency: string }; paid: number; refunded: number }> {
    const order = await client.order.findUnique({
      where: { id: orderId },
      include: { payments: { select: { amount: true, status: true } } },
    });
    if (!order) throw new NotFoundException('Order not found.');
    const refunds = await client.refund.aggregate({ where: { orderId }, _sum: { amount: true } });
    const paidPayments = order.payments
      .filter((payment) => payment.status === 'PAID')
      .reduce((sum, payment) => sum + Number(payment.amount), 0);
    const paid = paidPayments > 0
      ? paidPayments
      : order.paymentStatus === 'PAID'
        ? Number(order.totalAmount)
        : 0;
    return {
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        totalAmount: Number(order.totalAmount),
        paymentStatus: order.paymentStatus,
        userId: order.userId,
        currency: order.currency,
      },
      paid: this.round(paid),
      refunded: this.round(Number(refunds._sum.amount ?? 0)),
    };
  }

  async create(dto: CreateRefundDto, actor: { id: string; role: Role; isMainAdmin?: boolean }, req: ReqMeta) {
    if (!dto.returnId && !dto.orderId) {
      throw new BadRequestException('Provide a returnId or an orderId for the refund.');
    }
    const amount = this.round(dto.amount);
    if (!(amount > 0)) throw new BadRequestException('Refund amount must be greater than zero.');
    const idempotencyKey = dto.idempotencyKey?.trim() || randomUUID();
    const threshold = this.refundThreshold();
    if (amount > threshold && !canApproveRefundAboveThreshold(actor)) {
      throw new ForbiddenException(
        `Refunds above ${threshold} require administrator approval.`,
      );
    }

    const existing = await this.prisma.refund.findUnique({ where: { idempotencyKey }, include: refundInclude });
    if (existing) {
      if (existing.returnId !== (dto.returnId ?? null) || existing.orderId !== (dto.orderId ?? existing.orderId) && dto.orderId) {
        throw new ConflictException('This idempotency key was already used for a different refund.');
      }
      return { refund: this.serialize(existing), idempotent: true };
    }

    const refund = await this.prisma.$transaction(
      async (tx) => {
        const returnRow = dto.returnId
          ? await tx.returnRequest.findUnique({
              where: { id: dto.returnId },
              include: {
                saleItem: { select: { id: true, unitPrice: true, name: true, sku: true } },
                refunds: { select: { amount: true } },
              },
            })
          : null;
        if (dto.returnId && !returnRow) throw new NotFoundException('Return request not found.');
        const orderId = returnRow?.saleId ?? dto.orderId!;
        if (dto.orderId && returnRow && returnRow.saleId !== dto.orderId) {
          throw new BadRequestException('The return does not belong to the selected order.');
        }
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId}::uuid FOR UPDATE`;
        if (returnRow) await tx.$queryRaw`SELECT id FROM "ReturnRequest" WHERE id = ${returnRow.id}::uuid FOR UPDATE`;

        const { order, paid, refunded } = await this.paidAmountForOrder(tx, orderId);
        // Orders can carry partial refunds after a full refund marked payments REFUNDED; the
        // original paid amount is then reconstructed from the order total when payments exist.
        let effectivePaid = paid;
        if (effectivePaid <= 0 && refunded > 0) effectivePaid = this.round(Number(order.totalAmount));
        if (effectivePaid <= 0) throw new BadRequestException('This order has no paid amount available for a refund.');
        const remainingOrder = this.round(effectivePaid - refunded);
        if (amount > remainingOrder + 0.001) {
          throw new BadRequestException(
            `Refund exceeds the remaining paid amount (${remainingOrder.toFixed(2)} ${order.currency}).`,
          );
        }

        if (returnRow) {
          const allowedStatuses: ReturnStatus[] = [ReturnStatus.INSPECTED, ReturnStatus.REFUNDED, ReturnStatus.CREDITED, ReturnStatus.CLOSED];
          if (!allowedStatuses.includes(returnRow.status)) {
            throw new BadRequestException('A return must be inspected before a refund can be issued.');
          }
          const due = this.round(Number(returnRow.saleItem.unitPrice) * returnRow.quantity);
          const prior = returnRow.refunds.reduce((sum, item) => sum + Number(item.amount), 0);
          if (prior + amount > due + 0.001) {
            throw new BadRequestException(
              `Refund exceeds the return value (${due.toFixed(2)}). Already refunded ${this.round(prior).toFixed(2)}.`,
            );
          }
        }

        const created = await tx.refund.create({
          data: {
            orderId,
            returnId: returnRow?.id ?? null,
            amount,
            method: dto.method,
            idempotencyKey,
            note: dto.note ? sanitizeText(dto.note, 500) : null,
            approvedBy: amount > threshold ? actor.id : null,
            createdById: actor.id,
          },
          include: refundInclude,
        });

        if (returnRow && returnRow.status === ReturnStatus.INSPECTED) {
          const to = returnRow.requestedResolution === ReturnResolution.REFUND || true
            ? ReturnStatus.REFUNDED
            : ReturnStatus.REFUNDED;
          await tx.returnRequest.update({
            where: { id: returnRow.id },
            data: { status: to, resolvedAt: new Date(), resolutionNote: dto.note ?? 'Refund issued' },
          });
          await tx.returnEvent.create({
            data: {
              returnId: returnRow.id,
              action: 'REFUNDED',
              fromStatus: ReturnStatus.INSPECTED,
              toStatus: to,
              note: `Refund of ${amount.toFixed(2)} via ${dto.method}${dto.note ? ` — ${dto.note}` : ''}`,
              actorId: actor.id,
            },
          });
        }

        const totalRefunded = this.round(refunded + amount);
        const paidBase = paid > 0 ? paid : Number(order.totalAmount);
        if (totalRefunded >= paidBase - 0.001) {
          await tx.payment.updateMany({
            where: { orderId, status: 'PAID' },
            data: { status: 'REFUNDED', refundedAt: new Date() },
          });
          await tx.order.update({ where: { id: orderId }, data: { paymentStatus: 'REFUNDED' } });
        }
        return created;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    await this.audit.log({
      userId: actor.id,
      action: 'REFUND_CREATED',
      entity: 'Refund',
      entityId: refund.id,
      description: `Refund ${amount.toFixed(2)} ${refund.order.currency} via ${dto.method} for order ${refund.order.orderNumber}`,
      metadata: { orderId: refund.orderId, returnId: refund.returnId, method: dto.method, amount },
      ...requestMeta(req),
    });
    const amountText = `${refund.order.currency === 'LKR' ? 'Rs' : refund.order.currency} ${amount.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    void this.notifications?.push({
      userIds: refund.order.userId,
      type: 'REFUND',
      title: `Refund issued · ${refund.order.orderNumber}`,
      body: `${amountText} was refunded via ${dto.method.toLowerCase().replace(/_/g, ' ')}${refund.returnRequest ? ` for return ${refund.returnRequest.returnNo}` : ''}.`,
      link: `/account/orders/${refund.orderId}`,
      data: { orderId: refund.orderId, refundId: refund.id, returnId: refund.returnId, amount, method: dto.method },
    });
    if (actor.id !== refund.order.userId) {
      void this.notifications?.push({
        userIds: actor.id,
        type: 'REFUND',
        title: `Refund recorded · ${refund.order.orderNumber}`,
        body: `${amountText} refunded via ${dto.method.toLowerCase().replace(/_/g, ' ')}.`,
        link: `/admin/orders/${refund.orderId}`,
        data: { orderId: refund.orderId, refundId: refund.id },
      });
    }
    return { refund: this.serialize(refund), idempotent: false };
  }

  async list(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const where: Prisma.RefundWhereInput = {};
    if (query.orderId) where.orderId = query.orderId;
    if (query.returnId) where.returnId = query.returnId;
    if (query.method && Object.values(RefundMethod).includes(query.method as RefundMethod)) {
      where.method = query.method as RefundMethod;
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
        { order: { orderNumber: { contains: q, mode: 'insensitive' } } },
        { returnRequest: { returnNo: { contains: q, mode: 'insensitive' } } },
        { note: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [total, rows, sum] = await Promise.all([
      this.prisma.refund.count({ where }),
      this.prisma.refund.findMany({
        where,
        include: refundInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.refund.aggregate({ where, _sum: { amount: true } }),
    ]);
    return {
      items: rows.map((row) => this.serialize(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: { totalRefunded: Number(sum._sum.amount ?? 0) },
      },
    };
  }

  async get(id: string) {
    const row = await this.prisma.refund.findUnique({ where: { id }, include: refundInclude });
    if (!row) throw new NotFoundException('Refund not found.');
    return this.serialize(row);
  }
}
