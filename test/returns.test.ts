import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { OrderStatus, PaymentMethod, PaymentStatus, Role, ReturnResolution, ReturnStatus, SupplierReturnStatus } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/audit/audit.service';
import { RefundsService } from '../src/refunds/refunds.service';
import { ReturnsService } from '../src/returns/returns.service';
import { ReturnsReportsService } from '../src/returns/returns.reports';
import { SupplierReturnsService } from '../src/supplier-returns/supplier-returns.service';
import { PurchasesService } from '../src/purchases/purchases.service';
import { assertReturnTransition, RESOLUTION_TO_STATUS } from '../src/returns/returns.state';

test('return state machine rejects invalid transitions', () => {
  assert.doesNotThrow(() => assertReturnTransition(ReturnStatus.REQUESTED, ReturnStatus.APPROVED));
  assert.doesNotThrow(() => assertReturnTransition(ReturnStatus.INSPECTED, ReturnStatus.REFUNDED));
  assert.doesNotThrow(() => assertReturnTransition(ReturnStatus.REFUNDED, ReturnStatus.CLOSED));
  assert.throws(() => assertReturnTransition(ReturnStatus.REQUESTED, ReturnStatus.REFUNDED), /Cannot change return status/);
  assert.throws(() => assertReturnTransition(ReturnStatus.INSPECTED, ReturnStatus.APPROVED), /Cannot change return status/);
  assert.throws(() => assertReturnTransition(ReturnStatus.CLOSED, ReturnStatus.APPROVED), /Cannot change return status/);
  assert.equal(RESOLUTION_TO_STATUS[ReturnResolution.REPLACEMENT], ReturnStatus.REPLACED);
});

const url = process.env.DATABASE_URL;
const isolated = url && ( /^\/zapcart_accounts_test_\d+$/.test(new URL(url).pathname)
  || /^zapcart_accounts_test_\d+$/.test(new URL(url).searchParams.get('schema') ?? '') );

const fakeConfig = {
  get(key: string) {
    const values: Record<string, string> = {
      RETURN_WINDOW_DAYS: '14',
      WARRANTY_DAYS: '30',
      REFUND_APPROVAL_THRESHOLD: '100',
    };
    return values[key];
  },
} as never;

