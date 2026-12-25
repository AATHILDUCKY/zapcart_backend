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
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { BrandsService } from './brands.service';
import { CreateBrandDto, UpdateBrandDto } from './dto/brand.dto';

@Controller('brands')
export class BrandsController {
  constructor(private readonly brandsService: BrandsService) {}

  @Public()
  @Get()
  list() {
    return this.brandsService.listPublic();
  }

  /** Signed-in admins and store owners can add a brand while editing a product. */
  @Post()
  create(@Body() dto: CreateBrandDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.brandsService.create(dto, actorId, req);
  }
}

@Controller('admin/brands')
@Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
export class AdminBrandsController {
  constructor(private readonly brandsService: BrandsService) {}

  @Get()
  list() {
    return this.brandsService.listAdmin();
  }

  @Post()
  create(@Body() dto: CreateBrandDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.brandsService.create(dto, actorId, req);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateBrandDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.brandsService.update(id, dto, actorId, req);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.brandsService.remove(id, actorId, req);
  }
}
