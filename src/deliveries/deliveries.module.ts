import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module';
import { AdminDeliveriesController, DeliveryController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';

@Module({
  imports: [FinanceModule],
  controllers: [AdminDeliveriesController, DeliveryController],
  providers: [DeliveriesService],
  exports: [DeliveriesService],
})
export class DeliveriesModule {}
