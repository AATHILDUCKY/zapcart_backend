import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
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

type AdminProductsActor = { id: string; role: Role; capabilities?: Role[] };

@Controller('admin/products')
@Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
export class AdminProductsController {
  constructor(private readonly productsService: ProductsService) {}

  private isAdminActor(actor: AdminProductsActor) {
    return actor.role === Role.ADMIN || (actor.capabilities ?? []).includes(Role.ADMIN);
  }

  /**
   * Admin workspace can scope product management by store:
   * - no shopId / "official" -> ZapCart official store (default for staff/product managers)
   * - "all" (list only) -> every store
   * - partner shop UUID -> that partner store (admin capability only)
   */
  private resolveShopScope(
    actor: AdminProductsActor,
    shopId: string | undefined,
    { allowAll = false }: { allowAll?: boolean } = {},
  ): { shopId?: string | null } {
    const raw = (shopId ?? '').trim();
    if (!raw || raw === 'official') return { shopId: null };
    if (!this.isAdminActor(actor)) {
      throw new ForbiddenException('Only an administrator can manage partner store products.');
    }
    if (raw === 'all') {
      if (!allowAll) throw new BadRequestException('Choose a specific store for this action.');
      return { shopId: undefined };
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
      throw new BadRequestException('Invalid store id.');
    }
    return { shopId: raw };
  }

  @Get()
  findAll(
    @Query() query: Record<string, string | undefined>,
    @CurrentUser() actor: AdminProductsActor,
  ) {
    const scope = this.resolveShopScope(actor, query.shopId, { allowAll: true });
    return this.productsService.listAdmin(
      { ...query, shopId: scope.shopId ?? undefined },
      scope,
    );
  }

  @Get(':id')
  findOne(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('shopId') shopId: string | undefined,
    @CurrentUser() actor: AdminProductsActor,
  ) {
    return this.productsService.findOne(id, true, this.resolveShopScope(actor, shopId));
  }

  @Post()
  create(
    @Body() dto: CreateProductDto,
    @Query('shopId') shopId: string | undefined,
    @CurrentUser() actor: AdminProductsActor,
    @Req() req: Request,
  ) {
    const scope = this.resolveShopScope(actor, shopId);
    return this.productsService.create(dto, actor.id, req, {
      shopId: scope.shopId ?? null,
      canFeature: this.isAdminActor(actor),
    });
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateProductDto,
    @Query('shopId') shopId: string | undefined,
    @CurrentUser() actor: AdminProductsActor,
    @Req() req: Request,
  ) {
    const scope = this.resolveShopScope(actor, shopId);
    return this.productsService.update(id, dto, actor.id, req, {
      shopId: scope.shopId ?? null,
      canFeature: this.isAdminActor(actor),
    });
  }

  @Post(':id/stock')
  addStock(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddProductStockDto,
    @Query('shopId') shopId: string | undefined,
    @CurrentUser() actor: AdminProductsActor,
    @Req() req: Request,
  ) {
    return this.productsService.addStock(
      id,
      dto,
      actor.id,
      req,
      this.resolveShopScope(actor, shopId),
    );
  }

  @Delete(':id')
  remove(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('shopId') shopId: string | undefined,
    @CurrentUser() actor: AdminProductsActor,
    @Req() req: Request,
  ) {
    return this.productsService.remove(
      id,
      actor.id,
      req,
      this.resolveShopScope(actor, shopId),
    );
  }
}
