import { Module } from '@nestjs/common';
import { RefundsModule } from '../refunds/refunds.module';
import { ReturnsAdminController, ReturnsController } from './returns.controller';
import { ReturnsReportsService } from './returns.reports';
import { ReturnsService } from './returns.service';

@Module({
  imports: [RefundsModule],
  controllers: [ReturnsController, ReturnsAdminController],
  providers: [ReturnsService, ReturnsReportsService],
  exports: [ReturnsService],
})
export class ReturnsModule {}
