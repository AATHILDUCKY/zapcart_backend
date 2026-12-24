import { Module } from '@nestjs/common';
import { SearchKeywordsModule } from '../search-keywords/search-keywords.module';
import {
  AdminProductsController,
  ProductsController,
  SearchController,
} from './products.controller';
import { ProductsService } from './products.service';

@Module({
  imports: [SearchKeywordsModule],
  controllers: [ProductsController, SearchController, AdminProductsController],
  providers: [ProductsService],
  exports: [ProductsService],
})
export class ProductsModule {}
