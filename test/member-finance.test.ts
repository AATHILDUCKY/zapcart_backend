import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/audit/audit.service';
import { FinanceService } from '../src/finance/finance.service';
import { AdminFinanceController } from '../src/finance/finance.controller';
import { FinanceAccessGuard } from '../src/finance/finance-access.guard';
import { DeliveriesService } from '../src/deliveries/deliveries.service';
import { OrdersService } from '../src/orders/orders.service';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { AdminService } from '../src/admin/admin.service';
import { ProductsService } from '../src/products/products.service';
import { ShopsService } from '../src/shops/shops.service';
import { isMainAdminAccount } from '../src/common/utils/privileges';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { Reflector } from '@nestjs/core';
import { allocate, investmentWindow } from '../src/finance/accounting';

test('main-admin-only routes reject non-main staff and admins', () => {
  const guard = new RolesGuard(new Reflector());
  const handler = () => undefined;
  Reflect.defineMetadata('mainAdminOnly', true, handler);
  const contextFor = (isMainAdmin: boolean) => ({
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => ({ user: { role: Role.ADMIN, isMainAdmin } }) }),
  }) as never;
  assert.throws(() => guard.canActivate(contextFor(false)), /Main administrator access/);
  assert.equal(guard.canActivate(contextFor(true)), true);
});

test('finance workspace accepts finance managers and the main administrator only', () => {
  const guard = new FinanceAccessGuard();
  const contextFor = (role: Role, isMainAdmin: boolean) => ({
    switchToHttp: () => ({ getRequest: () => ({ user: { role, isMainAdmin } }) }),
  }) as never;
  assert.equal(guard.canActivate(contextFor(Role.FINANCE, false)), true);
  assert.equal(guard.canActivate(contextFor(Role.ADMIN, true)), true);
  assert.throws(() => guard.canActivate(contextFor(Role.ADMIN, false)), /Finance manager/);
  assert.throws(() => guard.canActivate(contextFor(Role.STAFF, false)), /Finance manager/);
});

test('only the main admin can use the direct investor and approval routes', () => {
  for (const handler of [AdminFinanceController.prototype.createInvestor,
    AdminFinanceController.prototype.approveInvestorRequest,
    AdminFinanceController.prototype.rejectInvestorRequest]) {
    assert.equal(Reflect.getMetadata('mainAdminOnly', handler), true);
    assert.deepEqual(Reflect.getMetadata('roles', handler), [Role.ADMIN]);
  }
  assert.deepEqual(Reflect.getMetadata('roles', AdminFinanceController.prototype.submitInvestorRequest), [Role.FINANCE]);
});

test('Colombo calendar accepts any day and activates mid-month contributions on the next month start', () => {
  assert.deepEqual(investmentWindow(new Date('2026-12-15T00:00:00Z')), {
    open: true, activatesNow: false, date: '2027-01-01',
    nextActivationAt: '2026-12-31T18:30:00.000Z', timeZone: 'Asia/Colombo',
  });
  assert.deepEqual(investmentWindow(new Date('2026-12-31T18:29:59Z')), {
    open: true, activatesNow: false, date: '2027-01-01',
    nextActivationAt: '2026-12-31T18:30:00.000Z', timeZone: 'Asia/Colombo',
  });
  assert.deepEqual(investmentWindow(new Date('2026-12-31T18:30:00Z')), {
    open: true, activatesNow: true, date: '2027-01-01',
    nextActivationAt: '2027-01-31T18:30:00.000Z', timeZone: 'Asia/Colombo',
  });
  assert.deepEqual(investmentWindow(new Date('2027-01-01T18:29:59Z')), {
    open: true, activatesNow: true, date: '2027-01-01',
    nextActivationAt: '2027-01-31T18:30:00.000Z', timeZone: 'Asia/Colombo',
  });
  assert.deepEqual(investmentWindow(new Date('2027-01-01T18:30:00Z')), {
    open: true, activatesNow: false, date: '2027-02-01',
    nextActivationAt: '2027-01-31T18:30:00.000Z', timeZone: 'Asia/Colombo',
  });
});

test('largest remainders preserve every cent including the retained share', () => {
  assert.deepEqual(allocate(1n,[5000n,5000n]),[1n,0n]);
  assert.deepEqual(allocate(100n,[3333n,3333n,3333n,1n]),[34n,33n,33n,0n]);
  for (let n = 0n; n < 300n; n++) assert.equal(allocate(n,[5n,7n,1n]).reduce((a,b)=>a+b),n);
});

