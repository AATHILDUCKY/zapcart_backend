import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, Req } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AdjustInventoryDto } from './dto/inventory.dto';
import { InventoryService } from './inventory.service';

@Controller('admin/inventory')
@Roles(Role.ADMIN, Role.STAFF)
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.inventoryService.list(query);
  }

  @Patch(':id/adjust')
  adjust(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdjustInventoryDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.inventoryService.adjust(id, dto, actorId, req);
  }
}
