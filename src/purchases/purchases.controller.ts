import {
  Body,
  Controller,
  Get,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { ReceivePurchaseDto } from '../suppliers/dto/supplier.dto';
import { CreatePurchaseWithEntriesDto } from './dto/purchase.dto';
import { PurchasesService } from './purchases.service';

@Controller('admin/purchases')
@Roles(Role.ADMIN, Role.STAFF, Role.FINANCE)
export class PurchasesController {
  constructor(private readonly purchasesService: PurchasesService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.purchasesService.list(query);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.purchasesService.get(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  create(@Body() dto: CreatePurchaseWithEntriesDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.purchasesService.create(dto, actorId, req, { receive: dto.receiveStock !== false });
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/receive')
  receive(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Optional()
  @Body() dto: ReceivePurchaseDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.purchasesService.receive(id, dto ?? {}, actorId, req);
  }
}
