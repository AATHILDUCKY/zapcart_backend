import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  ParseBoolPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MainAdminOnly, Roles } from '../common/decorators/roles.decorator';
import { DeliveriesService } from './deliveries.service';
import { CreateEarningsClaimDto } from '../finance/dto/finance.dto';
import {
  AssignDeliveryDto,
  CreateDeliveryDto,
  CreateDeliveryPartnerDto,
  CreateFeeRuleDto,
  ForwardDeliveryDto,
  UpdateDeliveryPartnerDto,
  UpdateDeliveryStatusDto,
  UpdateFeeRuleDto,
} from './dto/delivery.dto';

@Controller('admin/deliveries')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminDeliveriesController {
  constructor(private readonly deliveriesService: DeliveriesService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.deliveriesService.list(query);
  }

  @Get('orders')
  availableOrders() {
    return this.deliveriesService.availableOrders();
  }

  @Get('partners')
  listPartners() {
    return this.deliveriesService.listPartners();
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('partners')
  createPartner(@Body() dto: CreateDeliveryPartnerDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.deliveriesService.createPartner(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Patch('partners/:id')
  updatePartner(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateDeliveryPartnerDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.deliveriesService.updatePartner(id, dto, actorId, req);
  }

  @Get('couriers')
  searchCouriers(@Query() query: Record<string, string | undefined>) {
    return this.deliveriesService.searchCouriers(query);
  }

  @Get('fee-rules')
  listFeeRules() {
    return this.deliveriesService.listFeeRules();
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('fee-rules')
  createFeeRule(@Body() dto: CreateFeeRuleDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.deliveriesService.createFeeRule(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Patch('fee-rules/:id')
  updateFeeRule(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateFeeRuleDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.deliveriesService.updateFeeRule(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Delete('fee-rules/:id')
  deleteFeeRule(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.deliveriesService.deleteFeeRule(id, actorId, req);
  }

  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.deliveriesService.getDetail(id);
  }

  @Post()
  create(@Body() dto: CreateDeliveryDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.deliveriesService.create(dto, actorId, req);
  }

  @Patch(':id/assign')
  assign(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AssignDeliveryDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.deliveriesService.assign(id, dto, actorId, req);
  }

  @Patch(':id/status')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateDeliveryStatusDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.deliveriesService.updateStatus(id, dto, actorId, req);
  }
}

@Controller('delivery')
export class DeliveryController {
  constructor(private readonly deliveriesService: DeliveriesService) {}

  // Reads are open to any signed-in member: members without delivery access
  // get an empty payload + deliveryAccess.enabled = false so the app can show
  // a calm "ask the admin for access" screen.
  @Get('assignments')
  assignments(@CurrentUser('id') userId: string, @Query('status') status?: string) {
    return this.deliveriesService.partnerAssignments(userId, status);
  }

  @Get('claims')
  listClaims(@CurrentUser('id') userId: string) {
    return this.deliveriesService.listClaims(userId);
  }

  // Everything below requires delivery access granted by an administrator.
  @Roles(Role.DELIVERY)
  @Patch('availability')
  availability(@CurrentUser('id') userId: string, @Body('available', ParseBoolPipe) available: boolean) {
    return this.deliveriesService.availability(userId, available);
  }

  @Roles(Role.DELIVERY)
  @Post('claim')
  claim(@CurrentUser('id') userId: string) {
    return this.deliveriesService.claim(userId);
  }

  @Roles(Role.DELIVERY)
  @Get('members')
  members(@CurrentUser('id') userId: string) {
    return this.deliveriesService.listMembers(userId);
  }

  @Roles(Role.DELIVERY)
  @Post('assignments/:id/forward')
  forward(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ForwardDeliveryDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.deliveriesService.forward(id, userId, dto);
  }

  @Roles(Role.DELIVERY)
  @Patch('assignments/:id/status')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateDeliveryStatusDto,
    @CurrentUser('id') userId: string,
    @Req() req: Request,
  ) {
    return this.deliveriesService.updateStatus(id, dto, userId, req, { requirePartnerUserId: userId });
  }

  @Roles(Role.DELIVERY)
  @Post('claims')
  requestClaim(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateEarningsClaimDto,
    @Req() req: Request,
  ) {
    return this.deliveriesService.requestClaim(userId, dto, req);
  }
}
