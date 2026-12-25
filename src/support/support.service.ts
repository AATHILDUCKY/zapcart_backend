import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  ReturnReason,
  ReturnResolution,
  ReturnStatus,
  Role,
  SupportTicketPriority,
  SupportTicketStatus,
  SupportTicketType,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { Observable, Subject } from 'rxjs';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, roundMoney, sanitizeText } from '../common/utils/helpers';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReturnsService } from '../returns/returns.service';
import { ACTIVE_RETURN_STATUSES } from '../returns/returns.state';
import {
  CreateSupportTicketDto,
  SendSupportMessageDto,
  SUPPORT_REASON_LABELS,
  SupportRefundReason,
  UpdateSupportTicketDto,
} from './dto/support.dto';

type ReqMeta = { ip?: string; headers?: Record<string, unknown> };
type Actor = { id: string; role: Role; capabilities?: Role[]; isMainAdmin?: boolean; name?: string; email?: string };

const ticketInclude = {
  order: {
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentStatus: true,
      currency: true,
      totalAmount: true,
      deliveredAt: true,
      createdAt: true,
      shippingAddress: true,
      payments: { select: { method: true, status: true, amount: true, paidAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
      delivery: {
        select: {
          status: true,
          deliveredAt: true,
          distanceKm: true,
          warehouse: { select: { id: true, name: true, code: true, city: true, location: true, phone: true } },
          partner: {
            select: {
              phone: true,
              vehicleType: true,
              zone: true,
              user: { select: { name: true, phone: true } },
            },
          },
        },
      },
      shipments: { select: { carrier: true, trackingNumber: true, deliveredAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
    },
  },
  orderItem: {
    select: {
      id: true,
      name: true,
      sku: true,
      variantName: true,
      imageUrl: true,
      quantity: true,
      unitPrice: true,
      totalPrice: true,
      returnedQty: true,
      serialNo: true,
      productId: true,
      orderId: true,
      warehouse: { select: { id: true, name: true, code: true, city: true, location: true, phone: true } },
    },
  },
  product: {
    select: {
      id: true,
      name: true,
      slug: true,
      sku: true,
      price: true,
      images: { select: { url: true, isPrimary: true }, orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
      shop: { select: { id: true, name: true, slug: true, phone: true, location: true } },
    },
  },
  returnRequest: {
    select: { id: true, returnNo: true, status: true, requestedResolution: true, createdAt: true },
  },
  requester: { select: { id: true, name: true, email: true, phone: true } },
  assignee: { select: { id: true, name: true, email: true, phone: true, role: true } },
  // Latest chat message for list previews (threads load the full history).
  messages: {
    orderBy: { createdAt: 'desc' },
    take: 1,
    include: { sender: { select: { id: true, name: true, role: true } } },
  },
} satisfies Prisma.SupportTicketInclude;

const ticketThreadInclude = {
  ...ticketInclude,
  events: {
    orderBy: { createdAt: 'asc' },
    include: { actor: { select: { id: true, name: true, role: true } } },
  },
  messages: {
    orderBy: { createdAt: 'asc' },
    include: { sender: { select: { id: true, name: true, role: true } } },
  },
} satisfies Prisma.SupportTicketInclude;

const contactSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
} satisfies Prisma.UserSelect;

type TicketRow = Prisma.SupportTicketGetPayload<{ include: typeof ticketInclude }>;

const STATUS_LABELS: Record<SupportTicketStatus, string> = {
  OPEN: 'Open',
  IN_REVIEW: 'In review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

const REASON_TO_RETURN: Partial<Record<SupportRefundReason, ReturnReason>> = {
  DAMAGED_ON_ARRIVAL: ReturnReason.DAMAGED_IN_TRANSIT,
  DEFECTIVE: ReturnReason.DEFECTIVE,
  WRONG_ITEM: ReturnReason.WRONG_ITEM,
  NOT_AS_DESCRIBED: ReturnReason.NOT_AS_DESCRIBED,
  CHANGED_MIND: ReturnReason.CHANGED_MIND,
};

type SupportStreamEvent = { ticketId: string; kind: string; at: string };

@Injectable()
export class SupportService {
  private readonly customerStreams = new Map<string, Subject<SupportStreamEvent>>();
  private readonly staffStream = new Subject<SupportStreamEvent>();

  /** Signals connected customer/staff streams that a ticket changed. */
  private emitTicket(ticket: { id: string; requesterId: string }, kind: string) {
    const event: SupportStreamEvent = {
      ticketId: ticket.id,
      kind,
      at: new Date().toISOString(),
    };
    const customer = this.customerStreams.get(ticket.requesterId);
    if (customer && !customer.closed) customer.next(event);
    if (!this.staffStream.closed) this.staffStream.next(event);
  }

  private streamSubject(channel: Subject<SupportStreamEvent>) {
    return new Observable<{ data: SupportStreamEvent | { kind: 'ping' } }>((subscriber) => {
      const subscription = channel.subscribe((event) => subscriber.next({ data: event }));
      const heartbeat = setInterval(() => subscriber.next({ data: { kind: 'ping' } }), 25_000);
      return () => {
        subscription.unsubscribe();
        clearInterval(heartbeat);
      };
    });
  }

  /** Live ticket-change feed for one customer (all their own tickets). */
  streamForCustomer(userId: string) {
    let subject = this.customerStreams.get(userId);
    if (!subject || subject.closed) {
      subject = new Subject<SupportStreamEvent>();
      this.customerStreams.set(userId, subject);
    }
    const channel = subject;
    return new Observable<{ data: SupportStreamEvent | { kind: 'ping' } }>((subscriber) => {
      const subscription = channel.subscribe((event) => subscriber.next({ data: event }));
      const heartbeat = setInterval(() => subscriber.next({ data: { kind: 'ping' } }), 25_000);
      return () => {
        subscription.unsubscribe();
        clearInterval(heartbeat);
        if (channel.observed === false && this.customerStreams.get(userId) === channel) {
          this.customerStreams.delete(userId);
        }
      };
    });
  }

  /** Live ticket-change feed for the support portal (ADMIN / STAFF / CUSTOMER_SUPPORT). */
  streamForStaff() {
    return this.streamSubject(this.staffStream);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
    @Optional() private readonly returnsService?: ReturnsService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private isStaff(actor: Pick<Actor, 'role' | 'capabilities'>) {
    const roles = new Set<Role>([actor.role, ...(actor.capabilities ?? [])]);
    return roles.has(Role.ADMIN) || roles.has(Role.STAFF) || roles.has(Role.CUSTOMER_SUPPORT);
  }

  /** Storefront origin used for product / ticket links placed in tickets and emails. */
  private storeBaseUrl(): string {
    const explicit = (this.config.get<string>('STORE_URL') || this.config.get<string>('SITE_URL') || '').trim();
    if (explicit) return explicit.replace(/\/+$/, '');
    const frontend = String(this.config.get<string>('FRONTEND_URL') || 'http://localhost:3000')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return (frontend[0] || 'http://localhost:3000').replace(/\/+$/, '');
  }

  private supportEmail(): string | null {
    const configured = (this.config.get<string>('SUPPORT_EMAIL') || this.config.get<string>('ADMIN_EMAIL') || '').trim();
    return configured || null;
  }

  private async generateTicketNo(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    for (let i = 0; i < 8; i += 1) {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const ticketNo = `SUP-${date}-${randomUUID().slice(0, 6).toUpperCase()}`;
      const clash = await tx.supportTicket.findUnique({ where: { ticketNo }, select: { id: true } });
      if (!clash) return ticketNo;
    }
    return `SUP-${Date.now().toString(36).toUpperCase()}`;
  }

  private describeReason(reason: SupportRefundReason | null | undefined): string {
    return reason ? SUPPORT_REASON_LABELS[reason] ?? reason : 'Not specified';
  }

  private buildSummary(input: {
    ticketNo: string;
    orderNumber: string;
    itemName: string;
    sku: string;
    quantity: number;
    unitPrice: number;
    currency: string;
    reasonLabel: string;
    productLink: string | null;
    deliveredAt: Date | null;
    returnNo?: string | null;
  }): string {
    return [
      `Refund request ${input.ticketNo} for ${input.itemName} (SKU ${input.sku}) ×${input.quantity} — ${input.currency} ${roundMoney(input.unitPrice * input.quantity)}.`,
      `Order ${input.orderNumber}${input.deliveredAt ? ` delivered ${input.deliveredAt.toISOString().slice(0, 10)}` : ''}.`,
      `Reason: ${input.reasonLabel}.`,
      input.productLink ? `Product link: ${input.productLink}` : null,
      input.returnNo ? `Return request: ${input.returnNo}` : null,
    ]
      .filter(Boolean)
      .join(' ');
  }

  private serialize(row: TicketRow & { events?: unknown[]; messages?: unknown[] }) {
    const item = row.orderItem;
    const remainingQty = item ? Math.max(0, item.quantity - item.returnedQty) : 0;
    return {
      ...row,
      requestedAmount: row.requestedAmount !== null ? Number(row.requestedAmount) : null,
      order: row.order
        ? {
            ...row.order,
            totalAmount: Number(row.order.totalAmount),
            payments: row.order.payments.map((payment) => ({ ...payment, amount: Number(payment.amount) })),
          }
        : null,
      orderItem: row.orderItem
        ? {
            ...row.orderItem,
            unitPrice: Number(row.orderItem.unitPrice),
            totalPrice: Number(row.orderItem.totalPrice),
            remainingQty,
          }
        : null,
      product: row.product ? { ...row.product, price: Number(row.product.price) } : null,
      returnRequest: row.returnRequest ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // Customer: ask for a refund from a delivered item
  // ---------------------------------------------------------------------------

  private async loadRefundItem(orderItemId: string) {
    const orderItem = await this.prisma.orderItem.findUnique({
      where: { id: orderItemId },
      include: {
        order: {
          include: {
            user: { select: { id: true, name: true, email: true, phone: true } },
            payments: { orderBy: { createdAt: 'desc' }, take: 1, select: { method: true, status: true, amount: true } },
            delivery: {
              select: {
                id: true,
                status: true,
                deliveredAt: true,
                warehouse: { select: { id: true, name: true, code: true, city: true, location: true, phone: true } },
                partner: {
                  select: {
                    phone: true,
                    vehicleType: true,
                    zone: true,
                    user: { select: { name: true, phone: true } },
                  },
                },
              },
            },
            shipments: { orderBy: { createdAt: 'desc' }, take: 1, select: { carrier: true, trackingNumber: true } },
          },
        },
        warehouse: { select: { id: true, name: true, code: true, city: true, location: true, phone: true } },
        product: {
          select: {
            id: true,
            name: true,
            slug: true,
            sku: true,
            price: true,
            shop: { select: { id: true, name: true, slug: true, phone: true, location: true } },
          },
        },
        supplier: { select: { id: true, name: true, code: true } },
        returnRequests: { select: { id: true, returnNo: true, status: true, quantity: true } },
      },
    });
    if (!orderItem) throw new NotFoundException('Order item not found.');
    return orderItem;
  }

  private findOpenRefundTicket(orderItemId: string, requesterId: string) {
    return this.prisma.supportTicket.findFirst({
      where: {
        orderItemId,
        type: SupportTicketType.REFUND_REQUEST,
        requesterId,
        status: { in: [SupportTicketStatus.OPEN, SupportTicketStatus.IN_REVIEW] },
      },
      include: ticketInclude,
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Links an active return request for the item, or starts one so the standard
   * returns → inspection → refund workflow can finish the job.
   */
  private async resolveReturnLink(input: {
    orderItem: Awaited<ReturnType<SupportService['loadRefundItem']>>;
    reason: SupportRefundReason;
    description: string | null;
    photos: string[];
    remainingQty: number;
    actor: Actor;
    req: ReqMeta;
  }): Promise<{ returnRequestId: string | null; returnNo: string | null; returnNote: string | null }> {
    const { orderItem, reason, description, photos, remainingQty, actor, req } = input;
    const order = orderItem.order;
    const activeReturn = orderItem.returnRequests.find((row) => ACTIVE_RETURN_STATUSES.includes(row.status));
    if (activeReturn) {
      return { returnRequestId: activeReturn.id, returnNo: activeReturn.returnNo, returnNote: null };
    }
    const mappedReason = REASON_TO_RETURN[reason];
    if (!mappedReason) {
      return { returnRequestId: null, returnNo: null, returnNote: 'Support review needed — this reason has no automatic return request.' };
    }
    if (!this.returnsService) {
      return { returnRequestId: null, returnNo: null, returnNote: null };
    }
    try {
      const created = await this.returnsService.create(
        {
          saleItemId: orderItem.id,
          saleId: order.id,
          customerId: order.userId,
          quantity: Math.max(1, remainingQty),
          reason: mappedReason,
          requestedResolution: ReturnResolution.REFUND,
          ...(description ? { description } : {}),
          ...(photos.length ? { photos } : {}),
          ...(orderItem.serialNo ? { serialNo: orderItem.serialNo } : {}),
        },
        actor,
        req,
      );
      return { returnRequestId: created.id, returnNo: created.returnNo, returnNote: `Return request ${created.returnNo} created automatically.` };
    } catch (error) {
      return { returnRequestId: null, returnNo: null, returnNote: `Return request was not created automatically: ${(error as Error).message}` };
    }
  }

  /** Emails the support desk every detail + product link, then confirms to the customer. */
  private sendForwardEmails(input: {
    created: TicketRow;
    order: Awaited<ReturnType<SupportService['loadRefundItem']>>['order'];
    orderItem: Awaited<ReturnType<SupportService['loadRefundItem']>>;
    ticketNo: string;
    productLink: string | null;
    reasonLabel: string;
    description: string | null;
    photos: string[];
    quantity: number;
    unitPrice: number;
    returnNo: string | null;
    priority: SupportTicketPriority;
  }): void {
    const { created, order, orderItem, ticketNo, productLink, reasonLabel, description, photos, quantity, unitPrice, returnNo, priority } = input;
    const supportInbox = this.supportEmail();
    const delivery = order.delivery;
    const warehouse = orderItem.warehouse ?? delivery?.warehouse ?? null;
    const shop = orderItem.product?.shop ?? null;
    const partnerName = delivery?.partner?.user?.name ?? null;
    const partnerPhone = delivery?.partner?.phone ?? delivery?.partner?.user?.phone ?? null;
    if (supportInbox) {
      void this.mail
        .sendRefundRequestToSupport(supportInbox, {
          ticketNo,
          productName: orderItem.name,
          productLink,
          productImageUrl: orderItem.imageUrl,
          sku: orderItem.sku,
          variantName: orderItem.variantName,
          quantity,
          unitPrice,
          currency: order.currency,
          serialNo: orderItem.serialNo,
          reasonLabel,
          description,
          photos,
          orderNumber: order.orderNumber,
          orderStatus: order.status,
          paymentStatus: order.paymentStatus,
          paymentMethod: order.payments[0]?.method ?? null,
          deliveredAt: order.deliveredAt,
          shippingAddress: (order.shippingAddress ?? {}) as Record<string, unknown>,
          customerName: order.user.name,
          customerEmail: order.user.email,
          customerPhone: order.user.phone,
          returnNo,
          storeName: shop?.name ?? null,
          storeLocation: shop?.location ?? null,
          storePhone: shop?.phone ?? null,
          warehouseName: warehouse?.name ?? null,
          warehouseCode: warehouse?.code ?? null,
          warehouseLocation: warehouse
            ? [warehouse.location, warehouse.city].filter(Boolean).join(', ') || null
            : null,
          warehousePhone: warehouse?.phone ?? null,
          deliveryPartner: partnerName,
          deliveryPartnerPhone: partnerPhone,
          deliveryVehicle: delivery?.partner?.vehicleType ?? null,
          deliveryStatus: delivery?.status ?? null,
          tracking: order.shipments[0]?.trackingNumber ?? null,
          priority: priority.toLowerCase(),
        })
        .catch(() => undefined);
    }
    if (!order.user.email) return;
    const note = returnNo
      ? `Your refund request was forwarded to our support team. Return ${returnNo} has been started so you can track it in the app.`
      : 'Your refund request was forwarded to our support team. They will review it shortly.';
    void this.mail
      .sendSupportTicketUpdate(order.user.email, order.user.name, ticketNo, orderItem.name, SupportTicketStatus.OPEN, note)
      .catch(() => undefined);
  }

  async createRefundRequest(dto: CreateSupportTicketDto, actor: Actor, req: ReqMeta) {
    const staff = this.isStaff(actor);
    const orderItem = await this.loadRefundItem(dto.orderItemId);
    const order = orderItem.order;
    if (!staff && order.userId !== actor.id) {
      throw new ForbiddenException('You can only request a refund for your own orders.');
    }
    if (order.status !== 'DELIVERED') {
      throw new BadRequestException('A refund can be requested only after the order is delivered.');
    }

    // One open refund request per order item — repeat taps return the existing ticket.
    // Staff forward on behalf of the order's customer, so dedupe on that customer.
    const existing = await this.findOpenRefundTicket(orderItem.id, staff ? order.userId : actor.id);
    if (existing) {
      const thread = await this.getTicket(existing.id, actor);
      return { ...thread, alreadyOpen: true };
    }

    const reason = (dto.reason ?? 'DEFECTIVE') as SupportRefundReason;
    const reasonLabel = this.describeReason(reason);
    const description = dto.description ? sanitizeText(dto.description, 2000) : null;
    const photos = (dto.photos ?? []).map((url) => url.trim()).filter(Boolean).slice(0, 6);
    const productSlug = orderItem.product?.slug ?? null;
    const productLink = productSlug ? `${this.storeBaseUrl()}/products/${productSlug}` : null;
    const urgent = reason === 'DAMAGED_ON_ARRIVAL' || reason === 'DEFECTIVE' || reason === 'WRONG_ITEM';
    const priority = urgent ? SupportTicketPriority.HIGH : SupportTicketPriority.NORMAL;

    const remainingQty = Math.max(0, orderItem.quantity - orderItem.returnedQty);
    const quantity = Math.max(1, remainingQty || orderItem.quantity);
    const unitPrice = Number(orderItem.unitPrice);
    const requestedAmount = roundMoney(unitPrice * quantity);

    const { returnRequestId, returnNo, returnNote } = await this.resolveReturnLink({
      orderItem,
      reason,
      description,
      photos,
      remainingQty,
      actor,
      req,
    });

    const ticketNo = await this.generateTicketNo();
    const summary = this.buildSummary({
      ticketNo,
      orderNumber: order.orderNumber,
      itemName: orderItem.name,
      sku: orderItem.sku,
      quantity,
      unitPrice,
      currency: order.currency,
      reasonLabel,
      productLink,
      deliveredAt: order.deliveredAt,
      returnNo,
    });

    const created = await this.prisma.supportTicket.create({
      data: {
        ticketNo,
        type: SupportTicketType.REFUND_REQUEST,
        status: SupportTicketStatus.OPEN,
        priority,
        subject: `Refund request · ${orderItem.name} · ${order.orderNumber}`,
        summary,
        reason,
        description,
        photos,
        requestedAmount: new Prisma.Decimal(requestedAmount.toFixed(2)),
        orderId: order.id,
        orderItemId: orderItem.id,
        productId: orderItem.product?.id ?? null,
        productLink,
        returnRequestId,
        requesterId: staff ? order.userId : actor.id,
        contactEmail: order.user.email,
        contactPhone: order.user.phone ?? null,
        events: {
          create: [
            {
              action: 'FORWARDED_TO_SUPPORT',
              toStatus: SupportTicketStatus.OPEN,
              note: `Refund request forwarded to the support portal (${reasonLabel}).${returnNote ? ` ${returnNote}` : ''}`,
              actorId: actor.id,
            },
            ...(returnRequestId
              ? [
                  {
                    action: 'RETURN_REQUEST_LINKED',
                    note: returnNo ? `Linked to return request ${returnNo}.` : 'Linked to an existing return request.',
                    actorId: actor.id,
                  },
                ]
              : []),
          ],
        },
      },
      include: ticketInclude,
    });

    await this.audit.log({
      userId: actor.id,
      action: 'SUPPORT_REFUND_REQUESTED',
      entity: 'SupportTicket',
      entityId: created.id,
      description: `Refund request ${created.ticketNo} forwarded to support for ${orderItem.name} (${order.orderNumber})`,
      metadata: {
        ticketNo: created.ticketNo,
        orderId: order.id,
        orderItemId: orderItem.id,
        productId: orderItem.product?.id ?? null,
        returnRequestId,
        requestedAmount,
        reason,
      },
      ...requestMeta(req),
    });

    // Notify the support portal team (admins + staff) in-app.
    void this.notifications?.notifySupport({
      type: 'SUPPORT',
      title: `New refund request · ${created.ticketNo}`,
      body: `${order.user.name} asked for a refund on ${orderItem.name} (${order.orderNumber}) — ${reasonLabel.toLowerCase()}.`,
      link: `/support?ticket=${encodeURIComponent(created.ticketNo)}`,
      imageUrl: orderItem.imageUrl ?? null,
      data: { ticketId: created.id, ticketNo: created.ticketNo, orderId: order.id, orderItemId: orderItem.id },
    });

    // Confirm to the customer in-app with a link to the request.
    void this.notifications?.push({
      userIds: staff ? order.userId : actor.id,
      type: 'SUPPORT',
      title: `Refund request sent to support · ${created.ticketNo}`,
      body: `We forwarded ${orderItem.name} (${order.orderNumber}) to our support team.${returnNo ? ` Return ${returnNo} is now in progress.` : ' They will review it shortly.'}`,
      link: `/account/support/${created.id}`,
      imageUrl: orderItem.imageUrl ?? null,
      data: { ticketId: created.id, ticketNo: created.ticketNo, orderId: order.id, orderItemId: orderItem.id, returnRequestId },
    });

    this.sendForwardEmails({
      created,
      order,
      orderItem,
      ticketNo,
      productLink,
      reasonLabel,
      description,
      photos,
      quantity,
      unitPrice,
      returnNo,
      priority,
    });

    this.emitTicket({ id: created.id, requesterId: created.requesterId }, 'created');
    const thread = await this.getTicket(created.id, actor);
    return { ...thread, alreadyOpen: false };
  }

  /** Tickets visible to the signed-in customer (or all for staff when filtering by order). */
  async listMyTickets(query: Record<string, string | undefined>, actor: Actor) {
    const staff = this.isStaff(actor);
    const where: Prisma.SupportTicketWhereInput = {
      ...(staff ? {} : { requesterId: actor.id }),
    };
    if (query.orderId) where.orderId = query.orderId;
    if (query.orderItemId) where.orderItemId = query.orderItemId;
    if (query.type && Object.values(SupportTicketType).includes(query.type as SupportTicketType)) {
      where.type = query.type as SupportTicketType;
    }
    const rows = await this.prisma.supportTicket.findMany({
      where,
      include: ticketInclude,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { items: rows.map((row) => this.serialize(row)) };
  }

  async getTicket(id: string, actor: Actor) {
    const row = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: ticketThreadInclude,
    });
    if (!row) throw new NotFoundException('Support ticket not found.');
    if (!this.isStaff(actor) && row.requesterId !== actor.id) {
      throw new ForbiddenException('You do not have access to this request.');
    }
    return this.serialize(row);
  }

  // ---------------------------------------------------------------------------
  // Support portal (ADMIN / STAFF / CUSTOMER_SUPPORT)
  // ---------------------------------------------------------------------------

  async adminList(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 20, 100);
    const and: Prisma.SupportTicketWhereInput[] = [];
    if (query.status && Object.values(SupportTicketStatus).includes(query.status as SupportTicketStatus)) {
      and.push({ status: query.status as SupportTicketStatus });
    } else if (query.open === 'true') {
      and.push({ status: { in: [SupportTicketStatus.OPEN, SupportTicketStatus.IN_REVIEW] } });
    }
    if (query.priority && Object.values(SupportTicketPriority).includes(query.priority as SupportTicketPriority)) {
      and.push({ priority: query.priority as SupportTicketPriority });
    }
    if (query.type && Object.values(SupportTicketType).includes(query.type as SupportTicketType)) {
      and.push({ type: query.type as SupportTicketType });
    }
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      and.push({
        OR: [
          { ticketNo: { contains: q, mode: 'insensitive' } },
          { subject: { contains: q, mode: 'insensitive' } },
          { summary: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { order: { orderNumber: { contains: q, mode: 'insensitive' } } },
          { orderItem: { name: { contains: q, mode: 'insensitive' } } },
          { orderItem: { sku: { contains: q, mode: 'insensitive' } } },
          { requester: { name: { contains: q, mode: 'insensitive' } } },
          { requester: { email: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }
    const where: Prisma.SupportTicketWhereInput = and.length ? { AND: and } : {};

    const [total, rows, statusGroups, priorityGroups] = await Promise.all([
      this.prisma.supportTicket.count({ where }),
      this.prisma.supportTicket.findMany({
        where,
        include: ticketInclude,
        orderBy: [{ status: 'asc' }, { priority: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.supportTicket.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.supportTicket.groupBy({ by: ['priority'], _count: { _all: true } }),
    ]);
    const counts: Record<string, number> = {};
    for (const status of Object.values(SupportTicketStatus)) counts[status] = 0;
    for (const group of statusGroups) counts[group.status] = group._count._all;
    const priorityCounts: Record<string, number> = {};
    for (const group of priorityGroups) priorityCounts[group.priority] = group._count._all;

    return {
      items: rows.map((row) => this.serialize(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: { counts, priorityCounts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) },
      },
    };
  }

  async adminGet(id: string) {
    const row = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: ticketThreadInclude,
    });
    if (!row) throw new NotFoundException('Support ticket not found.');
    return this.serialize(row);
  }

  // ---------------------------------------------------------------------------
  // Chat thread on a support ticket
  // ---------------------------------------------------------------------------

  private cleanMessage(dto: SendSupportMessageDto): { body: string; photos: string[] } {
    const body = dto.body ? sanitizeText(dto.body, 2000) : '';
    const photos = (dto.photos ?? []).map((url) => url.trim()).filter(Boolean).slice(0, 4);
    if (!body && photos.length === 0) {
      throw new BadRequestException('Write a message or attach a photo first.');
    }
    return { body, photos };
  }

  /** Customer (or staff) posts a message on a ticket they can access. */
  async sendMessage(id: string, dto: SendSupportMessageDto, actor: Actor, req: ReqMeta) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id },
      select: {
        id: true,
        ticketNo: true,
        requesterId: true,
        assignedTo: true,
        status: true,
        orderId: true,
        orderItem: { select: { name: true, imageUrl: true } },
      },
    });
    if (!ticket) throw new NotFoundException('Support ticket not found.');
    const staff = this.isStaff(actor);
    if (!staff && ticket.requesterId !== actor.id) {
      throw new ForbiddenException('You do not have access to this request.');
    }
    const { body, photos } = this.cleanMessage(dto);
    const senderKind = staff ? 'SUPPORT' : 'CUSTOMER';

    await this.prisma.supportMessage.create({
      data: { ticketId: id, senderId: actor.id, senderKind, body, photos },
    });

    const itemName = ticket.orderItem?.name ?? 'your item';
    if (staff) {
      const data: Prisma.SupportTicketUncheckedUpdateInput = {};
      if (!ticket.assignedTo) data.assignedTo = actor.id;
      if (ticket.status === SupportTicketStatus.OPEN) data.status = SupportTicketStatus.IN_REVIEW;
      await this.prisma.supportTicket.update({
        where: { id },
        data: {
          ...data,
          firstResponseAt: new Date(),
          ...(ticket.status === SupportTicketStatus.OPEN
            ? {
                events: {
                  create: {
                    action: 'STATUS_IN_REVIEW',
                    fromStatus: ticket.status,
                    toStatus: SupportTicketStatus.IN_REVIEW,
                    note: 'Support replied in the chat.',
                    actorId: actor.id,
                  },
                },
              }
            : {}),
        },
      });
      await this.audit.log({
        userId: actor.id,
        action: 'SUPPORT_MESSAGE_SENT',
        entity: 'SupportTicket',
        entityId: id,
        description: `Support replied to ${ticket.ticketNo}`,
        ...requestMeta(req),
      });
      void this.notifications?.push({
        userIds: ticket.requesterId,
        type: 'SUPPORT',
        title: `New support message · ${ticket.ticketNo}`,
        body: body ? body.slice(0, 160) : 'Support sent you a photo.',
        link: `/account/support/${ticket.id}`,
        imageUrl: ticket.orderItem?.imageUrl ?? null,
        data: { ticketId: ticket.id, ticketNo: ticket.ticketNo, orderId: ticket.orderId },
      });
      this.emitTicket(ticket, 'message');
      return this.adminGet(id);
    }

    if (ticket.assignedTo) {
      void this.notifications?.push({
        userIds: ticket.assignedTo,
        type: 'SUPPORT',
        title: `Customer replied · ${ticket.ticketNo}`,
        body: `${actor.name ?? 'Customer'} on ${itemName}: ${body ? body.slice(0, 140) : 'sent a photo.'}`,
        link: `/support?ticket=${encodeURIComponent(ticket.ticketNo)}`,
        imageUrl: ticket.orderItem?.imageUrl ?? null,
        data: { ticketId: ticket.id, ticketNo: ticket.ticketNo, orderId: ticket.orderId },
      });
    } else {
      void this.notifications?.notifySupport({
        type: 'SUPPORT',
        title: `Customer replied · ${ticket.ticketNo}`,
        body: `${actor.name ?? 'Customer'} on ${itemName}: ${body ? body.slice(0, 140) : 'sent a photo.'}`,
        link: `/support?ticket=${encodeURIComponent(ticket.ticketNo)}`,
        imageUrl: ticket.orderItem?.imageUrl ?? null,
        data: { ticketId: ticket.id, ticketNo: ticket.ticketNo, orderId: ticket.orderId },
      });
    }
    this.emitTicket(ticket, 'message');
    return this.getTicket(id, actor);
  }

  /** Staff reply from the support portal chat. */
  async adminSendMessage(id: string, dto: SendSupportMessageDto, actor: Actor, req: ReqMeta) {
    return this.sendMessage(id, dto, actor, req);
  }

  /**
   * Contact details shown by the "call" button: the agent assigned to the
   * ticket (when one is set) plus the active support team.
   */
  async supportContacts(actor: Actor, ticketId?: string) {
    const staff = this.isStaff(actor);
    let assigned: { id: string; name: string; email: string; phone: string | null; role: Role } | null = null;
    if (ticketId) {
      const ticket = await this.prisma.supportTicket.findUnique({
        where: { id: ticketId },
        select: { requesterId: true, assignee: { select: contactSelect } },
      });
      if (!ticket) throw new NotFoundException('Support ticket not found.');
      if (!staff && ticket.requesterId !== actor.id) {
        throw new ForbiddenException('You do not have access to this request.');
      }
      assigned = ticket.assignee;
    }
    const team = await this.prisma.user.findMany({
      where: { role: { in: [Role.ADMIN, Role.STAFF, Role.CUSTOMER_SUPPORT] }, isActive: true },
      select: contactSelect,
      orderBy: [{ role: 'desc' }, { name: 'asc' }],
      take: 12,
    });
    return {
      assigned,
      team: team.filter((member) => member.id !== assigned?.id),
      supportEmail: this.supportEmail(),
    };
  }

  async adminAddNote(id: string, note: string, actor: Actor, req: ReqMeta) {
    const ticket = await this.prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundException('Support ticket not found.');
    const clean = sanitizeText(note, 500);
    if (!clean) throw new BadRequestException('Write a note first.');
    await this.prisma.supportTicketEvent.create({
      data: { ticketId: id, action: 'NOTE_ADDED', note: clean, actorId: actor.id },
    });
    await this.audit.log({
      userId: actor.id,
      action: 'SUPPORT_NOTE_ADDED',
      entity: 'SupportTicket',
      entityId: id,
      description: `Note added to support ticket ${ticket.ticketNo}`,
      ...requestMeta(req),
    });
    this.emitTicket(ticket, 'updated');
    return this.adminGet(id);
  }

  private statusCustomerCopy(status: SupportTicketStatus): string {
    switch (status) {
      case SupportTicketStatus.IN_REVIEW:
        return 'Our support team is reviewing your refund request.';
      case SupportTicketStatus.APPROVED:
        return 'Your refund request was approved. The refund will be issued to your original payment method.';
      case SupportTicketStatus.REJECTED:
        return 'Your refund request was not approved.';
      case SupportTicketStatus.RESOLVED:
        return 'Your refund request has been resolved.';
      case SupportTicketStatus.CLOSED:
        return 'Your support request has been closed.';
      default:
        return 'Your support request was reopened.';
    }
  }

  /** Builds the update payload + timeline events from a support-portal edit. */
  private buildTicketUpdate(
    existing: TicketRow,
    dto: UpdateSupportTicketDto,
    actor: Actor,
  ): {
    data: Prisma.SupportTicketUncheckedUpdateInput;
    events: Prisma.SupportTicketEventUncheckedCreateWithoutTicketInput[];
  } {
    const data: Prisma.SupportTicketUncheckedUpdateInput = {};
    const events: Prisma.SupportTicketEventUncheckedCreateWithoutTicketInput[] = [];
    const now = new Date();
    const record = (action: string, note: string, fromStatus?: SupportTicketStatus) =>
      events.push({ action, fromStatus, toStatus: dto.status, note, actorId: actor.id });

    if (dto.status && dto.status !== existing.status) {
      data.status = dto.status;
      if (!existing.firstResponseAt) data.firstResponseAt = now;
      const settled: SupportTicketStatus[] = [
        SupportTicketStatus.APPROVED,
        SupportTicketStatus.REJECTED,
        SupportTicketStatus.RESOLVED,
      ];
      if (settled.includes(dto.status)) data.resolvedAt = now;
      if (dto.status === SupportTicketStatus.CLOSED) data.closedAt = now;
      if (dto.status === SupportTicketStatus.OPEN) {
        data.resolvedAt = null;
        data.closedAt = null;
      }
      record(
        `STATUS_${dto.status}`,
        dto.note ? sanitizeText(dto.note, 500) : `Support updated the request to ${STATUS_LABELS[dto.status]}.`,
        existing.status,
      );
    }
    if (dto.priority && dto.priority !== existing.priority) {
      data.priority = dto.priority;
      record('PRIORITY_CHANGED', `Priority ${existing.priority} → ${dto.priority}.`);
    }
    if (dto.assignToMe && existing.assignedTo !== actor.id) {
      data.assignedTo = actor.id;
      record('ASSIGNED', 'Assigned to me.');
    }
    if (dto.resolutionNote !== undefined) {
      const clean = sanitizeText(dto.resolutionNote, 1000);
      data.resolutionNote = clean || null;
      if (clean) record('RESOLUTION_NOTE', clean);
    }
    if (dto.note && !dto.status) {
      record('NOTE_ADDED', sanitizeText(dto.note, 500));
    }
    return { data, events };
  }

  private async notifyCustomerStatus(
    existing: TicketRow,
    status: SupportTicketStatus,
    note: string | null,
  ): Promise<void> {
    const itemName = existing.orderItem?.name ?? 'your item';
    void this.notifications?.push({
      userIds: existing.requesterId,
      type: 'SUPPORT',
      title: `Refund request ${existing.ticketNo} · ${STATUS_LABELS[status]}`,
      body: `${itemName}: ${this.statusCustomerCopy(status)}${note ? ` ${note}` : ''}`,
      link: `/account/support/${existing.id}`,
      imageUrl: existing.orderItem?.imageUrl ?? null,
      data: { ticketId: existing.id, ticketNo: existing.ticketNo, status, orderId: existing.orderId },
    });
    if (!existing.requester?.email) return;
    // Fire-and-forget like the rest of the API: a Redis/mail outage must never
    // hold the support-portal HTTP response open.
    void this.mail
      .sendSupportTicketUpdate(
        existing.requester.email,
        existing.requester.name,
        existing.ticketNo,
        itemName,
        status,
        note,
      )
      .catch(() => undefined);
  }

  async adminUpdate(id: string, dto: UpdateSupportTicketDto, actor: Actor, req: ReqMeta) {
    const existing = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: ticketInclude,
    });
    if (!existing) throw new NotFoundException('Support ticket not found.');

    const { data, events } = this.buildTicketUpdate(existing, dto, actor);
    if (Object.keys(data).length === 0 && events.length === 0) {
      return this.adminGet(id);
    }

    await this.prisma.supportTicket.update({
      where: { id },
      data: { ...data, ...(events.length ? { events: { create: events } } : {}) },
    });

    await this.audit.log({
      userId: actor.id,
      action: 'SUPPORT_TICKET_UPDATED',
      entity: 'SupportTicket',
      entityId: id,
      description: `Support ticket ${existing.ticketNo} updated${dto.status ? ` to ${dto.status}` : ''}`,
      metadata: { fromStatus: existing.status, toStatus: dto.status ?? existing.status, priority: dto.priority },
      ...requestMeta(req),
    });

    if (dto.status && dto.status !== existing.status) {
      const note = dto.resolutionNote || dto.note || null;
      await this.notifyCustomerStatus(existing, dto.status, note);
    }
    this.emitTicket(existing, 'updated');

    return this.adminGet(id);
  }

  /** Staff helper for the admin list: links to the order, item, product and return. */
  async adminSummary() {
    const [statusGroups, priorityGroups, openHigh] = await Promise.all([
      this.prisma.supportTicket.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.supportTicket.groupBy({ by: ['priority'], _count: { _all: true } }),
      this.prisma.supportTicket.count({
        where: { status: { in: [SupportTicketStatus.OPEN, SupportTicketStatus.IN_REVIEW] }, priority: { in: [SupportTicketPriority.HIGH, SupportTicketPriority.URGENT] } },
      }),
    ]);
    const counts: Record<string, number> = {};
    for (const status of Object.values(SupportTicketStatus)) counts[status] = 0;
    for (const group of statusGroups) counts[group.status] = group._count._all;
    const priorityCounts: Record<string, number> = {};
    for (const group of priorityGroups) priorityCounts[group.priority] = group._count._all;
    return { counts, priorityCounts, openHighPriority: openHigh };
  }
}
