import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { UpdatePaymentStatusDto } from './dto/payment.dto';
import { PaymentsService } from './payments.service';

@Controller('admin/payments')
@Roles(Role.ADMIN, Role.FINANCE)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.paymentsService.listAdmin(query);
  }

  @Patch(':id/status')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdatePaymentStatusDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.paymentsService.updateStatus(id, dto, actorId, req);
  }

  @Post(':id/cancel-unpaid')
  cancelUnpaid(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.paymentsService.cancelUnpaidOrder(id, actorId, req);
  }
}
