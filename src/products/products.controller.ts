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
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AddProductStockDto, CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { ProductsService } from './products.service';

@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Public()
  @Get()
  findAll(@Query() query: Record<string, string | undefined>) {
    return this.productsService.findAll(query);
  }

  @Public()
  @Get('featured')
  findFeatured(@Query('limit') limit?: string) {
    return this.productsService.findFeatured(Number(limit) || 8);
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('search')
  search(@Query() query: Record<string, string | undefined>) {
    return this.productsService.findAll({ ...query, search: query.q || query.search || '' });
  }

  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('suggest')
  suggest(@Query('q') q?: string, @Query('limit') limit?: string) {
    return this.productsService.suggest(q || '', Number(limit) || 6);
  }

  @Public()
  @Get(':slug/related')
  findRelated(@Param('slug') slug: string, @Query('limit') limit?: string) {
    return this.productsService.findRelated(slug, Number(limit) || 6);
  }

  @Public()
  @Get(':slug')
  findOne(@Param('slug') slug: string) {
    return this.productsService.findOne(slug, false);
  }
}

@Controller('search')
export class SearchController {
  constructor(private readonly productsService: ProductsService) {}

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get()
  search(@Query() query: Record<string, string | undefined>) {
    return this.productsService.findAll({ ...query, search: query.q || query.search || '' });
  }
}

@Controller('admin/products')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Get()
  findAll(@Query() query: Record<string, string | undefined>) {
    return this.productsService.listAdmin(query, { shopId: null });
  }

  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.productsService.findOne(id, true, { shopId: null });
  }

  @Post()
  create(@Body() dto: CreateProductDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.productsService.create(dto, actorId, req, { shopId: null });
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateProductDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.productsService.update(id, dto, actorId, req, { shopId: null });
  }

  @Post(':id/stock')
  addStock(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddProductStockDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.productsService.addStock(id, dto, actorId, req, { shopId: null });
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.productsService.remove(id, actorId, req, { shopId: null });
  }
}
