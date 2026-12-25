import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { MainAdminOnly } from '../common/decorators/roles.decorator';
import { EarningsPayoutDto, RecordCostDto, ReviewClaimDto, ReviewInvestorRequestDto, CreateInvestorDto, CreateRevenueDto, CreateSpendingDto, DistributeAvailableProfitDto, InvestmentAmountDto, ReimburseSpendingDto, UpdateInvestorDto } from './dto/finance.dto';
import { FinanceService } from './finance.service';
import { FinanceAccessGuard } from './finance-access.guard';

@Controller('admin/finance')
@Roles(Role.ADMIN, Role.FINANCE)
@UseGuards(FinanceAccessGuard)
export class AdminFinanceController {
  constructor(private readonly financeService: FinanceService) {}

  @Get('summary')
  summary() {
    return this.financeService.summary();
  }

  @Get('investors')
  listInvestors() {
    return this.financeService.listInvestors();
  }

  @Get('investor-requests')
  listInvestorRequests() { return this.financeService.listInvestorRequests(); }

  @Roles(Role.FINANCE)
  @Post('investor-requests')
  submitInvestorRequest(@Body() dto: CreateInvestorDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.submitInvestorRequest(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('investor-requests/:id/approve')
  approveInvestorRequest(@Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.approveInvestorRequest(id, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('investor-requests/:id/reject')
  rejectInvestorRequest(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ReviewInvestorRequestDto,
    @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.rejectInvestorRequest(id, actorId, dto.note, req);
  }

  @Get('members')
  listMembers() { return this.financeService.listMembers(); }

  @Get('spending')
  listSpending() { return this.financeService.listSpending(); }

  @Post('spending')
  createSpending(@Body() dto: CreateSpendingDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.createSpending(dto, actorId, req);
  }

  @Post('spending/:id/reimburse')
  reimburseSpending(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ReimburseSpendingDto,
    @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.reimburseSpending(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('investors')
  createInvestor(@Body() dto: CreateInvestorDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.createInvestor(dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Patch('investors/:id')
  updateInvestor(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateInvestorDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.updateInvestor(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('investors/:id/invest')
  addInvestment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: InvestmentAmountDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.addInvestment(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('investors/:id/reinvest')
  reinvest(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: InvestmentAmountDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.reinvest(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('investors/:id/payout')
  payout(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: InvestmentAmountDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.payout(id, dto, actorId, req);
  }

  @Get('revenues')
  listRevenues() {
    return this.financeService.listRevenues();
  }

  @Post('profit/distribute-available')
  distributeAvailableProfit(@Body() dto: DistributeAvailableProfitDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.distributeAvailableProfit(dto.requestId, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('revenues')
  createRevenue(@Body() dto: CreateRevenueDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.financeService.createRevenue(dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('revenues/:id/distribute')
  distributeRevenue(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.distributeRevenue(id, actorId, req);
  }

  @Get('members/:id')
  member(@Param('id', new ParseUUIDPipe()) id: string) { return this.financeService.investorSelf(id); }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('members/:id/payout')
  earningsPayout(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: EarningsPayoutDto, @CurrentUser('id') actor: string, @Req() req: Request) {
    return this.financeService.recordEarningsPayout(id, dto, actor, req);
  }

  @Get('missing-costs')
  missingCosts() { return this.financeService.missingCosts(); }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Patch('missing-costs/:id')
  recordCost(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: RecordCostDto, @CurrentUser('id') actor: string, @Req() req: Request) {
    return this.financeService.recordCost(id, dto.unitCost, actor, req);
  }

  @Roles(Role.ADMIN, Role.FINANCE)
  @Post('revenues/:id/release')
  release(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actor: string, @Req() req: Request) {
    return this.financeService.releaseReservation(id, actor, req);
  }

  @Get('transactions')
  listTransactions() {
    return this.financeService.listTransactions();
  }

  @Get('claims')
  listClaims(@Query('status') status?: string) {
    return this.financeService.listClaims(status);
  }

  @Post('claims/:id/approve')
  approveClaim(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.approveClaim(id, actorId, req);
  }

  @Post('claims/:id/reject')
  rejectClaim(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ReviewClaimDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.financeService.rejectClaim(id, dto.note, actorId, req);
  }
}

/** Read-only member view: investments and reinvestments are posted by finance/admin routes only. */
@Controller('investor')
@Roles(Role.INVESTOR)
export class InvestorController {
  constructor(private readonly financeService: FinanceService) {}

  @Get('summary')
  summary(@CurrentUser('id') userId: string) {
    return this.financeService.investorSelf(userId);
  }
}
