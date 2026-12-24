import { Module } from '@nestjs/common';
import { ProductsModule } from '../products/products.module';
import { SellerController } from './seller.controller';
import { SellerService } from './seller.service';

@Module({
  imports: [ProductsModule],
  controllers: [SellerController],
  providers: [SellerService],
})
export class SellerModule {}
