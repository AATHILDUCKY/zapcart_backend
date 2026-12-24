import { Module } from '@nestjs/common';
import { OptionalJwtGuard } from '../common/guards/optional-jwt.guard';
import { CartController } from './cart.controller';
import { CartService } from './cart.service';

@Module({
  controllers: [CartController],
  providers: [CartService, OptionalJwtGuard],
  exports: [CartService],
})
export class CartModule {}
