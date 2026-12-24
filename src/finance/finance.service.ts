import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ClaimStatus, Prisma, Role } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { isMainAdminAccount } from '../common/utils/privileges';
import { NotificationsService } from '../notifications/notifications.service';
import { EarningsPayoutDto, CreateInvestorDto, CreateRevenueDto, CreateSpendingDto, InvestmentAmountDto, ReimburseSpendingDto, UpdateInvestorDto } from './dto/finance.dto';

import { allocate, currency, investmentEffectiveAt, investmentWindow, marketplace, minor, money, saleTotals } from './accounting';

type Tx = Prisma.TransactionClient;
type ReqMeta = { ip?: string; headers?: Record<string, unknown> };

const investorInclude = {
  user: { select: { id: true, name: true, email: true, phone: true, role: true, isActive: true } },
} satisfies Prisma.InvestorProfileInclude;

type InvestorRow = Prisma.InvestorProfileGetPayload<{ include: typeof investorInclude }>;

@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private lkr(value: number | Prisma.Decimal) {
    return `Rs ${Number(value).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  private round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private serializeInvestor(row: InvestorRow, pendingInvestment = 0) {
    return {
      id: row.id,
      userId: row.userId,
      legacy: { invested: Number(row.legacyTotalInvested), balance: Number(row.legacyProfitBalance),
        earned: Number(row.legacyTotalProfit), withdrawn: Number(row.legacyTotalWithdrawn) },
      profitPercentage: Number(row.profitPercentage),
      totalInvested: Number(row.totalInvested),
      pendingInvestment,
      profitBalance: Number(row.profitBalance),
      totalProfit: Number(row.totalProfit),
      totalWithdrawn: Number(row.totalWithdrawn),
      isActive: row.isActive,
      note: row.note,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      user: row.user,
    };
  }

  private serializeRevenue(row: {
    id: string;
    title: string;
    amount: Prisma.Decimal;
    source: string;
    operatingExpense: Prisma.Decimal;
    note: string | null;
    occurredAt: Date;
    isDistributed: boolean;
    distributedAt: Date | null;
    createdAt: Date;
    distributions?: { amount: Prisma.Decimal; percentage: Prisma.Decimal; investor?: { user?: { id: string; name: string; email: string } } }[];
  }) {
    const distributions = (row.distributions ?? []).map((item) => ({
      amount: Number(item.amount),
      percentage: Number(item.percentage),
      investorName: item.investor?.user?.name ?? '',
      investorEmail: item.investor?.user?.email ?? '',
    }));
    const distributedAmount = this.round2(distributions.reduce((sum, item) => sum + item.amount, 0));
    const amount = Number(row.amount);
    return {
      id: row.id,
      title: row.title,
      amount,
      source: row.source, operatingExpense: Number(row.operatingExpense),
      note: row.note,
      occurredAt: row.occurredAt,
      isDistributed: row.isDistributed,
      distributedAt: row.distributedAt,
      createdAt: row.createdAt,
      distributedAmount,
      companyShare: row.isDistributed ? this.round2(amount - distributedAmount) : 0,
      distributions,
    };
  }

  async summary() {
    await this.activateDueNow();
    const [investorAgg, activeInvestors, revenueAgg, distributedAgg, deliveryAgg, market, pending, spendingGroups, reimbursementsOwed, pendingCapital] = await Promise.all([
      this.prisma.investorProfile.aggregate({
        _sum: { totalInvested: true, profitBalance: true, totalProfit: true, totalWithdrawn: true },
        _count: { _all: true },
      }),
      this.prisma.investorProfile.count({ where: { isActive: true } }),
      this.prisma.revenueEntry.aggregate({ where: { currency }, _sum: { amount: true }, _count: { _all: true } }),
      this.prisma.profitDistribution.aggregate({ where: { revenue: { currency } }, _sum: { amount: true } }),
      this.prisma.delivery.aggregate({ where: { order: { currency }, status: 'DELIVERED' }, _sum: { fee: true }, _count: { _all: true } }),
      marketplace(this.prisma),
      this.prisma.revenueEntry.aggregate({ where: { currency, isDistributed: false }, _sum: { amount: true } }),
      this.prisma.revenueEntry.groupBy({ by: ['spendingFundingSource'], where: { currency, source: 'EXPENSE' }, _sum: { operatingExpense: true } }),
      this.prisma.revenueEntry.aggregate({ where: { currency, source: 'EXPENSE', spendingSettlement: 'REIMBURSE', reimbursedAt: null }, _sum: { operatingExpense: true } }),
      this.prisma.investmentTransaction.aggregate({ where: { currency, activatedAt: null, type: { in: ['DEPOSIT', 'REINVEST'] } }, _sum: { amount: true } }),
    ]);

    const totalRevenue = Number(revenueAgg._sum.amount ?? 0);
    const totalDistributed = Number(distributedAgg._sum.amount ?? 0);
    const investorRows = await this.prisma.investorProfile.findMany({ where: { isActive: true }, select: { profitPercentage: true } });
    const totalProfitPercentage = this.round2(investorRows.reduce((sum, row) => sum + Number(row.profitPercentage), 0));

    return {
      investmentWindow: investmentWindow(), marketplace: market, currency,
      totalInvested: Number(investorAgg._sum.totalInvested ?? 0),
      pendingInvested: Number(pendingCapital._sum.amount ?? 0),
      totalProfitBalance: Number(investorAgg._sum.profitBalance ?? 0),
      totalProfit: Number(investorAgg._sum.totalProfit ?? 0),
      totalWithdrawn: Number(investorAgg._sum.totalWithdrawn ?? 0),
      investorsCount: investorAgg._count._all,
      activeInvestors,
      totalProfitPercentage,
      totalRevenue,
      totalDistributed,
      companyShare: this.round2(totalRevenue - totalDistributed - Number(pending._sum.amount ?? 0)),
      revenueEntries: revenueAgg._count._all,
      deliveryFees: Number(deliveryAgg._sum.fee ?? 0),
      deliveriesCount: deliveryAgg._count._all,
      companySpending: spendingGroups.filter(row => row.spendingFundingSource !== 'MEMBER').reduce((sum, row) => sum + Number(row._sum.operatingExpense ?? 0), 0),
      memberSpending: spendingGroups.filter(row => row.spendingFundingSource === 'MEMBER').reduce((sum, row) => sum + Number(row._sum.operatingExpense ?? 0), 0),
      reimbursementsOwed: Number(reimbursementsOwed._sum.operatingExpense ?? 0),
    };
  }

  async listInvestors() {
    await this.activateDueNow();
    const [rows, pending] = await Promise.all([
      this.prisma.investorProfile.findMany({ include: investorInclude, orderBy: { createdAt: 'desc' } }),
      this.prisma.investmentTransaction.groupBy({ by: ['investorId'],
        where: { currency, activatedAt: null, type: { in: ['DEPOSIT', 'REINVEST'] } }, _sum: { amount: true } }),
    ]);
    const pendingByInvestor = new Map(pending.map(row => [row.investorId, Number(row._sum.amount ?? 0)]));
    return rows.map((row) => this.serializeInvestor(row, pendingByInvestor.get(row.id) ?? 0));
  }

  // Finance staff need a small member picker, not the unrestricted admin user API.
  listMembers() {
    return this.prisma.user.findMany({
      where: { isActive: true, OR: [{ role: { not: 'CUSTOMER' } }, { investorProfile: { isNot: null } }] },
      select: { id: true, name: true, email: true, role: true, isActive: true },
      orderBy: { name: 'asc' },
      take: 200,
    });
  }

  async listSpending() {
    const rows = await this.prisma.revenueEntry.findMany({
      where: { currency, source: 'EXPENSE' },
      include: { paidByUser: { select: { name: true, email: true } }, paidByInvestor: { include: { user: { select: { name: true, email: true } } } } },
      orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return rows.map(row => ({ id: row.id, title: row.title, amount: Number(row.operatingExpense),
      fundingSource: row.spendingFundingSource ?? 'COMPANY', investorId: row.paidByInvestorId,
      memberUserId: row.paidByUserId, memberName: row.paidByUser?.name ?? row.paidByInvestor?.user.name ?? null,
      settlementType: row.spendingSettlement ?? (row.spendingFundingSource === 'MEMBER' ? 'INVEST' : null),
      reimbursedAt: row.reimbursedAt, note: row.note, occurredAt: row.occurredAt,
      createdAt: row.createdAt }));
  }

  async createSpending(dto: CreateSpendingDto, actorId: string, req: ReqMeta) {
    const title = dto.title.trim();
    const note = dto.note?.trim() || null;
    const amount = new Prisma.Decimal(dto.amount);
    const memberPaid = dto.fundingSource === 'MEMBER';
    const settlementType = memberPaid ? (dto.settlementType ?? 'INVEST') : null;
    const contributionAt = new Date();
    // Member-paid spending documents money already spent, so its capital is active immediately.
    const effectiveAt = contributionAt;
    const activatesNow = true;
    if (title.length < 2) throw new BadRequestException('Enter what the money was spent on.');
    if (memberPaid && !dto.memberUserId && !dto.investorId) throw new BadRequestException('Select the member who paid.');
    if (!memberPaid && (dto.memberUserId || dto.investorId || dto.settlementType)) {
      throw new BadRequestException('Company spending cannot name a member payer or settlement.');
    }
    if (settlementType === 'REIMBURSE' && dto.investorId) {
      throw new BadRequestException('Select a member, not an investor profile, for reimbursement.');
    }
    const occurredAt = dto.occurredAt ? new Date(dto.occurredAt) : new Date();
    const entry = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const previous = await tx.revenueEntry.findUnique({ where: { requestId: dto.requestId } });
      if (previous) {
        if (previous.source === 'EXPENSE' && previous.title === title && previous.operatingExpense.eq(amount) &&
          (previous.spendingFundingSource ?? 'COMPANY') === dto.fundingSource &&
          previous.spendingSettlement === settlementType &&
          (dto.memberUserId ? previous.paidByUserId === dto.memberUserId : previous.paidByInvestorId === (dto.investorId ?? null))) return previous;
        throw new ConflictException('This spending reference was already used.');
      }

      let payerId: string | null = null;
      let investorId: string | null = null;
      if (memberPaid) {
        if (dto.memberUserId) {
          payerId = dto.memberUserId;
        } else {
          const legacyInvestor = await tx.investorProfile.findUnique({ where: { id: dto.investorId! } });
          if (!legacyInvestor) throw new BadRequestException('Choose a valid member.');
          payerId = legacyInvestor.userId;
        }
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${payerId}::uuid FOR UPDATE`;
        const payer = await tx.user.findUnique({ where: { id: payerId }, include: { investorProfile: true } });
        if (!payer || !payer.isActive || (payer.role === 'CUSTOMER' && !payer.investorProfile)) {
          throw new BadRequestException('Choose an active team member who paid personally.');
        }
        if (settlementType === 'INVEST') {
          if (payer.investorProfile && !payer.investorProfile.isActive) {
            throw new BadRequestException('Reactivate this investor profile before adding capital.');
          }
          if (!payer.investorProfile) {
            const actor = await tx.user.findUnique({ where: { id: actorId } });
            if (!actor || !isMainAdminAccount(actor)) {
              throw new BadRequestException('The main admin must approve this member as an investor before adding capital.');
            }
            if (await tx.investorRequest.findFirst({ where: { userId: payer.id, status: 'PENDING' } })) {
              throw new BadRequestException('Approve the pending investor request before adding capital.');
            }
          }
          const profile = payer.investorProfile ?? await tx.investorProfile.create({
            data: { userId: payer.id, profitPercentage: 0,
              profitEligibleAt: activatesNow ? null : effectiveAt },
          });
          investorId = profile.id;
          await tx.$queryRaw`SELECT id FROM "InvestorProfile" WHERE id = ${investorId}::uuid FOR UPDATE`;
        }
      }

      const created = await tx.revenueEntry.create({ data: { requestId: dto.requestId, title,
        amount: 0, operatingExpense: amount, source: 'EXPENSE', spendingFundingSource: dto.fundingSource,
        spendingSettlement: settlementType, paidByUserId: payerId, paidByInvestorId: investorId,
        recordedById: actorId, note, occurredAt, isDistributed: true } });
      if (investorId) {
        if (activatesNow) await tx.investorProfile.update({ where: { id: investorId }, data: { totalInvested: { increment: amount } } });
        await tx.investmentTransaction.create({ data: { investorId, amount,
          type: 'DEPOSIT', fundingSource: 'PERSONAL_EXPENSE', requestId: dto.requestId,
          effectiveAt, activatedAt: activatesNow ? contributionAt : null,
          note: `Paid for ${title}` } });
      }
      return created;
    });
    await this.audit.log({ userId: actorId, action: 'SPENDING_RECORDED', entity: 'RevenueEntry', entityId: entry.id,
      description: `Recorded ${dto.fundingSource.toLowerCase()} spending of LKR ${amount} on ${title} (${settlementType ?? 'company'})`, ...requestMeta(req) });
    if (entry.paidByUserId) {
      void this.notifications?.push({
        userIds: entry.paidByUserId,
        type: 'FINANCE',
        title: settlementType === 'REIMBURSE' ? 'Reimbursement pending' : 'Personal spending recorded',
        body: settlementType === 'REIMBURSE'
          ? `${this.lkr(amount)} you paid for "${title}" is awaiting reimbursement.`
          : `${this.lkr(amount)} you paid for "${title}" was added as your investment capital.`,
        link: '/account/earnings',
        data: { entryId: entry.id, amount: Number(amount), settlementType },
      });
    }
    return { id: entry.id, title: entry.title, amount: Number(entry.operatingExpense),
      fundingSource: entry.spendingFundingSource, memberUserId: entry.paidByUserId,
      investorId: entry.paidByInvestorId, settlementType: entry.spendingSettlement,
      reimbursedAt: entry.reimbursedAt, note: entry.note, occurredAt: entry.occurredAt, createdAt: entry.createdAt };
  }

  async reimburseSpending(id: string, dto: ReimburseSpendingDto, actorId: string, req: ReqMeta) {
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "RevenueEntry" WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.revenueEntry.findUnique({ where: { id } });
      if (!current || current.source !== 'EXPENSE' || current.spendingSettlement !== 'REIMBURSE') {
        throw new NotFoundException('Reimbursement spending not found.');
      }
      if (current.reimbursedAt) {
        if (current.reimbursementRequestId === dto.requestId) return { entry: current, recorded: false };
        throw new ConflictException('This spending was already reimbursed.');
      }
      const entry = await tx.revenueEntry.update({ where: { id }, data: {
        reimbursedAt: new Date(), reimbursedById: actorId, reimbursementRequestId: dto.requestId,
      } });
      return { entry, recorded: true };
    });
    if (result.recorded) {
      await this.audit.log({ userId: actorId, action: 'SPENDING_REIMBURSED', entity: 'RevenueEntry', entityId: result.entry.id,
        description: `Recorded reimbursement of LKR ${result.entry.operatingExpense} for ${result.entry.title}`, ...requestMeta(req) });
      let payerId = result.entry.paidByUserId;
      if (!payerId && result.entry.paidByInvestorId) {
        payerId = (await this.prisma.investorProfile.findUnique({ where: { id: result.entry.paidByInvestorId }, select: { userId: true } }))?.userId ?? null;
      }
      if (payerId) {
        void this.notifications?.push({
          userIds: payerId,
          type: 'FINANCE',
          title: 'Spending reimbursed',
          body: `You were reimbursed ${this.lkr(result.entry.operatingExpense)} for "${result.entry.title}".`,
          link: '/account/earnings',
          data: { entryId: result.entry.id, amount: Number(result.entry.operatingExpense) },
        });
      }
    }
    return { id: result.entry.id, reimbursedAt: result.entry.reimbursedAt };
  }

  async createInvestor(dto: CreateInvestorDto, actorId: string, req: ReqMeta) {
    const user = await this.prisma.user.findUnique({ where: { id: dto.userId } });
    if (!user) throw new NotFoundException('User not found.');
    const existing = await this.prisma.investorProfile.findUnique({ where: { userId: dto.userId } });
    if (existing) throw new ConflictException('This user is already an investor. Update their profit percentage instead.');
    if (await this.prisma.investorRequest.findFirst({ where: { userId: dto.userId, status: 'PENDING' } })) {
      throw new ConflictException('Review the pending investor request for this member first.');
    }

    const initialAmount = this.round2(dto.initialAmount ?? 0);
    let pendingInvestment = 0;
    const profile = await this.prisma.$transaction(async (tx) => {
      const contributionAt = new Date();
      const effectiveAt = investmentEffectiveAt(contributionAt);
      const activatesNow = effectiveAt.getTime() <= contributionAt.getTime();
      pendingInvestment = initialAmount > 0 && !activatesNow ? initialAmount : 0;
      await this.validateShare(tx, dto.profitPercentage);
      const created = await tx.investorProfile.create({
        data: {
          userId: dto.userId,
          profitPercentage: dto.profitPercentage,
          totalInvested: activatesNow ? initialAmount : 0,
          profitEligibleAt: initialAmount > 0 && !activatesNow ? effectiveAt : null,
          note: dto.note ? dto.note.trim().slice(0, 500) : null,
        },
        include: investorInclude,
      });
      if (initialAmount > 0) {
        await tx.investmentTransaction.create({
          data: {
            investorId: created.id,
            type: 'DEPOSIT', fundingSource: 'CASH',
            amount: initialAmount,
            effectiveAt, activatedAt: activatesNow ? contributionAt : null,
            note: 'Initial investment',
          },
        });
      }
      return created;
    });

    await this.audit.log({
      userId: actorId,
      action: 'INVESTOR_CREATED',
      entity: 'InvestorProfile',
      entityId: profile.id,
      description: `Added investor ${user.email} (${dto.profitPercentage}% profit share, initial LKR ${initialAmount})`,
      ...requestMeta(req),
    });
    void this.notifications?.push({
      userIds: dto.userId,
      type: 'FINANCE',
      title: 'Investor profile created',
      body: `You now have a ${Number(dto.profitPercentage)}% profit share${initialAmount > 0 ? ` with ${this.lkr(initialAmount)} initial investment` : ''}.`,
      link: '/account/earnings',
      data: { investorId: profile.id },
    });
    return this.serializeInvestor(profile, pendingInvestment);
  }

  async listInvestorRequests() {
    const include = { user: { select: { name: true, email: true } },
      requestedBy: { select: { name: true } } } as const;
    const [pending, reviewed] = await Promise.all([
      this.prisma.investorRequest.findMany({ where: { status: 'PENDING' }, include,
        orderBy: { createdAt: 'asc' } }),
      this.prisma.investorRequest.findMany({ where: { status: { not: 'PENDING' } }, include,
        orderBy: { reviewedAt: 'desc' }, take: 20 }),
    ]);
    const rows = [...pending, ...reviewed];
    return rows.map(row => ({ id: row.id, userId: row.userId, userName: row.user.name,
      userEmail: row.user.email, requestedByName: row.requestedBy.name,
      profitPercentage: Number(row.profitPercentage), initialAmount: Number(row.initialAmount),
      note: row.note, status: row.status, reviewNote: row.reviewNote,
      createdAt: row.createdAt, reviewedAt: row.reviewedAt }));
  }

  async submitInvestorRequest(dto: CreateInvestorDto, actorId: string, req: ReqMeta) {
    const submitted = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const user = await tx.user.findUnique({ where: { id: dto.userId } });
      if (!user || !user.isActive || user.role === Role.CUSTOMER) throw new BadRequestException('Choose an active team member.');
      if (await tx.investorProfile.findUnique({ where: { userId: dto.userId } })) {
        throw new ConflictException('This member is already an investor.');
      }
      if (await tx.investorRequest.findFirst({ where: { userId: dto.userId, status: 'PENDING' } })) {
        throw new ConflictException('An investor request for this member is already waiting for approval.');
      }
      await this.validateShare(tx, dto.profitPercentage);
      return tx.investorRequest.create({ data: {
        userId: dto.userId, requestedById: actorId, profitPercentage: dto.profitPercentage,
        initialAmount: dto.initialAmount ?? 0, note: dto.note?.trim() || null,
      } });
    });
    await this.audit.log({ userId: actorId, action: 'INVESTOR_REQUESTED', entity: 'InvestorRequest', entityId: submitted.id,
      description: `Requested investor approval for user ${dto.userId}`, ...requestMeta(req) });
    void this.notifications?.notifyMainAdmins({
      type: 'FINANCE',
      title: 'Investor approval requested',
      body: `A team member requested investor access with ${dto.profitPercentage}% profit share${Number(dto.initialAmount ?? 0) > 0 ? ` and ${this.lkr(dto.initialAmount ?? 0)} initial investment` : ''}.`,
      link: '/admin/finance?section=investors',
      data: { requestId: submitted.id, userId: dto.userId },
    });
    return { id: submitted.id, status: submitted.status };
  }

  async approveInvestorRequest(id: string, actorId: string, req: ReqMeta) {
    let pendingInvestment = 0;
    const result = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      await tx.$queryRaw`SELECT id FROM "InvestorRequest" WHERE id = ${id}::uuid FOR UPDATE`;
      const request = await tx.investorRequest.findUnique({ where: { id } });
      if (!request) throw new NotFoundException('Investor request not found.');
      if (request.status !== 'PENDING') throw new ConflictException('This investor request has already been reviewed.');
      const user = await tx.user.findUnique({ where: { id: request.userId } });
      if (!user || !user.isActive) throw new BadRequestException('This member is no longer active.');
      if (await tx.investorProfile.findUnique({ where: { userId: request.userId } })) {
        throw new ConflictException('This member already has an investor profile.');
      }
      const amount = Number(request.initialAmount);
      const contributionAt = new Date();
      const effectiveAt = investmentEffectiveAt(contributionAt);
      const activatesNow = effectiveAt.getTime() <= contributionAt.getTime();
      pendingInvestment = amount > 0 && !activatesNow ? amount : 0;
      await this.validateShare(tx, Number(request.profitPercentage));
      const profile = await tx.investorProfile.create({ data: {
        userId: request.userId, profitPercentage: request.profitPercentage,
        totalInvested: activatesNow ? request.initialAmount : 0,
        profitEligibleAt: amount > 0 && !activatesNow ? effectiveAt : null,
        note: request.note,
      }, include: investorInclude });
      if (amount > 0) {
        await tx.investmentTransaction.create({ data: { investorId: profile.id,
          type: 'DEPOSIT', fundingSource: 'CASH', amount: request.initialAmount,
          effectiveAt, activatedAt: activatesNow ? contributionAt : null,
          note: 'Initial investment approved by main admin' } });
      }
      await tx.investorRequest.update({ where: { id }, data: {
        status: 'APPROVED', reviewedById: actorId, reviewedAt: new Date(),
      } });
      return profile;
    });
    await this.audit.log({ userId: actorId, action: 'INVESTOR_APPROVED', entity: 'InvestorRequest', entityId: id,
      description: `Approved investor ${result.user.email}`, ...requestMeta(req) });
    void this.notifications?.push({
      userIds: result.userId,
      type: 'FINANCE',
      title: 'You are now an investor',
      body: `Your investor access was approved with a ${Number(result.profitPercentage)}% profit share${Number(result.totalInvested) > 0 ? ` and ${this.lkr(result.totalInvested)} active capital` : ''}.`,
      link: '/account/earnings',
      data: { investorId: result.id },
    });
    return this.serializeInvestor(result, pendingInvestment);
  }

  async rejectInvestorRequest(id: string, actorId: string, reviewNote: string | undefined, req: ReqMeta) {
    const rejected = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "InvestorRequest" WHERE id = ${id}::uuid FOR UPDATE`;
      const request = await tx.investorRequest.findUnique({ where: { id } });
      if (!request) throw new NotFoundException('Investor request not found.');
      if (request.status !== 'PENDING') throw new ConflictException('This investor request has already been reviewed.');
      return tx.investorRequest.update({ where: { id }, data: {
        status: 'REJECTED', reviewedById: actorId, reviewedAt: new Date(), reviewNote: reviewNote?.trim() || null,
      } });
    });
    await this.audit.log({ userId: actorId, action: 'INVESTOR_REJECTED', entity: 'InvestorRequest', entityId: id,
      description: `Rejected investor request for user ${rejected.userId}`, ...requestMeta(req) });
    void this.notifications?.push({
      userIds: rejected.userId,
      type: 'FINANCE',
      title: 'Investor request declined',
      body: reviewNote?.trim() ? `Your investor request was declined: ${reviewNote.trim()}` : 'Your investor request was declined by the main administrator.',
      link: '/account/earnings',
      data: { requestId: id },
    });
    return { id: rejected.id, status: rejected.status };
  }

  async updateInvestor(id: string, dto: UpdateInvestorDto, actorId: string, req: ReqMeta) {
    const existing = await this.prisma.investorProfile.findUnique({ where: { id }, include: investorInclude });
    if (!existing) throw new NotFoundException('Investor not found.');
    const updated = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const current = await tx.investorProfile.findUniqueOrThrow({ where: { id } });
      if (dto.isActive ?? current.isActive) await this.validateShare(tx, dto.profitPercentage ?? Number(current.profitPercentage), id);
      return tx.investorProfile.update({ where: { id }, data: {
        profitPercentage: dto.profitPercentage, isActive: dto.isActive,
        note: dto.note !== undefined ? dto.note.trim() || null : undefined,
      }, include: investorInclude });
    });
    await this.audit.log({
      userId: actorId,
      action: 'INVESTOR_UPDATED',
      entity: 'InvestorProfile',
      entityId: id,
      description: `Updated investor ${existing.user.email}`,
      metadata: dto as Record<string, unknown>,
      ...requestMeta(req),
    });
    return this.serializeInvestor(updated);
  }

  private async lockShares(tx: Tx) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(82644301)`;
  }

  /** Moves due contributions into active capital exactly once, including after a missed midnight. */
  private async activateDueInvestments(tx: Tx, now = new Date()) {
    await this.lockShares(tx);
    for (;;) {
      const due = await tx.investmentTransaction.findMany({
        where: { activatedAt: null, effectiveAt: { lte: now }, type: { in: ['DEPOSIT', 'REINVEST'] } },
        orderBy: [{ effectiveAt: 'asc' }, { id: 'asc' }], take: 500,
        select: { id: true, investorId: true, amount: true },
      });
      if (!due.length) break;
      const totals = new Map<string, Prisma.Decimal>();
      for (const contribution of due) {
        const current = totals.get(contribution.investorId) ?? new Prisma.Decimal(0);
        totals.set(contribution.investorId, current.plus(contribution.amount));
      }
      for (const [investorId, amount] of totals) {
        await tx.investorProfile.update({ where: { id: investorId },
          data: { totalInvested: { increment: amount } } });
      }
      await tx.investmentTransaction.updateMany({
        where: { id: { in: due.map(contribution => contribution.id) } },
        data: { activatedAt: now },
      });
      if (due.length < 500) break;
    }
  }

  private activateDueNow() {
    return this.prisma.$transaction(tx => this.activateDueInvestments(tx));
  }

  async validateShare(tx: Tx, percentage: number, excludeId?: string) {
    await this.lockShares(tx);
    const others = await tx.investorProfile.aggregate({ where: { isActive: true, id: excludeId ? { not: excludeId } : undefined },
      _sum: { profitPercentage: true } });
    if (minor(others._sum.profitPercentage ?? 0) + minor(percentage) > 10000n) {
      throw new BadRequestException('Active profit shares must total 100% or less.');
    }
  }

  async earnings(tx: Tx, userId: string) {
    const [partner, shop, sales, fees, used, payouts] = await Promise.all([
      tx.deliveryPartner.findUnique({ where: { userId }, select: { id: true, isActive: true } }),
      tx.shop.findUnique({ where: { ownerId: userId }, select: { name: true } }),
      saleTotals(tx, userId),
      tx.delivery.aggregate({ where: { partner: { userId }, status: 'DELIVERED', order: { currency } }, _sum: { fee: true } }),
      tx.investmentTransaction.groupBy({ by: ['fundingSource'], where: { currency, investor: { userId }, type: { in: ['PAYOUT', 'REINVEST'] } }, _sum: { amount: true } }),
      tx.earningsPayout.groupBy({ by: ['source'], where: { userId }, _sum: { amount: true } }),
    ]);
    const spent = (source: string) => new Prisma.Decimal(used.find(x => x.fundingSource === source)?._sum.amount ?? 0)
      .plus(payouts.find(x => x.source === source)?._sum.amount ?? 0);
    const deliveryEarned = fees._sum.fee ?? new Prisma.Decimal(0);
    // Courier earnings only apply while delivery access is enabled for the member.
    return { courier: Boolean(partner?.isActive), store: shop?.name ?? null, sellerProceeds: Number(sales.proceeds),
      commission: Number(sales.commission), sellerMargin: Number(sales.margin), missingCosts: sales.missingCosts,
      storeAvailable: Number(sales.proceeds.minus(spent('STORE'))),
      deliveryEarned: Number(deliveryEarned), deliveryAvailable: Number(deliveryEarned.minus(spent('DELIVERY'))) };
  }

  async recordEarningsPayout(userId: string, dto: EarningsPayoutDto, actorId: string, req: ReqMeta) {
    if (!dto.requestId || !['STORE', 'DELIVERY'].includes(dto.fundingSource)) throw new BadRequestException('Select the income source and supply a payment reference.');
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      const previous = await tx.earningsPayout.findUnique({ where: { id: dto.requestId } });
      if (previous) {
        if (previous.userId === userId && previous.source === dto.fundingSource && previous.amount.eq(dto.amount)) return;
        throw new ConflictException('This payment reference was already used.');
      }
      const earnings = await this.earnings(tx, userId);
      const balance = dto.fundingSource === 'DELIVERY' ? earnings.deliveryAvailable : earnings.storeAvailable;
      if (dto.amount > balance) throw new BadRequestException('Amount exceeds this member’s available earnings.');
      await tx.earningsPayout.create({ data: { id: dto.requestId, userId, source: dto.fundingSource, amount: dto.amount, note: dto.note } });
    });
    await this.audit.log({ userId: actorId, action: 'EARNINGS_PAID', entity: 'EarningsPayout', entityId: dto.requestId,
      description: `Recorded LKR ${dto.amount} payout from ${dto.fundingSource}`, ...requestMeta(req) });
    void this.notifications?.push({
      userIds: userId,
      type: 'FINANCE',
      title: 'Payout recorded',
      body: `${this.lkr(dto.amount)} was paid out from your ${dto.fundingSource === 'DELIVERY' ? 'delivery' : 'store'} earnings${dto.note ? ` — ${dto.note}` : ''}.`,
      link: '/account/earnings',
      data: { payoutId: dto.requestId, amount: dto.amount, source: dto.fundingSource },
    });
    return { recorded: true };
  }

  addInvestment(id: string, dto: InvestmentAmountDto, actorId: string, req: ReqMeta) {
    return this.moveFunds(id, 'DEPOSIT', dto, actorId, req);
  }
  reinvest(id: string, dto: InvestmentAmountDto, actorId: string, req: ReqMeta) {
    return this.moveFunds(id, 'REINVEST', dto, actorId, req);
  }
  payout(id: string, dto: InvestmentAmountDto, actorId: string, req: ReqMeta) {
    return this.moveFunds(id, 'PAYOUT', dto, actorId, req);
  }

  private async moveFunds(id: string, type: 'DEPOSIT' | 'PAYOUT' | 'REINVEST', dto: InvestmentAmountDto, actorId: string, req: ReqMeta) {
    const source = type === 'DEPOSIT' ? 'CASH' : dto.fundingSource ?? 'PROFIT';
    const amount = new Prisma.Decimal(dto.amount);
    await this.prisma.$transaction(async tx => {
      await this.activateDueInvestments(tx);
      await tx.$queryRaw`SELECT id FROM "InvestorProfile" WHERE id = ${id}::uuid FOR UPDATE`;
      const profile = await tx.investorProfile.findUnique({ where: { id } });
      if (!profile) throw new NotFoundException('Investor not found.');
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${profile.userId}::uuid FOR UPDATE`;
      if (dto.requestId) {
        const previous = await tx.investmentTransaction.findUnique({ where: { requestId: dto.requestId } });
        if (previous) {
          if (previous.investorId === id && previous.type === type && previous.fundingSource === source && previous.amount.eq(amount)) return;
          throw new ConflictException('This transaction reference was already used.');
        }
      }
      if (type !== 'PAYOUT') {
        if (!profile.isActive) throw new BadRequestException('This investor profile is inactive.');
      }
      if (type !== 'DEPOSIT') {
        let available = profile.profitBalance;
        if (source !== 'PROFIT') {
          const earnings = await this.earnings(tx, profile.userId);
          available = new Prisma.Decimal(source === 'STORE' ? earnings.storeAvailable : earnings.deliveryAvailable);
        }
        if (amount.gt(available)) throw new BadRequestException('Amount exceeds the available balance for this income source.');
      }
      const contributionAt = new Date();
      const effectiveAt = type === 'PAYOUT' ? contributionAt : investmentEffectiveAt(contributionAt);
      const activatesNow = effectiveAt.getTime() <= contributionAt.getTime();
      await tx.investorProfile.update({ where: { id }, data: {
        totalInvested: type !== 'PAYOUT' && activatesNow ? { increment: amount } : undefined,
        profitBalance: source === 'PROFIT' ? { decrement: amount } : undefined,
        totalWithdrawn: type === 'PAYOUT' && source === 'PROFIT' ? { increment: amount } : undefined,
      } });
      await tx.investmentTransaction.create({ data: { investorId: id, amount, type, fundingSource: source,
        effectiveAt, activatedAt: activatesNow ? contributionAt : null,
        requestId: dto.requestId, note: dto.note?.trim() || null } });
    });
    await this.audit.log({ userId: actorId, action: type, entity: 'InvestorProfile', entityId: id,
      description: `${type} LKR ${amount} (${source})`, ...requestMeta(req) });
    if (type === 'PAYOUT') {
      void this.prisma.investorProfile.findUnique({ where: { id }, select: { userId: true } }).then((profile) => {
        if (!profile) return;
        void this.notifications?.push({
          userIds: profile.userId,
          type: 'FINANCE',
          title: 'Payout completed',
          body: `${this.lkr(amount)} was paid out from your ${source === 'PROFIT' ? 'profit balance' : source === 'STORE' ? 'store earnings' : 'delivery earnings'}.`,
          link: '/account/earnings',
          data: { investorId: id, type, amount: Number(amount), source },
        });
      }).catch(() => undefined);
    }
    return this.getInvestor(id);
  }

  private async getInvestor(id: string) {
    await this.activateDueNow();
    const row = await this.prisma.investorProfile.findUnique({ where: { id }, include: investorInclude });
    if (!row) throw new NotFoundException('Investor not found.');
    const pending = await this.prisma.investmentTransaction.aggregate({ where: {
      investorId: id, activatedAt: null, type: { in: ['DEPOSIT', 'REINVEST'] } }, _sum: { amount: true } });
    return this.serializeInvestor(row, Number(pending._sum.amount ?? 0));
  }

  async listRevenues() {
    const rows = await this.prisma.revenueEntry.findMany({
      where: { currency },
      include: {
        distributions: {
          include: { investor: { include: { user: { select: { id: true, name: true, email: true } } } } },
        },
      },
      orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return rows.map((row) => this.serializeRevenue(row));
  }

  async createRevenue(dto: CreateRevenueDto, actorId: string, req: ReqMeta) {
    const amount = this.round2(dto.amount);
    if (amount <= 0) throw new BadRequestException('Revenue amount must be greater than zero.');
    const source = (dto.source ?? 'MANUAL').trim().toUpperCase();
    const marketEntry = ['ORDER_SALES', 'STORE_COMMISSION', 'DELIVERY', 'MARKETPLACE'].includes(source);
    const entry = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      if (dto.requestId) {
        const prior = await tx.revenueEntry.findUnique({ where: { requestId: dto.requestId }, include: { distributions: true } });
        if (prior) {
          if (prior.title === dto.title.trim() && (prior.operatingExpense.gt(0) ? prior.operatingExpense : prior.amount).eq(amount) &&
            prior.source === (marketEntry ? 'MARKETPLACE' : source)) return prior;
          throw new ConflictException('This reference was already used.');
        }
      }
      if (marketEntry) {
        const pool = await marketplace(tx);
        if (pool.missingCosts) throw new BadRequestException('Record the missing costs of completed direct sales before reserving profit.');
        if (amount > pool.remaining) throw new BadRequestException('Amount exceeds unreserved marketplace earnings.');
      }
      return tx.revenueEntry.create({
      data: {
        title: dto.title.trim().slice(0, 120), requestId: dto.requestId,
        amount: source === 'EXPENSE' ? 0 : amount,
        operatingExpense: source === 'EXPENSE' ? amount : 0,
        isDistributed: source === 'EXPENSE',
        source: marketEntry ? 'MARKETPLACE' : source,
        note: dto.note ? dto.note.trim().slice(0, 500) : null,
        occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
      },
      include: { distributions: true },
      });
    });
    await this.audit.log({
      userId: actorId,
      action: 'REVENUE_RECORDED',
      entity: 'RevenueEntry',
      entityId: entry.id,
      description: `Recorded ${entry.source === 'EXPENSE' ? 'expense' : 'revenue'} "${entry.title}" of LKR ${amount}`,
      ...requestMeta(req),
    });
    return this.serializeRevenue(entry);
  }

  async distributeRevenue(id: string, actorId: string, req: ReqMeta) {
    await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const revenue = await tx.revenueEntry.findUnique({ where: { id } });
      if (!revenue || revenue.currency !== currency) throw new NotFoundException('LKR revenue entry not found.');
      if (revenue.isDistributed) return;
      if (revenue.source === 'MARKETPLACE') {
        const pool = await marketplace(tx);
        if (pool.remaining < 0 || pool.missingCosts) throw new BadRequestException('Marketplace earnings no longer cover all reservations. Release a pending reservation or reconcile costs.');
      }
      await this.postShares(tx, revenue);
    });
    await this.audit.log({ userId: actorId, action: 'PROFIT_DISTRIBUTED', entity: 'RevenueEntry', entityId: id,
      description: 'Posted investor profit shares', ...requestMeta(req) });

    const updated = await this.prisma.revenueEntry.findUniqueOrThrow({
      where: { id },
      include: {
        distributions: {
          include: { investor: { include: { user: { select: { id: true, name: true, email: true } } } } },
        },
      },
    });
    const serialized = this.serializeRevenue(updated);
    for (const distribution of updated.distributions) {
      if (Number(distribution.amount) <= 0) continue;
      void this.notifications?.push({
        userIds: distribution.investor.user.id,
        type: 'FINANCE',
        title: 'Profit share credited',
        body: `${this.lkr(distribution.amount)} from "${updated.title}" was added to your profit balance (${Number(distribution.percentage)}% share).`,
        link: '/account/earnings',
        data: { revenueId: updated.id, amount: Number(distribution.amount) },
      });
    }
    return serialized;
  }

  private async postShares(tx: Tx, revenue: { id: string; amount: Prisma.Decimal }) {
    const now = new Date();
    await this.activateDueInvestments(tx, now);
    const investors = await tx.investorProfile.findMany({ where: { isActive: true, profitPercentage: { gt: 0 },
      OR: [{ profitEligibleAt: null }, { profitEligibleAt: { lte: now } }] }, orderBy: { id: 'asc' } });
    if (!investors.length) throw new BadRequestException('Add an active investor with a profit share first.');
    const weights = investors.map(i => minor(i.profitPercentage));
    const retained = 10000n - weights.reduce((sum, w) => sum + w, 0n);
    if (retained < 0n) throw new BadRequestException('Active profit shares exceed 100%.');
    const shares = allocate(minor(revenue.amount), [...weights, retained]);
    for (const [index, investor] of investors.entries()) {
      const amount = money(shares[index]);
      await tx.profitDistribution.create({ data: { revenueId: revenue.id, investorId: investor.id, percentage: investor.profitPercentage, amount } });
      await tx.investorProfile.update({ where: { id: investor.id }, data: { profitBalance: { increment: amount }, totalProfit: { increment: amount } } });
    }
    await tx.revenueEntry.update({ where: { id: revenue.id }, data: { isDistributed: true, distributedAt: new Date() } });
  }

  async distributeAvailableProfit(requestId: string, actorId: string, req: ReqMeta) {
    const entry = await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const prior = await tx.revenueEntry.findUnique({ where: { requestId } });
      if (prior) {
        if (prior.source === 'MARKETPLACE' && prior.isDistributed) return prior;
        throw new ConflictException('This profit reference was already used.');
      }
      const pool = await marketplace(tx);
      if (pool.missingCosts) throw new BadRequestException('Record missing direct-product costs before distributing profit.');
      if (pool.remaining <= 0) throw new BadRequestException('There is no available marketplace profit to distribute.');
      const created = await tx.revenueEntry.create({ data: { requestId, title: 'ZapCart marketplace profit',
        amount: new Prisma.Decimal(pool.remaining), source: 'MARKETPLACE', recordedById: actorId } });
      await this.postShares(tx, created);
      return created;
    });
    await this.audit.log({ userId: actorId, action: 'PROFIT_DISTRIBUTED', entity: 'RevenueEntry', entityId: entry.id,
      description: `Distributed LKR ${entry.amount} of available marketplace profit`, ...requestMeta(req) });
    const updated = await this.prisma.revenueEntry.findUniqueOrThrow({ where: { id: entry.id },
      include: { distributions: { include: { investor: { include: { user: { select: { id: true, name: true, email: true } } } } } } } });
    for (const distribution of updated.distributions) {
      if (Number(distribution.amount) <= 0) continue;
      void this.notifications?.push({
        userIds: distribution.investor.user.id,
        type: 'FINANCE',
        title: 'Profit share credited',
        body: `${this.lkr(distribution.amount)} of marketplace profit was added to your profit balance (${Number(distribution.percentage)}% share).`,
        link: '/account/earnings',
        data: { revenueId: updated.id, amount: Number(distribution.amount) },
      });
    }
    return this.serializeRevenue(updated);
  }

  async releaseReservation(id: string, actorId: string, req: ReqMeta) {
    await this.prisma.$transaction(async tx => {
      await this.lockShares(tx);
      const changed = await tx.revenueEntry.updateMany({ where: { id, currency, source: 'MARKETPLACE', isDistributed: false },
        data: { amount: 0, source: 'RELEASED', isDistributed: true } });
      if (!changed.count) throw new BadRequestException('Only pending marketplace reservations can be released.');
    });
    await this.audit.log({ userId: actorId, entity: 'RevenueEntry', entityId: id, action: 'RESERVATION_RELEASED', ...requestMeta(req) });
    return { released: true };
  }

  missingCosts() {
    return this.prisma.orderItem.findMany({ where: { sellerOwnerId: null, netSales: { not: null }, unitCost: null,
      order: { currency, status: 'DELIVERED', paymentStatus: 'PAID' } },
      select: { id: true, sku: true, name: true, quantity: true, order: { select: { orderNumber: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50 });
  }

  async recordCost(id: string, cost: number, actorId: string, req: ReqMeta) {
    const updated = await this.prisma.orderItem.updateMany({ where: { id, unitCost: null, sellerOwnerId: null, netSales: { not: null },
      order: { currency, status: 'DELIVERED', paymentStatus: 'PAID' } },
      data: { unitCost: cost } });
    if (!updated.count) throw new BadRequestException('This line already has a cost or is ineligible.');
    await this.audit.log({ userId: actorId, entity: 'OrderItem', entityId: id, action: 'UNIT_COST_RECORDED',
      description: 'Recorded unit cost of LKR ' + cost, ...requestMeta(req) });
    return { saved: true };
  }

  async listTransactions() {
    await this.activateDueNow();
    const rows = await this.prisma.investmentTransaction.findMany({
      where: { currency },
      orderBy: { createdAt: 'desc' },
      take: 150,
      include: { investor: { include: investorInclude } },
    });
    return rows.map((row) => ({
      id: row.id,
      investorId: row.investorId,
      investorName: row.investor.user.name,
      investorEmail: row.investor.user.email,
      fundingSource: row.fundingSource,
      type: row.type,
      amount: Number(row.amount),
      effectiveAt: row.effectiveAt,
      activatedAt: row.activatedAt,
      note: row.note,
      createdAt: row.createdAt,
    }));
  }

  private serializeClaim(row: {
    id: string; userId: string; source: string; amount: Prisma.Decimal; note: string | null; status: string;
    reviewedBy: string | null; reviewedAt: Date | null; reviewNote: string | null; createdAt: Date;
    user?: { id: string; name: string; email: string; phone: string | null };
  }) {
    return {
      id: row.id,
      userId: row.userId,
      source: row.source,
      amount: Number(row.amount),
      note: row.note,
      status: row.status,
      reviewedBy: row.reviewedBy,
      reviewedAt: row.reviewedAt,
      reviewNote: row.reviewNote,
      createdAt: row.createdAt,
      user: row.user,
    };
  }

  async listClaims(status?: string) {
    const where: Prisma.EarningsClaimWhereInput = {};
    if (status && ['PENDING', 'APPROVED', 'REJECTED'].includes(status)) where.status = status as ClaimStatus;
    const rows = await this.prisma.earningsClaim.findMany({
      where,
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 150,
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
    });
    return rows.map((row) => this.serializeClaim(row));
  }

  async approveClaim(id: string, actorId: string, req: ReqMeta) {
    await this.prisma.$transaction(async (tx) => {
      const initial = await tx.earningsClaim.findUnique({ where: { id } });
      if (!initial) throw new NotFoundException('Claim not found.');
      if (initial.status !== 'PENDING') throw new BadRequestException('This claim has already been reviewed.');
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${initial.userId}::uuid FOR UPDATE`;
      const claim = await tx.earningsClaim.findUniqueOrThrow({ where: { id } });
      if (claim.status !== 'PENDING') throw new BadRequestException('This claim has already been reviewed.');
      const earnings = await this.earnings(tx, claim.userId);
      const balance = claim.source === 'DELIVERY' ? earnings.deliveryAvailable : earnings.storeAvailable;
      if (claim.amount.gt(balance)) {
        throw new BadRequestException('Claim amount exceeds this member’s available earnings. Reject the claim or reconcile the wallet first.');
      }
      const existingPayout = await tx.earningsPayout.findUnique({ where: { id: claim.id } });
      if (!existingPayout) {
        await tx.earningsPayout.create({
          data: {
            id: claim.id,
            userId: claim.userId,
            source: claim.source,
            amount: claim.amount,
            note: claim.note ? `Approved claim: ${claim.note}` : 'Approved earnings claim',
          },
        });
      }
      await tx.earningsClaim.update({
        where: { id },
        data: { status: 'APPROVED', reviewedBy: actorId, reviewedAt: new Date() },
      });
    });
    await this.audit.log({
      userId: actorId,
      action: 'EARNINGS_CLAIM_APPROVED',
      entity: 'EarningsClaim',
      entityId: id,
      description: 'Approved earnings claim and deducted it from the member wallet',
      ...requestMeta(req),
    });
    const updated = await this.prisma.earningsClaim.findUniqueOrThrow({
      where: { id },
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
    });
    void this.notifications?.push({
      userIds: updated.userId,
      type: 'FINANCE',
      title: 'Earnings claim approved',
      body: `Your payout request of ${this.lkr(updated.amount)} was approved and paid out.`,
      link: '/account/earnings',
      data: { claimId: updated.id, amount: Number(updated.amount), status: 'APPROVED' },
    });
    return this.serializeClaim(updated);
  }

  async rejectClaim(id: string, note: string | undefined, actorId: string, req: ReqMeta) {
    await this.prisma.$transaction(async (tx) => {
      const initial = await tx.earningsClaim.findUnique({ where: { id } });
      if (!initial) throw new NotFoundException('Claim not found.');
      if (initial.status !== 'PENDING') throw new BadRequestException('This claim has already been reviewed.');
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${initial.userId}::uuid FOR UPDATE`;
      const claim = await tx.earningsClaim.findUniqueOrThrow({ where: { id } });
      if (claim.status !== 'PENDING') throw new BadRequestException('This claim has already been reviewed.');
      await tx.earningsClaim.update({
        where: { id },
        data: {
          status: 'REJECTED',
          reviewedBy: actorId,
          reviewedAt: new Date(),
          reviewNote: note?.trim().slice(0, 500) || null,
        },
      });
    });
    await this.audit.log({
      userId: actorId,
      action: 'EARNINGS_CLAIM_REJECTED',
      entity: 'EarningsClaim',
      entityId: id,
      description: 'Rejected earnings claim',
      ...requestMeta(req),
    });
    const updated = await this.prisma.earningsClaim.findUniqueOrThrow({
      where: { id },
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
    });
    void this.notifications?.push({
      userIds: updated.userId,
      type: 'FINANCE',
      title: 'Earnings claim declined',
      body: note?.trim()
        ? `Your payout request of ${this.lkr(updated.amount)} was declined: ${note.trim()}`
        : `Your payout request of ${this.lkr(updated.amount)} was declined.`,
      link: '/account/earnings',
      data: { claimId: updated.id, amount: Number(updated.amount), status: 'REJECTED' },
    });
    return this.serializeClaim(updated);
  }

  async investorSelf(userId: string) {
    await this.activateDueNow();
    const profile = await this.prisma.investorProfile.findUnique({
      where: { userId },
      include: {
        ...investorInclude,
        transactions: { where: { currency }, orderBy: { createdAt: 'desc' }, take: 50 },
        distributions: {
          where: { revenue: { currency } }, orderBy: { createdAt: 'desc' },
          take: 50,
          include: { revenue: { select: { title: true, occurredAt: true } } },
        },
      },
    });
    const payouts = await this.prisma.earningsPayout.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
    const account = { payouts: payouts.map(p => ({ id: p.id, amount: Number(p.amount), fundingSource: p.source, createdAt: p.createdAt })), earnings: await this.earnings(this.prisma, userId), investmentWindow: investmentWindow(), currency };
    if (!profile) {
      return { ...account, profile: null, transactions: [], distributions: [] };
    }
    return {
      ...account,
      profile: this.serializeInvestor(profile, Number((await this.prisma.investmentTransaction.aggregate({ where: {
        investorId: profile.id, activatedAt: null, type: { in: ['DEPOSIT', 'REINVEST'] } }, _sum: { amount: true } }))._sum.amount ?? 0)),
      transactions: profile.transactions.map((row) => ({
        id: row.id,
        fundingSource: row.fundingSource,
        type: row.type,
        amount: Number(row.amount),
        effectiveAt: row.effectiveAt,
        activatedAt: row.activatedAt,
        note: row.note,
        createdAt: row.createdAt,
      })),
      distributions: profile.distributions.map((row) => ({
        id: row.id,
        revenueTitle: row.revenue.title,
        occurredAt: row.revenue.occurredAt,
        percentage: Number(row.percentage),
        amount: Number(row.amount),
        createdAt: row.createdAt,
      })),
    };
  }

}
