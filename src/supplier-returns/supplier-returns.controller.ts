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
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import {
  CreateSupplierReturnDto,
  UpdateSupplierReturnStatusDto,
} from './dto/supplier-return.dto';
import { SupplierReturnsService } from './supplier-returns.service';

@Controller('supplier-returns')
@Roles(Role.ADMIN, Role.STAFF, Role.FINANCE)
export class SupplierReturnsController {
  constructor(private readonly supplierReturnsService: SupplierReturnsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.supplierReturnsService.list(query);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.supplierReturnsService.get(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  create(@Body() dto: CreateSupplierReturnDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.supplierReturnsService.create(dto, user, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/status')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSupplierReturnStatusDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supplierReturnsService.updateStatus(id, dto, user, req);
  }
}