const url = process.env.DATABASE_URL;
const isolated = url && ( /^\/zapcart_accounts_test_\d+$/.test(new URL(url).pathname)
  || /^zapcart_accounts_test_\d+$/.test(new URL(url).searchParams.get('schema') ?? '') );
test('spending posts expense and member capital once', {skip: !isolated}, async t => {
  const db = new PrismaService();
  t.after(() => db.$disconnect());
  assert.equal(await db.user.count(), 0, 'Use an empty migrated test database');
  const finance = new FinanceService(db, new AuditService(db));
  const admin = await db.user.create({ data: { name: 'Finance manager', email: 'finance@example.test',
    passwordHash: 'unused', role: Role.FINANCE } });
  const member = await db.user.create({ data: { name: 'Member', email: 'member@example.test', passwordHash: 'unused' } });
  const investor = await finance.createInvestor({ userId: member.id, profitPercentage: 25 }, admin.id, {});
  const requestId = randomUUID();
  const expense = { requestId, title: 'Packaging supplies', amount: 7.25,
    fundingSource: 'MEMBER' as const, investorId: investor.id };
  await finance.createSpending(expense, admin.id, {});
  await finance.createSpending(expense, admin.id, {});
  assert.equal((await finance.investorSelf(member.id)).profile!.totalInvested, 7.25);
  assert.equal(await db.investmentTransaction.count({ where: { requestId } }), 1);
  assert.equal((await finance.listSpending())[0].memberName, 'Member');
  assert.equal((await finance.summary()).memberSpending, 7.25);
  await assert.rejects(finance.createSpending({ ...expense, amount: 8 }, admin.id, {}), /reference was already used/);
  await finance.createSpending({ requestId: randomUUID(), title: 'Office supplies', amount: 5,
    fundingSource: 'COMPANY' }, admin.id, {});
  const summary = await finance.summary();
  assert.equal(summary.companySpending, 5);
  assert.equal(summary.marketplace.remaining, -12.25);
  assert.equal((await finance.investorSelf(member.id)).profile!.profitPercentage, 25);
  await assert.rejects(finance.distributeAvailableProfit(randomUUID(), admin.id, {}), /no available marketplace profit/);
  const otherProfit = await finance.createRevenue({ title: 'Verified other profit', amount: 10, source: 'OTHER' }, admin.id, {});
  await finance.distributeRevenue(otherProfit.id, admin.id, {});
  assert.equal((await finance.investorSelf(member.id)).profile!.profitBalance, 2.5);
  await db.order.create({ data: { orderNumber: 'FINANCE-SETTLED-1', userId: member.id,
    status: 'DELIVERED', paymentStatus: 'PAID', subtotal: 100, totalAmount: 100, shippingAddress: {},
    items: { create: { name: 'Direct sale', sku: 'DIRECT-1', unitPrice: 100, quantity: 1,
      totalPrice: 100, netSales: 100, platformFee: 0, unitCost: 50 } } } });
  const profitReference = randomUUID();
  const posted = await finance.distributeAvailableProfit(profitReference, admin.id, {});
  assert.equal(posted.amount, 37.75);
  assert.equal(posted.distributedAmount, 9.44);
  await finance.distributeAvailableProfit(profitReference, admin.id, {});
  assert.equal((await finance.investorSelf(member.id)).profile!.profitBalance, 11.94);
  assert.equal((await finance.summary()).marketplace.remaining, 0);
  const mainAdmin = await db.user.create({ data: { name: 'Main admin', email: 'main-admin@example.test',
    passwordHash: 'unused', role: Role.ADMIN } });
  assert.ok((await finance.listMembers()).some(user => user.id === mainAdmin.id));
  const reimbursement = await finance.createSpending({ requestId: randomUUID(), title: 'Printer paper',
    amount: 12.5, fundingSource: 'MEMBER', memberUserId: mainAdmin.id,
    settlementType: 'REIMBURSE' }, admin.id, {});
  assert.equal(await db.investorProfile.count({ where: { userId: mainAdmin.id } }), 0);
  assert.equal((await finance.summary()).reimbursementsOwed, 12.5);
  assert.equal((await finance.listSpending()).find(row => row.id === reimbursement.id)?.memberName, 'Main admin');
  const reimbursementRequest = randomUUID();
  await finance.reimburseSpending(reimbursement.id, { requestId: reimbursementRequest }, admin.id, {});
  await finance.reimburseSpending(reimbursement.id, { requestId: reimbursementRequest }, admin.id, {});
  assert.equal((await finance.summary()).reimbursementsOwed, 0);
  await assert.rejects(finance.reimburseSpending(reimbursement.id, { requestId: randomUUID() }, admin.id, {}), /already reimbursed/);
  await assert.rejects(finance.createSpending({ requestId: randomUUID(), title: 'Office chair', amount: 20,
    fundingSource: 'MEMBER', memberUserId: mainAdmin.id, settlementType: 'INVEST' }, admin.id, {}), /must approve/);
  const requested = await finance.submitInvestorRequest({ userId: mainAdmin.id, profitPercentage: 0 }, admin.id, {});
  assert.equal(requested.status, 'PENDING');
  assert.equal(await db.investorProfile.count({ where: { userId: mainAdmin.id } }), 0);
  assert.equal((await finance.listInvestorRequests()).find(row => row.id === requested.id)?.userName, 'Main admin');
  await finance.approveInvestorRequest(requested.id, mainAdmin.id, {});
  await assert.rejects(finance.approveInvestorRequest(requested.id, mainAdmin.id, {}), /already been reviewed/);
  await finance.createSpending({ requestId: randomUUID(), title: 'Office chair', amount: 20,
    fundingSource: 'MEMBER', memberUserId: mainAdmin.id, settlementType: 'INVEST' }, admin.id, {});
  const newProfile = await db.investorProfile.findUniqueOrThrow({ where: { userId: mainAdmin.id } });
  assert.equal(Number(newProfile.totalInvested), 20);
  assert.equal(Number(newProfile.profitPercentage), 0);
  const another = await db.user.create({ data: { name: 'New staff', email: 'new-staff@example.test',
    passwordHash: 'unused', role: Role.STAFF } });
  const rejectedRequest = await finance.submitInvestorRequest({ userId: another.id, profitPercentage: 5 }, admin.id, {});
  await assert.rejects(finance.submitInvestorRequest({ userId: another.id, profitPercentage: 5 }, admin.id, {}), /already waiting/);
  await finance.rejectInvestorRequest(rejectedRequest.id, mainAdmin.id, 'Not approved', {});
  assert.equal(await db.investorProfile.count({ where: { userId: another.id } }), 0);
  assert.equal((await finance.listInvestorRequests()).find(row => row.id === rejectedRequest.id)?.status, 'REJECTED');
});
test('paid checkout, rotation, expenses, distributions, payouts, reinvestment and refunds', {skip: !isolated}, async t => {
  const db = new PrismaService();
  t.after(() => db.$disconnect());
  assert.equal(await db.user.count(), 0, 'Use an empty migrated test database');
  const audit = new AuditService(db);
  const finance = new FinanceService(db, audit);
  const dispatch = new DeliveriesService(db, audit, finance);
  const mail = { sendOrderConfirmation: async () => {}, sendOrderStatusUpdate: async () => {}, sendLowStockAlert: async () => {} };
  const orders = new OrdersService(db, new ConfigService(), mail as never, audit, dispatch);
  const adminService = new AdminService(db, audit, mail as never);
  const productsService = new ProductsService(db, audit, { embed: async () => { throw new Error('skip embedding in tests'); } } as never);
  const shopsService = new ShopsService(db, audit);
  const user = (name: string) => db.user.create({ data: { name, email: name+'@example.test', passwordHash:'unused' } });
  const admin = await user('admin'), owner = await user('owner'), rider = await user('rider'), buyer = await user('buyer');
  const args = [admin.id, {}] as const;
  t.mock.timers.enable({apis:['Date'], now:new Date('2026-12-15T00:00:00Z')});
  // Mid-month contributions are accepted immediately but stay pending until the next month start.
  const saver = await user('saver');
  const seeded = await finance.createInvestor({userId:saver.id,profitPercentage:0,initialAmount:80000}, ...args);
  assert.equal(seeded.totalInvested, 0);
  assert.equal(seeded.pendingInvestment, 80000);
  const midMonthWindow = (await finance.summary()).investmentWindow;
  assert.equal(midMonthWindow.open, true);
  assert.equal(midMonthWindow.activatesNow, false);
  assert.equal(midMonthWindow.date, '2027-01-01');
  const one = await finance.createInvestor({userId:owner.id,profitPercentage:60}, ...args);
  const midMonthTopUp = await finance.addInvestment(one.id,{amount:1000},...args);
  assert.equal(midMonthTopUp.totalInvested, 0);
  assert.equal(midMonthTopUp.pendingInvestment, 1000);
  assert.equal((await finance.summary()).pendingInvested, 81000);
  await finance.createInvestor({userId:rider.id,profitPercentage:30}, ...args);
  await assert.rejects(finance.updateInvestor(one.id,{profitPercentage:75},...args),/100%/);
  const a = await dispatch.createPartner({userId:owner.id},...args);
  const b = await dispatch.createPartner({userId:rider.id},...args);
  const shop = await db.shop.create({data:{name:'shop',slug:'shop',ownerId:owner.id,platformPercentage:10}});
  const cat = await db.category.create({data:{name:'Food',slug:'food'}});
  const colomboWarehouse = await db.warehouse.create({data:{name:'Colombo Test Depot',code:'CMBTEST',city:'Colombo',latitude:6.9271,longitude:79.8612,isActive:true}});
  const products = await Promise.all([0,1].map(i => db.product.create({data:{description:'Test item',name:'Item '+i,slug:'item-'+i,sku:'sku'+i,
    categoryId:cat.id,shopId:i ? shop.id:null,costPrice:i ? 30:null,price:100,inventory:{create:{quantity:20,warehouseId:colomboWarehouse.id}}}})));
  const coupon = await db.coupon.create({data:{code:'TEST',discountType:'FIXED',discountValue:20}});
  await db.cart.create({data:{userId:buyer.id,couponId:coupon.id,items:{create:products.map(p=>({productId:p.id,quantity:1}))}}});
  const order = await orders.create(buyer.id,{paymentMethod:'COD',shippingAddress:{fullName:'Test Buyer',city:'Colombo',line1:'Test road',postalCode:'00001',phone:'000000',latitude:6.9271,longitude:79.8612}},{});
  assert.equal(order.currency,'LKR');
  assert.equal((order.shippingAddress as { latitude?: number }).latitude, 6.9271);
  assert.equal(order.items.some(item=>'unitCost' in item),false);
  assert.equal(Number(order.items.find(i=>i.productId===products[1].id)?.platformFee),9);
  await db.shop.update({where:{id:shop.id},data:{platformPercentage:50}});
  const delivery = await dispatch.create({orderId:order.id,distanceKm:2,fee:5},...args);
  const first = delivery.partner!.id === a.id ? a : b;
  const second = first.id === a.id ? b : a;
  await dispatch.forward(delivery.id,first.userId);
  await assert.rejects(dispatch.updateStatus(delivery.id,{status:'PICKED_UP'},first.userId,{},{requirePartnerUserId:first.userId}),/not assigned/);
  await dispatch.updateStatus(delivery.id,{status:'PICKED_UP'},second.userId,{},{requirePartnerUserId:second.userId});
  await dispatch.updateStatus(delivery.id,{status:'DELIVERED'},second.userId,{},{requirePartnerUserId:second.userId});
  await dispatch.updateStatus(delivery.id,{status:'DELIVERED'},second.userId,{},{requirePartnerUserId:second.userId});
  const account = await finance.investorSelf(owner.id);
  assert.equal(account.earnings.sellerProceeds,81);
  assert.equal(account.earnings.sellerMargin,51);
  assert.equal((await finance.investorSelf(second.userId)).earnings.deliveryAvailable,5);
  await assert.rejects(finance.createRevenue({title:'settlement',amount:1,source:'MARKETPLACE'},...args),/missing costs/);
  const [missing] = await finance.missingCosts();
  await finance.recordCost(missing.id,40,...args);
  await finance.createRevenue({title:'Packing',amount:4,source:'EXPENSE'},...args);
  assert.equal((await finance.summary()).marketplace.remaining,50);
  const revenue = await finance.createRevenue({title:'Profit',amount:50,source:'MARKETPLACE'},...args);
  await assert.rejects(finance.createRevenue({title:'extra',amount:1,source:'MARKETPLACE'},...args),/exceeds/);
  await Promise.all([finance.distributeRevenue(revenue.id,...args),finance.distributeRevenue(revenue.id,...args)]);
  assert.equal((await finance.investorSelf(owner.id)).profile?.profitBalance,30);
  await finance.reinvest(one.id,{amount:5},admin.id,{});
  const midMonthProfile = (await finance.investorSelf(owner.id)).profile!;
  assert.equal(midMonthProfile.profitBalance,25);
  assert.equal(midMonthProfile.totalInvested,0);
  assert.equal(midMonthProfile.pendingInvestment,1005);
  t.mock.timers.setTime(new Date('2026-12-31T18:30:00Z').getTime());
  await finance.addInvestment(one.id,{amount:80000},...args);
  const activatedProfile = (await finance.investorSelf(owner.id)).profile!;
  assert.equal(activatedProfile.totalInvested,81005);
  assert.equal(activatedProfile.pendingInvestment,0);
  assert.equal((await finance.investorSelf(saver.id)).profile!.totalInvested,80000);
  const attempts = await Promise.allSettled([1,2].map(()=>finance.reinvest(one.id,{amount:20},admin.id,{})));
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  const firstClaim = await dispatch.requestClaim(second.userId, { amount: 2, note: 'Fuel' }, {});
  await assert.rejects(dispatch.requestClaim(second.userId, { amount: 1 }, {}), /pending claim/);
  const approvedClaim = await finance.approveClaim(firstClaim.id, admin.id, {});
  assert.equal(approvedClaim.status, 'APPROVED');
  assert.equal((await finance.investorSelf(second.userId)).earnings.deliveryAvailable, 3);
  const rejectedClaim = await dispatch.requestClaim(second.userId, { amount: 1 }, {});
  await finance.rejectClaim(rejectedClaim.id, 'Not yet', admin.id, {});
  assert.equal((await finance.investorSelf(second.userId)).earnings.deliveryAvailable, 3);
  const request = {amount:3,fundingSource:'DELIVERY' as const,requestId:randomUUID()};
  const secondProfile = (await finance.investorSelf(second.userId)).profile!;
  await Promise.all([1,2].map(()=>finance.reinvest(secondProfile.id,request,admin.id,{})));
  assert.equal((await finance.investorSelf(second.userId)).earnings.deliveryAvailable,0);
  assert.equal((await finance.investorSelf(owner.id)).profile?.profitBalance,5);
  const payment = {amount:10,fundingSource:'STORE' as const,requestId:randomUUID()};
  await Promise.all([1,2].map(()=>finance.recordEarningsPayout(owner.id,payment,...args)));
  assert.equal((await finance.investorSelf(owner.id)).earnings.storeAvailable,71);
  await orders.updateStatus(order.id,{status:'REFUNDED'},...args);
  assert.equal((await finance.investorSelf(owner.id)).earnings.storeAvailable,-10);
  assert.equal((await finance.summary()).marketplace.remaining,-59);
  assert.equal((await finance.investorSelf(second.userId)).earnings.deliveryEarned,5);
  await dispatch.availability(a.userId,false);
  await dispatch.availability(b.userId,false);
  const waitingOrder = await db.order.create({data:{orderNumber:'waiting',userId:buyer.id,subtotal:1,totalAmount:1,shippingAddress:{}}});
  const waiting = await dispatch.create({orderId:waitingOrder.id,distanceKm:1,fee:3},...args);
  assert.equal(waiting.status,'UNASSIGNED');
  await dispatch.availability(a.userId,true);
  await dispatch.claim(a.userId);
  assert.equal((await db.delivery.findUniqueOrThrow({where:{id:waiting.id}})).partnerId,a.id);
  await db.deliveryFeeRule.create({data:{label:'Local base',minKm:0,maxKm:5,fee:60}});
  await dispatch.availability(b.userId,true);
  const ready = await db.order.create({data:{orderNumber:'ready',userId:buyer.id,status:'PROCESSING',subtotal:1,totalAmount:1,shippingAddress:{}}});
  await orders.updateStatus(ready.id,{status:'SHIPPED'},...args);
  const automatic = await db.delivery.findUniqueOrThrow({where:{orderId:ready.id}});
  assert.equal(automatic.partnerId,b.id);
  assert.equal(Number(automatic.fee),60);

  // Investor profiles are managed in Finance; team capabilities cannot grant them.
  await assert.rejects(adminService.createUser({
    email: 'multi@example.test', name: 'Multi Member', password: 'Password123!', phone: '0771234567',
    capabilities: [Role.DELIVERY, Role.INVESTOR], investorProfitPercentage: 10,
  }, admin.id, {}), /managed in Finance/);
  const multi = await adminService.createUser({
    email: 'multi@example.test', name: 'Multi Member', password: 'Password123!', phone: '0771234567',
    capabilities: [Role.DELIVERY, Role.SELLER],
  }, admin.id, {});
  await finance.createInvestor({ userId: multi.id, profitPercentage: 10 }, admin.id, {});
  const multiRow = await db.user.findUniqueOrThrow({ where: { id: multi.id }, include: { investorProfile: true, deliveryPartner: true } });
  assert.equal(Number(multiRow.investorProfile?.profitPercentage), 10);
  assert.equal(multiRow.investorProfile?.isActive, true);
  assert.equal(multiRow.deliveryPartner?.isActive, true);
  const deliveryList = await adminService.listUsers({ role: 'DELIVERY' });
  assert.ok(deliveryList.items.some((item) => item.email === 'multi@example.test'));
  const investorList = await adminService.listUsers({ role: 'INVESTOR' });
  assert.ok(investorList.items.some((item) => item.email === 'multi@example.test'));
  await assert.rejects(adminService.updateUser(multi.id, { capabilities: [Role.DELIVERY, Role.INVESTOR] }, admin.id, {}), /managed in Finance/);
  // One member can hold multiple roles; all selected roles are stored and exposed as capabilities.
  const boss = await adminService.createUser({
    email: 'boss@example.test', name: 'Boss Member', password: 'Password123!',
    capabilities: [Role.DELIVERY, Role.ADMIN, Role.FINANCE],
  }, admin.id, {});
  assert.equal(boss.role, Role.ADMIN);
  assert.deepEqual(
    [...boss.capabilities].sort(),
    [Role.ADMIN, Role.DELIVERY, Role.FINANCE].sort(),
  );
  assert.equal((await db.deliveryPartner.findUniqueOrThrow({ where: { userId: boss.id } })).isActive, true);
  assert.deepEqual(
    [...(await db.user.findUniqueOrThrow({ where: { id: boss.id } })).roles].sort(),
    [Role.ADMIN, Role.DELIVERY, Role.FINANCE].sort(),
  );
  await assert.rejects(adminService.updateUser(boss.id, { capabilities: [Role.DELIVERY] }, admin.id, {}), /active administrator/);
  const multiWorkspace = await adminService.createUser({
    email: 'multi-workspace@example.test', name: 'Multi Workspace', password: 'Password123!',
    capabilities: [Role.STAFF, Role.FINANCE, Role.CUSTOMER_SUPPORT, Role.PRODUCT_MANAGER, Role.SELLER, Role.DELIVERY],
  }, admin.id, {});
  assert.equal(multiWorkspace.role, Role.FINANCE);
  assert.deepEqual(
    [...multiWorkspace.capabilities].sort(),
    [Role.STAFF, Role.FINANCE, Role.CUSTOMER_SUPPORT, Role.PRODUCT_MANAGER, Role.SELLER, Role.DELIVERY].sort(),
  );
  const multiStaff = await adminService.updateUser(multiWorkspace.id, {
    capabilities: [Role.STAFF, Role.FINANCE, Role.CUSTOMER_SUPPORT, Role.PRODUCT_MANAGER, Role.SELLER, Role.DELIVERY],
  }, admin.id, {});
  assert.ok(multiStaff.capabilities.includes(Role.FINANCE));
  assert.ok(multiStaff.capabilities.includes(Role.STAFF));
  assert.ok((await adminService.listUsers({ role: 'FINANCE' })).items.some((item) => item.email === 'multi-workspace@example.test'));
  assert.ok((await adminService.listUsers({ role: 'PRODUCT_MANAGER' })).items.some((item) => item.email === 'multi-workspace@example.test'));
  await adminService.updateUser(multiWorkspace.id, { capabilities: [Role.CUSTOMER] }, admin.id, {});
  const updatedMulti = await adminService.updateUser(multi.id, { capabilities: [Role.DELIVERY, Role.SELLER] }, admin.id, {});
  assert.equal(updatedMulti.role, Role.SELLER);
  // Delivery access is explicit: removing the DELIVERY capability revokes the
  // courier profile; re-granting turns it back on without losing vehicle/zone.
  await adminService.updateUser(multi.id, { capabilities: [Role.SELLER] }, admin.id, {});
  const afterMulti = await db.user.findUniqueOrThrow({ where: { id: multi.id }, include: { investorProfile: true, deliveryPartner: true } });
  assert.equal(afterMulti.deliveryPartner?.isActive, false);
  assert.equal(afterMulti.investorProfile?.isActive, true);
  await assert.rejects(dispatch.availability(multi.id, true), /Delivery access is not enabled/);
  await adminService.updateUser(multi.id, { capabilities: [Role.DELIVERY, Role.SELLER] }, admin.id, {});
  assert.equal((await db.deliveryPartner.findUniqueOrThrow({ where: { userId: multi.id } })).isActive, true);
  const listedMulti = (await adminService.listUsers({ role: 'INVESTOR' })).items.find((item) => item.email === 'multi@example.test');
  assert.ok(listedMulti?.investorProfile?.legacy);
  await adminService.updateUser(multi.id, { deliveryVehicleType: 'Scooter', deliveryZone: 'Colombo', deliveryAvailable: false }, admin.id, {});
  const detailedPartner = await db.deliveryPartner.findUniqueOrThrow({ where: { userId: multi.id } });
  assert.equal(detailedPartner.vehicleType, 'Scooter');
  assert.equal(detailedPartner.zone, 'Colombo');
  assert.equal(detailedPartner.available, false);
  // A member created without DELIVERY gets no courier profile and cannot take deliveries.
  const plain = await adminService.createUser({
    email: `plain.${Date.now()}@example.test`, name: 'Plain Buyer', password: 'Password123!', capabilities: [Role.CUSTOMER],
  }, admin.id, {});
  assert.equal(await db.deliveryPartner.findUnique({ where: { userId: plain.id } }), null);
  await assert.rejects(dispatch.availability(plain.id, true), /Delivery access is not enabled/);
  await assert.rejects(dispatch.claim(plain.id), /Delivery access is not enabled/);
  assert.equal((await dispatch.partnerAssignments(plain.id)).deliveryAccess.enabled, false);
  // Granting via Team & roles turns access on; the member's primary role stays CUSTOMER.
  const granted = await adminService.updateUser(plain.id, { capabilities: [Role.CUSTOMER, Role.DELIVERY] }, admin.id, {});
  assert.equal(granted.role, Role.DELIVERY);
  assert.equal((await db.deliveryPartner.findUniqueOrThrow({ where: { userId: plain.id } })).isActive, true);
  assert.equal((await dispatch.partnerAssignments(plain.id)).deliveryAccess.enabled, true);
  // Admin courier search lists only members with delivery access (not plain buyers).
  const couriers = await dispatch.searchCouriers({ search: 'Plain Buyer' });
  assert.equal(couriers.length, 1);
  assert.equal((await dispatch.searchCouriers({ search: 'buyer' })).some((row) => row.userId === buyer.id), false);

  // Safe member deletion: remove a new member with no history, protect records and last admin.
  const disposable = await adminService.createUser({
    email: 'delete@example.test', name: 'Delete Me', password: 'Password123!',
    capabilities: [Role.DELIVERY],
  }, admin.id, {});
  assert.ok(await db.deliveryPartner.findUnique({ where: { userId: disposable.id } }));
  await assert.rejects(adminService.deleteUser(admin.id, admin.id, {}), /own account/);
  await assert.rejects(adminService.deleteUser(owner.id, admin.id, {}), /owns a store|order history/);
  await assert.rejects(adminService.deleteUser(buyer.id, admin.id, {}), /order history/);
  await assert.rejects(adminService.deleteUser(boss.id, admin.id, {}), /active administrator/);
  assert.deepEqual(await adminService.deleteUser(disposable.id, admin.id, {}), { deleted: true });
  assert.equal(await db.user.findUnique({ where: { id: disposable.id } }), null);
  assert.equal(await db.deliveryPartner.findUnique({ where: { userId: disposable.id } }), null);

  // Admin product operations are scoped to the ZapCart official store; seller operations stay in their own store.
  const directProduct = await productsService.create({
    name: 'ZapCart Direct', description: 'Official ZapCart store product description', sku: 'ZC-DIRECT-1',
    categoryId: cat.id, price: 50, stock: 3,
  }, admin.id, {}, { shopId: null });
  const partnerProduct = await productsService.create({
    name: 'Partner Store Item', description: 'Partner store product description', sku: 'PARTNER-ITEM-1',
    categoryId: cat.id, price: 60, stock: 2,
  }, owner.id, {}, { shopId: shop.id });
  const directList = await productsService.listAdmin({}, { shopId: null });
  assert.ok(directList.items.some((item) => item.id === directProduct.id));
  assert.ok(!directList.items.some((item) => item.id === partnerProduct.id));
  await assert.rejects(productsService.findOne(partnerProduct.id, true, { shopId: null }), /Product not found/);
  await assert.rejects(productsService.update(partnerProduct.id, { price: 65 }, admin.id, {}, { shopId: null }), /Product not found/);
  await assert.rejects(productsService.remove(partnerProduct.id, admin.id, {}, { shopId: null }), /Product not found/);
  await assert.rejects(productsService.update(directProduct.id, { price: 55 }, owner.id, {}, { shopId: shop.id }), /Product not found/);

  // Only the admin flow creates stores; a member without one gets a store assigned by the admin.
  const storeCandidate = await adminService.createUser({
    email: 'store-owner@example.test', name: 'Store Candidate', password: 'Password123!', capabilities: [],
  }, admin.id, {});
  const adminCreatedShop = await shopsService.adminCreate({ ownerId: storeCandidate.id, name: 'Candidate Store', platformPercentage: 12 }, admin.id, {});
  assert.equal(adminCreatedShop.ownerId, storeCandidate.id);
  assert.equal(Number(adminCreatedShop.platformPercentage), 12);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: storeCandidate.id } })).role, Role.SELLER);
  await assert.rejects(shopsService.adminCreate({ ownerId: storeCandidate.id, name: 'Duplicate Store' }, admin.id, {}), /already has a store/);

  // The env-configured main administrator is protected from deactivation, demotion and deletion.
  const previousAdminUsername = process.env.ADMIN_USERNAME;
  process.env.ADMIN_USERNAME = 'root-admin';
  try {
    const rootAdmin = await db.user.create({ data: { email: 'root@example.test', username: 'root-admin', name: 'Root Admin', passwordHash: 'unused', role: Role.ADMIN } });
    assert.equal(isMainAdminAccount(rootAdmin), true);
    await assert.rejects(adminService.updateUser(rootAdmin.id, { isActive: false }, admin.id, {}), /main administrator/);
    await assert.rejects(adminService.updateUser(rootAdmin.id, { capabilities: [Role.STAFF] }, admin.id, {}), /main administrator/);
    await assert.rejects(adminService.deleteUser(rootAdmin.id, admin.id, {}), /main administrator/);
  } finally {
    if (previousAdminUsername === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = previousAdminUsername;
  }

  // One personal payment is one expense and one capital entry, even on a retry.
  const beforeSpending = await finance.summary();
  const beforeCapital = (await finance.investorSelf(owner.id)).profile!.totalInvested;
  const personalReference = randomUUID();
  const personal = { requestId: personalReference, title: 'Packaging supplies', amount: 7.25,
    fundingSource: 'MEMBER' as const, investorId: one.id };
  await finance.createSpending(personal, ...args);
  await finance.createSpending(personal, ...args);
  assert.equal((await finance.investorSelf(owner.id)).profile!.totalInvested, beforeCapital + 7.25);
  assert.equal(await db.investmentTransaction.count({ where: { requestId: personalReference } }), 1);
  assert.equal((await finance.summary()).memberSpending, beforeSpending.memberSpending + 7.25);
  await assert.rejects(finance.createSpending({ ...personal, amount: 8 }, ...args), /reference was already used/);
  await finance.createSpending({ requestId: randomUUID(), title: 'Office supplies', amount: 5,
    fundingSource: 'COMPANY' }, ...args);
  const afterSpending = await finance.summary();
  assert.equal(afterSpending.companySpending, beforeSpending.companySpending + 5);
  assert.equal(afterSpending.marketplace.remaining, beforeSpending.marketplace.remaining - 12.25);
});
