import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Role,
  SupportTicketStatus,
  ReturnStatus,
} from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/audit/audit.service';
import { RefundsService } from '../src/refunds/refunds.service';
import { ReturnsService } from '../src/returns/returns.service';
import { SupportService } from '../src/support/support.service';
import { SUPPORT_REASON_LABELS } from '../src/support/dto/support.dto';

test('support refund reasons have human labels', () => {
  assert.equal(SUPPORT_REASON_LABELS.DAMAGED_ON_ARRIVAL, 'Damaged on arrival');
  assert.equal(SUPPORT_REASON_LABELS.DEFECTIVE, 'Defective or not working');
});

const url = process.env.DATABASE_URL;
const isolated =
  url &&
  (/^\/zapcart_support_test_\d+$/.test(new URL(url).pathname) ||
    /^zapcart_support_test_\d+$/.test(
      new URL(url).searchParams.get('schema') ?? '',
    ));

const fakeConfig = {
  get(key: string) {
    const values: Record<string, string> = {
      RETURN_WINDOW_DAYS: '14',
      WARRANTY_DAYS: '30',
      REFUND_APPROVAL_THRESHOLD: '100',
      STORE_URL: 'https://shop.example.com',
      SUPPORT_EMAIL: 'support@example.com',
      ADMIN_EMAIL: 'admin@example.com',
      BACKEND_URL: 'https://api.example.com',
    };
    return values[key];
  },
} as never;

