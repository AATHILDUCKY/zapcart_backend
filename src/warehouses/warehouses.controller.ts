import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateWarehouseDto, UpdateWarehouseDto } from './dto/warehouse.dto';
import { WarehousesService } from './warehouses.service';

@Controller('warehouses')
export class WarehousesController {
  constructor(private readonly warehousesService: WarehousesService) {}

  @Public()
  @Get()
  list() {
    return this.warehousesService.listPublic();
  }
}

@Controller('admin/warehouses')
@Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
export class AdminWarehousesController {
  constructor(private readonly warehousesService: WarehousesService) {}

  @Get()
  list() {
    return this.warehousesService.listAdmin();
  }

  @Roles(Role.ADMIN)
  @Post()
  create(@Body() dto: CreateWarehouseDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.warehousesService.create(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateWarehouseDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.warehousesService.update(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.warehousesService.remove(id, actorId, req);
  }
}
