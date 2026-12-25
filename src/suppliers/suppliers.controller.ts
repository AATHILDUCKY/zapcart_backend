import {
  Body,
  Controller,
  Delete,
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
import { CreateSupplierDto, UpdateSupplierDto } from './dto/supplier.dto';
import { SuppliersService } from './suppliers.service';

@Controller('admin/suppliers')
@Roles(Role.ADMIN, Role.STAFF, Role.FINANCE, Role.PRODUCT_MANAGER)
export class SuppliersController {
  constructor(private readonly suppliersService: SuppliersService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.suppliersService.list(query);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.suppliersService.get(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  create(@Body() dto: CreateSupplierDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.suppliersService.create(dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSupplierDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.suppliersService.update(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.suppliersService.remove(id, actorId, req);
  }
}