test('refund request forwards product link + every detail to the support portal', { skip: !isolated }, async (t) => {
  const db = new PrismaService();
  t.after(() => db.$disconnect());
  assert.equal(await db.user.count(), 0, 'Use an empty migrated test database');
  const audit = new AuditService(db);
  const mails: string[] = [];
  let lastSupportEmail: Record<string, unknown> | null = null;
  const mail = {
    sendReturnStatusUpdate: async () => {},
    sendRefundRequestToSupport: async (_to: string, data: Record<string, unknown>) => {
      lastSupportEmail = data;
      mails.push('support');
    },
    sendSupportTicketUpdate: async () => {
      mails.push('customer');
    },
  } as never;
  const notifications: Array<Record<string, unknown>> = [];
  const notifier = {
    push: async (input: Record<string, unknown>) => {
      notifications.push({ kind: 'push', ...input });
    },
    notifyAdmins: async (input: Record<string, unknown>) => {
      notifications.push({ kind: 'admins', ...input });
    },
  } as never;
  const refunds = new RefundsService(db, audit, fakeConfig);
  const returns = new ReturnsService(db, audit, mail, fakeConfig, refunds, notifier);
  const support = new SupportService(db, audit, mail, fakeConfig, returns, notifier);

  const admin = await db.user.create({
    data: { name: 'Admin', email: 'admin@example.com', passwordHash: 'x', role: Role.ADMIN },
  });
  const customer = await db.user.create({
    data: { name: 'Nimal Perera', email: 'nimal@example.com', phone: '0770000000', passwordHash: 'x', role: Role.CUSTOMER },
  });
  const stranger = await db.user.create({
    data: { name: 'Stranger', email: 'stranger@example.com', passwordHash: 'x', role: Role.CUSTOMER },
  });
  const category = await db.category.create({ data: { name: 'Audio', slug: 'audio' } });
  const warehouse = await db.warehouse.create({ data: { name: 'Main', isDefault: true } });
  const product = await db.product.create({
    data: {
      name: 'Test Speaker',
      slug: 'test-speaker',
      sku: 'TST-SPK',
      description: 'A speaker used in support tests.',
      categoryId: category.id,
      price: 100,
    },
  });
  const order = await db.order.create({
    data: {
      orderNumber: 'ORD-SUP-1',
      userId: customer.id,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      subtotal: 200,
      totalAmount: 200,
      deliveredAt: new Date('2026-12-20T10:00:00.000Z'),
      shippingAddress: { fullName: 'Nimal Perera', line1: '12 Beach Road', city: 'Trincomalee', postalCode: '31000', country: 'Sri Lanka' },
      items: {
        create: {
          productId: product.id,
          warehouseId: warehouse.id,
          name: 'Test Speaker',
          sku: 'TST-SPK',
          imageUrl: '/uploads/products/speaker.webp',
          unitPrice: 100,
          quantity: 2,
          totalPrice: 200,
          serialNo: 'SN-123',
        },
      },
      payments: { create: { amount: 200, method: PaymentMethod.COD, status: PaymentStatus.PAID } },
    },
    include: { items: true },
  });
  const item = order.items[0];

  // Non-delivered orders cannot ask for a refund.
  const pending = await db.order.create({
    data: {
      orderNumber: 'ORD-SUP-2',
      userId: customer.id,
      status: OrderStatus.SHIPPED,
      paymentStatus: PaymentStatus.PENDING,
      subtotal: 100,
      totalAmount: 100,
      shippingAddress: {},
      items: {
        create: {
          productId: product.id,
          name: 'Test Speaker',
          sku: 'TST-SPK',
          unitPrice: 100,
          quantity: 1,
          totalPrice: 100,
        },
      },
    },
    include: { items: true },
  });
  await assert.rejects(
    support.createRefundRequest({ orderItemId: pending.items[0].id, reason: 'DEFECTIVE' }, customer, {}),
    /only after the order is delivered/i,
  );

  // Another customer cannot forward someone else's item.
  await assert.rejects(
    support.createRefundRequest({ orderItemId: item.id, reason: 'DEFECTIVE' }, stranger, {}),
    /your own orders/i,
  );

  const ticket = await support.createRefundRequest(
    {
      orderItemId: item.id,
      reason: 'DAMAGED_ON_ARRIVAL',
      description: 'The box arrived crushed and the speaker rattles.',
      photos: ['/uploads/support/photo.webp'],
    },
    customer,
    {},
  );
  assert.match(ticket.ticketNo, /^SUP-/);
  assert.equal(ticket.status, SupportTicketStatus.OPEN);
  assert.equal(ticket.priority, 'HIGH');
  assert.equal(ticket.order?.orderNumber, 'ORD-SUP-1');
  assert.equal(ticket.orderItem?.name, 'Test Speaker');
  assert.equal(ticket.productLink, 'https://shop.example.com/products/test-speaker');
  assert.equal(ticket.requestedAmount, 200);
  assert.equal(ticket.reason, 'DAMAGED_ON_ARRIVAL');
  assert.equal(ticket.photos.length, 1);
  // Return request created automatically and linked.
  const ticketWithReturn = (await support.getTicket(ticket.id, customer)) as any;
  assert.ok(ticketWithReturn.returnRequest?.returnNo, 'expected an automatic return request');
  assert.equal(ticketWithReturn.returnRequest.status, ReturnStatus.REQUESTED);
  const events = await db.supportTicketEvent.findMany({ where: { ticketId: ticket.id } });
  assert.ok(events.some((event) => event.action === 'FORWARDED_TO_SUPPORT'));

  // Repeat tap returns the same open ticket instead of duplicating.
  const repeat = await support.createRefundRequest({ orderItemId: item.id, reason: 'DEFECTIVE' }, customer, {});
  assert.equal(repeat.id, ticket.id);
  assert.equal(repeat.alreadyOpen, true);
  assert.equal(await db.supportTicket.count(), 1);

  // Support inbox email has every detail and the product link.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(mails.sort(), ['customer', 'support']);
  const sent = lastSupportEmail as Record<string, any>;
  assert.equal(sent.ticketNo, ticket.ticketNo);
  assert.equal(sent.productLink, 'https://shop.example.com/products/test-speaker');
  assert.equal(sent.orderNumber, 'ORD-SUP-1');
  assert.equal(sent.customerEmail, 'nimal@example.com');
  assert.equal(sent.reasonLabel, 'Damaged on arrival');
  assert.equal(sent.sku, 'TST-SPK');
  assert.equal(sent.serialNo, 'SN-123');
  // Admins notified + customer confirmation.
  assert.ok(notifications.some((n) => n.kind === 'admins' && n.type === 'SUPPORT' && String(n.link).startsWith('/support?ticket=')));
  assert.ok(notifications.some((n) => n.kind === 'push' && String(n.link).startsWith('/account/support/')));

  // Customer sees only own tickets; staff sees the queue.
  const mine = await support.listMyTickets({}, customer);
  assert.equal(mine.items.length, 1);
  const other = await support.listMyTickets({}, stranger);
  assert.equal(other.items.length, 0);
  await assert.rejects(support.getTicket(ticket.id, stranger), /do not have access/i);
  const queue = await support.adminList({ status: 'OPEN' });
  assert.equal(queue.items.length, 1);
  assert.equal(queue.meta.summary.counts.OPEN, 1);

  // Support portal updates: assign, note, status → customer is notified.
  await support.adminUpdate(ticket.id, { assignToMe: true, priority: 'URGENT' }, admin, {});
  const noted = await support.adminAddNote(ticket.id, 'Called the customer, pickup arranged.', admin, {});
  assert.ok(noted.events.some((event) => event.action === 'NOTE_ADDED'));
  const approved = await support.adminUpdate(
    ticket.id,
    { status: 'APPROVED', resolutionNote: 'Refund approved — 3–5 business days.' },
    admin,
    {},
  );
  assert.equal(approved.status, SupportTicketStatus.APPROVED);
  assert.equal(approved.assignee?.id, admin.id);
  assert.equal(approved.priority, 'URGENT');
  assert.equal(approved.resolutionNote, 'Refund approved — 3–5 business days.');
  assert.ok(approved.resolvedAt);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(notifications.some((n) => n.kind === 'push' && n.type === 'SUPPORT' && String(n.title).includes('Approved')));
  assert.ok(mails.includes('customer'));

  // Audit trail records the forwarding.
  const auditRow = await db.auditLog.findFirst({ where: { action: 'SUPPORT_REFUND_REQUESTED' } });
  assert.ok(auditRow, 'expected an audit log entry');
});
