import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import { SupplierReturnStatus } from '@prisma/client';

export class CreateSupplierReturnDto {
  @IsUUID()
  supplierId!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID(undefined, { each: true })
  returnIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class UpdateSupplierReturnStatusDto {
  @IsEnum(SupplierReturnStatus)
  status!: SupplierReturnStatus;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  actualCredit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
