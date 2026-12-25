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
import { MainAdminOnly, Roles } from '../common/decorators/roles.decorator';
import { AddProductStockDto, CreateProductDto, UpdateProductDto } from '../products/dto/product.dto';
import { CreateShopDto, UpdateShopDto } from '../shops/dto/shop.dto';
import { SellerService } from './seller.service';

// Seller workspace routes require the SELLER capability (granted by owning a
// shop). The main administrator may still create the initial store.
@Controller('seller')
@Roles(Role.SELLER)
export class SellerController {
  constructor(private readonly sellerService: SellerService) {}

  @Get('dashboard')
  dashboard(@CurrentUser('id') ownerId: string) {
    return this.sellerService.dashboard(ownerId);
  }

  @Get('shop')
  getShop(@CurrentUser('id') ownerId: string) {
    return this.sellerService.getShopForOwner(ownerId);
  }

  @Roles(Role.SELLER, Role.ADMIN)
  @MainAdminOnly()
  @Post('shop')
  createShop(@CurrentUser('id') ownerId: string, @Body() dto: CreateShopDto, @Req() req: Request) {
    return this.sellerService.createShop(ownerId, dto, req);
  }

  @Patch('shop')
  updateShop(@CurrentUser('id') ownerId: string, @Body() dto: UpdateShopDto, @Req() req: Request) {
    return this.sellerService.updateShop(ownerId, dto, req);
  }

  /** The store's own stock warehouse (auto-created from the shop address). */
  @Get('warehouse')
  getWarehouse(@CurrentUser('id') ownerId: string) {
    return this.sellerService.getWarehouse(ownerId);
  }

  @Get('products')
  listProducts(@CurrentUser('id') ownerId: string, @Query() query: Record<string, string | undefined>) {
    return this.sellerService.listProducts(ownerId, query);
  }

  @Get('products/:id')
  getProduct(@CurrentUser('id') ownerId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.sellerService.getProduct(ownerId, id);
  }

  @Post('products')
  createProduct(@CurrentUser('id') ownerId: string, @Body() dto: CreateProductDto, @Req() req: Request) {
    return this.sellerService.createProduct(ownerId, dto, req);
  }

  @Patch('products/:id')
  updateProduct(
    @CurrentUser('id') ownerId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateProductDto,
    @Req() req: Request,
  ) {
    return this.sellerService.updateProduct(ownerId, id, dto, req);
  }

  @Delete('products/:id')
  deleteProduct(
    @CurrentUser('id') ownerId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    return this.sellerService.deleteProduct(ownerId, id, req);
  }

  /** Quick stock-in for the seller's own product (goes to the store warehouse). */
  @Post('products/:id/stock')
  addStock(
    @CurrentUser('id') ownerId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddProductStockDto,
    @Req() req: Request,
  ) {
    return this.sellerService.addStock(ownerId, id, dto, req);
  }

  @Get('orders')
  listOrders(@CurrentUser('id') ownerId: string, @Query() query: Record<string, string | undefined>) {
    return this.sellerService.listOrders(ownerId, query);
  }
}
