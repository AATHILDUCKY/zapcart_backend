import {
  IsBoolean,
  IsDateString,
  IsNumber,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateInvestorDto {
  @IsUUID()
  userId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  profitPercentage!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999.99)
  initialAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpdateInvestorDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  profitPercentage?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class InvestmentAmountDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsOptional()
  @IsIn(['PROFIT', 'STORE', 'DELIVERY'])
  fundingSource?: 'PROFIT' | 'STORE' | 'DELIVERY';

  @IsNumber({ maxDecimalPlaces: 2 })
  @Max(9999999999.99)
  @Min(0.01)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CreateRevenueDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Max(9999999999.99)
  @Min(0.01)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsDateString()
  occurredAt?: string;
}

export class CreateSpendingDto {
  @IsUUID()
  requestId!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999.99)
  amount!: number;

  @IsIn(['COMPANY', 'MEMBER'])
  fundingSource!: 'COMPANY' | 'MEMBER';

  @IsOptional()
  @IsUUID()
  investorId?: string;

  @IsOptional()
  @IsUUID()
  memberUserId?: string;

  @IsOptional()
  @IsIn(['INVEST', 'REIMBURSE'])
  settlementType?: 'INVEST' | 'REIMBURSE';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsDateString()
  occurredAt?: string;
}

export class ReimburseSpendingDto {
  @IsUUID()
  requestId!: string;
}

export class ReviewInvestorRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class DistributeAvailableProfitDto {
  @IsUUID()
  requestId!: string;
}

export class RecordCostDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999.99)
  unitCost!: number;
}

export class CreateEarningsClaimDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999.99)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReviewClaimDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class EarningsPayoutDto extends InvestmentAmountDto {
  @IsUUID()
  declare requestId: string;

  @IsIn(['STORE', 'DELIVERY'])
  declare fundingSource: 'STORE' | 'DELIVERY';
}
