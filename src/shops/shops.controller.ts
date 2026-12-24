import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { MainAdminOnly, Roles } from '../common/decorators/roles.decorator';
import { AdminCreateShopDto, AdminUpdateShopDto } from './dto/shop.dto';
import { ShopsService } from './shops.service';

@Controller('shops')
export class ShopsController {
  constructor(private readonly shopsService: ShopsService) {}

  @Public()
  @Get()
  list() {
    return this.shopsService.listPublic();
  }

  @Public()
  @Get(':slug')
  findOne(@Param('slug') slug: string) {
    return this.shopsService.findBySlug(slug);
  }
}

@Controller('admin/shops')
@Roles(Role.ADMIN)
@MainAdminOnly()
export class AdminShopsController {
  constructor(private readonly shopsService: ShopsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.shopsService.listAdmin(query);
  }

  @Post()
  create(
    @Body() dto: AdminCreateShopDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.shopsService.adminCreate(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdminUpdateShopDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.shopsService.adminUpdate(id, dto, actorId, req);
  }
}