test('returns, refunds, stock effects and supplier claims end to end', { skip: !isolated }, async (t) => {
  const db = new PrismaService();
  t.after(() => db.$disconnect());
  assert.equal(await db.user.count(), 0, 'Use an empty migrated test database');
  const audit = new AuditService(db);
  const mail = { sendReturnStatusUpdate: async () => {} } as never;
  const refunds = new RefundsService(db, audit, fakeConfig);
  const returns = new ReturnsService(db, audit, mail, fakeConfig, refunds);
  const reports = new ReturnsReportsService(db);
  const claims = new SupplierReturnsService(db, audit);
  const purchases = new PurchasesService(db, audit);

  const admin = await db.user.create({ data: { name: 'Admin', email: 'admin@returns.test', passwordHash: 'SI_SECRET_PASSWORD_TEST1', role: Role.ADMIN } });
  const staff = await db.user.create({ data: { name: 'Staff', email: 'staff@returns.test', passwordHash: 'SI_SECRET_PASSWORD_TEST1', role: Role.STAFF } });
  const customer = await db.user.create({ data: { name: 'Customer', email: 'customer@returns.test', passwordHash: 'SI_SECRET_PASSWORD_TEST1', role: Role.CUSTOMER } });
  const category = await db.category.create({ data: { name: 'Audio', slug: 'audio' } });
  const product = await db.product.create({
    data: { name: 'Test Speaker', slug: 'test-speaker', sku: 'TST-SPK', description: 'A speaker used in returns tests.', categoryId: category.id, price: 100 },
  });
  let warehouse = await db.warehouse.findFirst({ where: { isDefault: true } });
  if (!warehouse) warehouse = await db.warehouse.create({ data: { name: 'Main', isDefault: true } });

  const supplier = await db.supplier.create({
    data: { code: 'SUP-T1', name: 'Alpha Traders', type: 'DEALER', returnWindowDays: 7, warrantyDays: 60 },
  });

  // GRN receive: creates batch, stock lot + inventory
  const batch = await purchases.create({
    supplierId: supplier.id,
    batchNo: 'GRN-TEST-1',
    invoiceNo: 'INV-1',
    items: [{ productId: product.id, quantity: 5, unitCost: '40' }],
  }, admin.id, {});
  assert.equal(batch.batchNo, 'GRN-TEST-1');
  assert.equal(batch.items[0].remainingQty, 5);
  const lot = batch.items[0].stockLots[0];
  assert.equal(lot.remainingQty, 5);
  const invAfterPurchase = await db.inventory.findFirstOrThrow({ where: { productId: product.id, warehouseId: warehouse!.id, variantId: null } });
  assert.equal(invAfterPurchase.quantity, 5);

  // Simulate a delivered, paid sale consuming 2 units from the lot.
  await db.inventory.update({ where: { id: invAfterPurchase.id }, data: { quantity: 3 } });
  await db.stockLot.update({ where: { id: lot.id }, data: { remainingQty: 3 } });
  const args = [admin.id, {}] as const;
  const order = await db.order.create({
    data: {
      orderNumber: 'ORD-RET-1', userId: customer.id, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID,
      subtotal: 200, totalAmount: 200, shippingAddress: {}, deliveredAt: new Date(),
      items: {
        create: {
          productId: product.id, supplierId: supplier.id, purchaseBatchId: batch.id, stockLotId: lot.id,
          warehouseId: warehouse.id, name: 'Test Speaker', sku: 'TST-SPK', unitPrice: 100, quantity: 2, totalPrice: 200, unitCost: 40,
        },
      },
      payments: { create: { amount: 200, method: PaymentMethod.COD, status: PaymentStatus.PAID } },
    },
    include: { items: true },
  });
  const saleItem = order.items[0];

  // Customer creates a return; traceability comes from the sale item.
  const created = await returns.create({
    saleItemId: saleItem.id, reason: 'DEFECTIVE', requestedResolution: ReturnResolution.REFUND, quantity: 2, description: 'No sound',
  }, customer, {});
  assert.equal(created.status, ReturnStatus.REQUESTED);
  assert.equal(created.supplierId, supplier.id);
  assert.match(created.returnNo, /^RET-/);
  assert.equal(created.supplier?.name, 'Alpha Traders');

  // Already-returned quantity blocks another return for the same sold units.
  await assert.rejects(
    returns.create({ saleItemId: saleItem.id, reason: 'DEFECTIVE', quantity: 1 }, customer, {}),
    /remain eligible for return/,
  );

  // Only staff can approve; valid state transitions enforced.
  await assert.rejects(returns.approve(created.id, customer, {}, {}), /staff or administrators/);
  await assert.rejects(returns.receive(created.id, staff, {}, {}), /Cannot change return status/);
  await returns.approve(created.id, staff, { note: 'Approved' }, {});
  await returns.receive(created.id, staff, { conditionOnReceipt: 'Box opened' }, {});
  const inspected = await returns.inspect(created.id, staff, { outcome: 'DEFECTIVE_SUPPLIER_FAULT', notes: 'Driver dead' }, {});
  assert.equal(inspected.status, ReturnStatus.INSPECTED);
  const invAfterDefect = await db.inventory.findUniqueOrThrow({ where: { id: invAfterPurchase.id } });
  assert.equal(invAfterDefect.quantity, 3, 'Defective units must not go back to sellable stock');
  assert.equal(invAfterDefect.defectiveQuantity, 2);

  // Staff cannot approve refund above threshold (100). Admin can.
  await assert.rejects(
    refunds.create({ returnId: created.id, amount: 200, method: 'CASH', idempotencyKey: 'refund-staff' }, { id: staff.id, role: Role.STAFF }, {}),
    /administrator approval/,
  );
  const resolved = await returns.resolve(created.id, admin, { resolution: ReturnResolution.REFUND, refundMethod: 'CASH', idempotencyKey: 'resolve-1', note: 'Full refund' }, {});
  assert.equal(resolved.status, ReturnStatus.REFUNDED);
  assert.equal(resolved.refundedAmount, 200);
  const orderAfterRefund = await db.order.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(orderAfterRefund.paymentStatus, 'REFUNDED');
  await assert.rejects(
    refunds.create({ orderId: order.id, amount: 1, method: 'CASH', idempotencyKey: 'extra' }, { id: admin.id, role: Role.ADMIN }, {}),
    /exceeds the remaining paid amount/,
  );
  // Resolve again is idempotent; closing works.
  await returns.resolve(created.id, admin, { resolution: ReturnResolution.REFUND }, {});
  await returns.close(created.id, staff, { note: 'Done' }, {});

  // Supplier claim groups the defective return; expected credit = unitCost * qty.
  const claim = await claims.create({ supplierId: supplier.id, returnIds: [created.id] }, { id: staff.id, role: Role.STAFF }, {});
  assert.equal(claim.status, SupplierReturnStatus.DRAFT);
  assert.equal(claim.expectedCredit, 80);
  await assert.rejects(
    claims.create({ supplierId: supplier.id, returnIds: [created.id] }, { id: staff.id, role: Role.STAFF }, {}),
    /already included|No inspected/,
  );
  await assert.rejects(claims.updateStatus(claim.id, { status: SupplierReturnStatus.CREDIT_NOTE_RECEIVED }, { id: staff.id, role: Role.STAFF }, {}), /Cannot change supplier claim status/);
  await claims.updateStatus(claim.id, { status: SupplierReturnStatus.SENT }, { id: staff.id, role: Role.STAFF }, {});
  const invWhileSent = await db.inventory.findUniqueOrThrow({ where: { id: invAfterPurchase.id } });
  assert.equal(invWhileSent.defectiveQuantity, 0, 'Units sent to supplier leave the defective bucket');
  await claims.updateStatus(claim.id, { status: SupplierReturnStatus.ACCEPTED }, { id: staff.id, role: Role.STAFF }, {});
  const credited = await claims.updateStatus(claim.id, { status: SupplierReturnStatus.CREDIT_NOTE_RECEIVED, actualCredit: 70, note: 'Partial credit' }, { id: staff.id, role: Role.STAFF }, {});
  assert.equal(credited.actualCredit, 70);
  assert.equal(credited.items[0].actualCredit, 70);

  // Second flow: resellable return, partial refund, refund cap + idempotency.
  const order2 = await db.order.create({
    data: {
      orderNumber: 'ORD-RET-2', userId: customer.id, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID,
      subtotal: 300, totalAmount: 300, shippingAddress: {}, deliveredAt: new Date(),
      items: { create: { productId: product.id, supplierId: supplier.id, purchaseBatchId: batch.id, stockLotId: lot.id, warehouseId: warehouse.id, name: 'Test Speaker', sku: 'TST-SPK', unitPrice: 100, quantity: 3, totalPrice: 300, unitCost: 40 } },
      payments: { create: { amount: 300, method: PaymentMethod.BANK_TRANSFER, status: PaymentStatus.PAID } },
    },
    include: { items: true },
  });
  const item2 = order2.items[0];
  const ret2 = await returns.create({ saleItemId: item2.id, reason: 'CHANGED_MIND', requestedResolution: ReturnResolution.REFUND, quantity: 1 }, customer, {});
  await returns.approve(ret2.id, staff, {}, {});
  await returns.receive(ret2.id, staff, {}, {});
  await returns.inspect(ret2.id, staff, { outcome: 'RESELLABLE' }, {});
  const invAfterResell = await db.inventory.findUniqueOrThrow({ where: { id: invAfterPurchase.id } });
  assert.equal(invAfterResell.quantity, 4, 'Resellable return goes back to sellable stock');
  assert.equal(invAfterResell.defectiveQuantity, 0);

  // Partial refund (<= item value 100 and threshold 100 so staff is allowed), idempotent retry.
  const partial = await refunds.create({ returnId: ret2.id, amount: 100, method: 'CASH', idempotencyKey: 'partial-1' }, { id: staff.id, role: Role.STAFF }, {});
  assert.equal(partial.refund.amount, 100);
  assert.equal(partial.idempotent, false);
  const replay = await refunds.create({ returnId: ret2.id, amount: 100, method: 'CASH', idempotencyKey: 'partial-1' }, { id: staff.id, role: Role.STAFF }, {});
  assert.equal(replay.idempotent, true);
  assert.equal(replay.refund.id, partial.refund.id);
  await assert.rejects(
    refunds.create({ returnId: ret2.id, amount: 10, method: 'CASH', idempotencyKey: 'partial-2' }, { id: staff.id, role: Role.STAFF }, {}),
    /exceeds the return value/,
  );
  await assert.rejects(
    refunds.create({ orderId: order2.id, amount: 250, method: 'CASH', idempotencyKey: 'order-over' }, { id: admin.id, role: Role.ADMIN }, {}),
    /exceeds the remaining paid amount/,
  );
  const order2Full = await refunds.create({ orderId: order2.id, amount: 100, method: 'CASH', idempotencyKey: 'order-rest' }, { id: staff.id, role: Role.STAFF }, {});
  assert.equal(order2Full.refund.amount, 100);

  // Supplier defect dashboard + reports
  const defects = await returns.supplierDefects(supplier.id, {});
  assert.equal(defects.supplier.name, 'Alpha Traders');
  assert.equal(defects.summary.defectiveUnits, 2);
  assert.equal(defects.summary.purchasedUnits, 5);
  assert.equal(defects.summary.defectRate, 40);
  assert.equal(defects.summary.totalClaims, 1);
  assert.equal(defects.summary.creditDue, 10);

  const report = await reports.summary({});
  assert.equal(report.returns.total, 2);
  assert.equal(report.refunds.total, 400);
  assert.ok(report.suppliers.some((row) => row.supplierId === supplier.id && row.defectiveUnits === 2));
  assert.equal(report.supplierClaims.totalExpected, 80);
  assert.equal(report.supplierClaims.totalActual, 70);
  assert.ok(report.returns.avgResolutionHours !== null);
  assert.ok(report.returns.byReason.some((row) => row.reason === 'DEFECTIVE' && row.count === 1));
});
