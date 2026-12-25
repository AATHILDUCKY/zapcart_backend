import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { Req } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CategoriesService } from './categories.service';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';

@Controller('categories')
export class CategoriesController {
  constructor(private readonly categoriesService: CategoriesService) {}

  @Public()
  @Get()
  list() {
    return this.categoriesService.listPublic();
  }

  /** Signed-in admins, product managers and store owners can add a category while editing a product. */
  @Post()
  create(@Body() dto: CreateCategoryDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.categoriesService.create(dto, actorId, req);
  }

  @Public()
  @Get(':slug')
  findOne(@Param('slug') slug: string) {
    return this.categoriesService.findBySlug(slug);
  }
}

@Controller('admin/categories')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminCategoriesController {
  constructor(private readonly categoriesService: CategoriesService) {}

  @Get()
  list() {
    return this.categoriesService.listAdmin();
  }

  @Post()
  create(@Body() dto: CreateCategoryDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.categoriesService.create(dto, actorId, req);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCategoryDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.categoriesService.update(id, dto, actorId, req);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.categoriesService.remove(id, actorId, req);
  }
}
