import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { OrderStatus, PaymentMethod, PaymentStatus, Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, sanitizeText } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { UpdatePaymentStatusDto } from './dto/payment.dto';

const paymentInclude = {
  order: {
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentStatus: true,
      subtotal: true,
      discountAmount: true,
      shippingAmount: true,
      taxAmount: true,
      totalAmount: true,
      currency: true,
      shippingAddress: true,
      billingAddress: true,
      notes: true,
      createdAt: true,
      user: { select: { id: true, name: true, email: true, phone: true } },
      items: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          productId: true,
          name: true,
          sku: true,
          variantName: true,
          imageUrl: true,
          unitPrice: true,
          totalPrice: true,
          quantity: true,
        },
      },
    },
  },
} satisfies Prisma.PaymentInclude;

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private serialize(payment: Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>) {
    const order = payment.order;
    return {
      ...payment,
      amount: Number(payment.amount),
      order: {
        ...order,
        subtotal: Number(order.subtotal),
        discountAmount: Number(order.discountAmount),
        shippingAmount: Number(order.shippingAmount),
        taxAmount: Number(order.taxAmount),
        totalAmount: Number(order.totalAmount),
        items: order.items.map((item) => ({
          ...item,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
        })),
      },
    };
  }

  async listAdmin(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const baseWhere: Prisma.PaymentWhereInput = {};
    if (query.method && Object.values(PaymentMethod).includes(query.method as PaymentMethod)) {
      baseWhere.method = query.method as PaymentMethod;
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      baseWhere.OR = [
        { reference: { contains: q, mode: 'insensitive' } },
        { transactionId: { contains: q, mode: 'insensitive' } },
        { proofNote: { contains: q, mode: 'insensitive' } },
        { order: { orderNumber: { contains: q, mode: 'insensitive' } } },
        { order: { user: { name: { contains: q, mode: 'insensitive' } } } },
        { order: { user: { email: { contains: q, mode: 'insensitive' } } } },
        { order: { user: { phone: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    const where: Prisma.PaymentWhereInput = { ...baseWhere };
    if (query.status && Object.values(PaymentStatus).includes(query.status as PaymentStatus)) {
      where.status = query.status as PaymentStatus;
    }
    const [total, payments, grouped] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        include: paymentInclude,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.payment.groupBy({
        by: ['status'],
        where: baseWhere,
        _count: { _all: true },
      }),
    ]);
    const counts: Record<PaymentStatus, number> = {
      PENDING: 0,
      PAID: 0,
      FAILED: 0,
      REFUNDED: 0,
    };
    for (const row of grouped) counts[row.status] = row._count._all;
    return {
      items: payments.map((payment) => this.serialize(payment)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit), counts },
    };
  }

  async updateStatus(
    id: string,
    dto: UpdatePaymentStatusDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const payment = await this.prisma.payment.findUnique({ where: { id }, include: paymentInclude });
    if (!payment) throw new NotFoundException('Payment not found.');
    if (payment.status === PaymentStatus.REFUNDED && dto.status !== PaymentStatus.REFUNDED) {
      throw new BadRequestException('A refunded payment cannot be changed to another status.');
    }
    if (dto.status === PaymentStatus.PAID && payment.status === PaymentStatus.PAID) {
      throw new BadRequestException('This payment is already marked as paid.');
    }

    const now = new Date();
    const rejectionReason =
      dto.rejectionReason !== undefined ? sanitizeText(dto.rejectionReason, 300) || null : undefined;
    const isBankTransfer = payment.method === PaymentMethod.BANK_TRANSFER;
    if (isBankTransfer) {
      if (dto.status === PaymentStatus.PAID && !payment.proofUrl) {
        throw new BadRequestException('A bank transfer cannot be approved until the customer uploads a payment proof.');
      }
      if (dto.status === PaymentStatus.PAID &&
          (payment.order.status === OrderStatus.CANCELLED || payment.order.status === OrderStatus.REFUNDED)) {
        throw new BadRequestException('This order is no longer active and cannot be marked as paid.');
      }
      if (dto.status === PaymentStatus.FAILED && !rejectionReason) {
        throw new BadRequestException('Add a short reason so the customer knows why the bank transfer was rejected.');
      }
      if (payment.status === PaymentStatus.PAID &&
          dto.status !== PaymentStatus.PAID &&
          dto.status !== PaymentStatus.REFUNDED) {
        throw new BadRequestException('A paid bank transfer cannot be changed here. Use the refund flow instead.');
      }
    }

    let orderConfirmed = false;
    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id },
        data: {
          status: dto.status,
          transactionId: dto.transactionId !== undefined ? sanitizeText(dto.transactionId, 120) || null : undefined,
          rejectionReason:
            dto.status === PaymentStatus.PAID
              ? null
              : dto.status === PaymentStatus.FAILED
                ? rejectionReason ?? null
                : dto.status === PaymentStatus.PENDING && isBankTransfer
                  ? null
                  : undefined,
          verifiedAt:
            isBankTransfer && (dto.status === PaymentStatus.PAID || dto.status === PaymentStatus.FAILED)
              ? now
              : isBankTransfer && dto.status === PaymentStatus.PENDING
                ? null
                : undefined,
          verifiedById:
            isBankTransfer && (dto.status === PaymentStatus.PAID || dto.status === PaymentStatus.FAILED)
              ? actorId
              : isBankTransfer && dto.status === PaymentStatus.PENDING
                ? null
                : undefined,
          paidAt: dto.status === PaymentStatus.PAID ? (payment.paidAt ?? now) : payment.paidAt,
          refundedAt: dto.status === PaymentStatus.REFUNDED ? now : payment.refundedAt,
        },
      });
      if (dto.status === PaymentStatus.PAID) {
        if (isBankTransfer && payment.order.status === OrderStatus.PENDING) {
          orderConfirmed = true;
          await tx.order.update({
            where: { id: payment.orderId },
            data: { paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED },
          });
        } else {
          await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PaymentStatus.PAID } });
        }
      } else if (dto.status === PaymentStatus.REFUNDED) {
        await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PaymentStatus.REFUNDED } });
      } else if (dto.status === PaymentStatus.FAILED && payment.order.paymentStatus === PaymentStatus.PENDING) {
        await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PaymentStatus.FAILED } });
      } else if (dto.status === PaymentStatus.PENDING && payment.order.paymentStatus === PaymentStatus.FAILED) {
        await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PaymentStatus.PENDING } });
      }
    });

    await this.audit.log({
      userId: actorId,
      action: 'PAYMENT_STATUS_UPDATED',
      entity: 'Payment',
      entityId: id,
      description: `Payment ${payment.reference ?? id} for order ${payment.order.orderNumber}: ${payment.status} -> ${dto.status}`,
      metadata: { from: payment.status, to: dto.status, transactionId: dto.transactionId, rejectionReason },
      ...requestMeta(req),
    });

    const amountText = Number(payment.amount).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (dto.status === PaymentStatus.PAID && isBankTransfer) {
      void this.notifications?.push({
        userIds: payment.order.user.id,
        type: 'ORDER',
        title: `Order confirmed · ${payment.order.orderNumber}`,
        body: orderConfirmed
          ? 'Your bank transfer was verified and your order is now confirmed. We will prepare it for processing.'
          : 'Your bank transfer was verified. Thank you!',
        link: `/account/orders/${payment.order.id}`,
        data: { orderId: payment.order.id, paymentId: payment.id, status: 'CONFIRMED' },
      });
    }
    const failureReason = rejectionReason ? ` Reason: ${rejectionReason}` : '';
    const copy = dto.status === PaymentStatus.PAID
      ? { title: `Payment received · ${payment.order.orderNumber}`, body: `Your payment of Rs ${amountText} has been confirmed.` }
      : dto.status === PaymentStatus.FAILED
        ? {
            title: `Payment failed · ${payment.order.orderNumber}`,
            body: isBankTransfer
              ? `We could not verify your bank transfer slip.${failureReason} Upload a new slip from your order page.`
              : `Your payment of Rs ${amountText} could not be completed. Please try again.`,
          }
        : dto.status === PaymentStatus.REFUNDED
          ? { title: `Payment refunded · ${payment.order.orderNumber}`, body: `Rs ${amountText} has been refunded to your original payment method.` }
          : { title: `Payment pending · ${payment.order.orderNumber}`, body: isBankTransfer ? 'Your bank transfer is back in the verification queue.' : `Your payment of Rs ${amountText} is pending confirmation.` };
    void this.notifications?.push({
      userIds: payment.order.user.id,
      type: dto.status === PaymentStatus.REFUNDED ? 'REFUND' : 'PAYMENT',
      title: copy.title,
      body: copy.body,
      link: `/account/orders/${payment.order.id}`,
      data: { orderId: payment.order.id, paymentId: payment.id, status: dto.status, amount: Number(payment.amount) },
    });

    const updated = await this.prisma.payment.findUnique({ where: { id }, include: paymentInclude });
    return updated ? this.serialize(updated) : null;
  }

  /** Cancels a pending order whose bank transfer was not received. Reuses the order cancellation flow. */
  async cancelUnpaidOrder(
    id: string,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const payment = await this.prisma.payment.findUnique({ where: { id }, include: paymentInclude });
    if (!payment) throw new NotFoundException('Payment not found.');
    if (payment.method !== PaymentMethod.BANK_TRANSFER) {
      throw new BadRequestException('Only bank transfer payments can be cancelled as unpaid.');
    }
    if (payment.status === PaymentStatus.PAID || payment.order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('This bank transfer is already marked as paid.');
    }
    if (payment.order.status === OrderStatus.CANCELLED) {
      return this.serialize(payment);
    }
    if (payment.order.status !== OrderStatus.PENDING) {
      throw new BadRequestException('Only pending orders can be cancelled as unpaid.');
    }

    await this.orders.updateStatus(
      payment.orderId,
      { status: OrderStatus.CANCELLED, note: 'Bank transfer not received. Order cancelled by finance.' },
      actorId,
      req,
    );
    const now = new Date();
    await this.prisma.payment.update({
      where: { id },
      data: {
        status: PaymentStatus.FAILED,
        rejectionReason: 'Bank transfer not received. Order cancelled.',
        verifiedAt: now,
        verifiedById: actorId,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'PAYMENT_UNPAID_ORDER_CANCELLED',
      entity: 'Payment',
      entityId: id,
      description: `Unpaid bank transfer for order ${payment.order.orderNumber} cancelled`,
      metadata: { orderId: payment.orderId, paymentId: id },
      ...requestMeta(req),
    });
    const updated = await this.prisma.payment.findUnique({ where: { id }, include: paymentInclude });
    return updated ? this.serialize(updated) : null;
  }
}
