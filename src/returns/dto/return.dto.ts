import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  InspectionOutcome,
  RefundMethod,
  ReturnReason,
  ReturnResolution,
} from '@prisma/client';

export class CreateReturnDto {
  @IsUUID()
  saleItemId!: string;

  @IsOptional()
  @IsUUID()
  saleId?: string;

  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  quantity?: number;

  @IsEnum(ReturnReason)
  reason!: ReturnReason;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  photos?: string[];

  @IsOptional()
  @IsEnum(ReturnResolution)
  requestedResolution?: ReturnResolution;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  serialNo?: string;

  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @IsOptional()
  @IsUUID()
  stockLotId?: string;
}

export class RejectReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReceiveReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  conditionOnReceipt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class InspectReturnDto {
  @IsEnum(InspectionOutcome)
  outcome!: InspectionOutcome;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  serialNo?: string;
}

export class ResolveReturnDto {
  /** Resolution: when omitted, the customer's requested resolution is applied. */
  @IsOptional()
  @IsEnum(ReturnResolution)
  resolution?: ReturnResolution;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Amount to refund when resolution is REFUND (defaults to the proportional item value). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  refundAmount?: string;

  @IsOptional()
  @IsEnum(RefundMethod)
  refundMethod?: RefundMethod;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  idempotencyKey?: string;
}

export class CloseReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListReturnsQueryDto {
  @IsOptional()
  @IsEnum(ReturnReason)
  reason?: ReturnReason;

  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @IsOptional()
  @IsUUID()
  productId?: string;
}
