import { Module } from '@nestjs/common';
import { AdminFinanceController, InvestorController } from './finance.controller';
import { FinanceService } from './finance.service';
import { FinanceAccessGuard } from './finance-access.guard';

@Module({
  controllers: [AdminFinanceController, InvestorController],
  providers: [FinanceService, FinanceAccessGuard],
  exports: [FinanceService],
})
export class FinanceModule {}
