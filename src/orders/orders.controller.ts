import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { AssignDeliveryDto } from '../deliveries/dto/delivery.dto';
import { CreateOrderDto, SubmitPaymentProofDto, UpdateOrderStatusDto } from './dto/order.dto';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreateOrderDto, @Req() req: Request) {
    return this.ordersService.create(userId, dto, req);
  }

  @Get()
  findMine(@CurrentUser('id') userId: string, @Query() query: Record<string, string | undefined>) {
    return this.ordersService.findMine(userId, query);
  }

  @Post(':id/payment-proof')
  submitPaymentProof(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SubmitPaymentProofDto,
    @Req() req: Request,
  ) {
    return this.ordersService.submitPaymentProof(id, userId, dto, req);
  }

  @Get(':id')
  findOne(@CurrentUser('id') userId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.ordersService.findOneForUser(userId, id);
  }
}

@Controller('admin/orders')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminOrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly deliveriesService: DeliveriesService,
  ) {}

  @Get()
  findAll(@Query() query: Record<string, string | undefined>) {
    return this.ordersService.findAllAdmin(query);
  }

  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.ordersService.findOneAdmin(id);
  }

  @Patch(':id/status')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.ordersService.updateStatus(id, dto, actorId, req);
  }

  /** Assign/change (or clear) the delivery courier straight from the order page. */
  @Patch(':id/courier')
  async assignCourier(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AssignDeliveryDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    await this.deliveriesService.assignCourierToOrder(id, dto, actorId, req);
    return this.ordersService.findOneAdmin(id);
  }
}
