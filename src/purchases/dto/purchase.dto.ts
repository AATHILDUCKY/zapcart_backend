import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BatchStockEntryDto, CreatePurchaseDto, PurchaseItemDto, ReceivePurchaseDto } from '../../suppliers/dto/supplier.dto';

export { BatchStockEntryDto, CreatePurchaseDto, PurchaseItemDto, ReceivePurchaseDto };

export class PurchaseItemWithEntriesDto extends PurchaseItemDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BatchStockEntryDto)
  entries?: BatchStockEntryDto[];
}

export class CreatePurchaseWithEntriesDto extends CreatePurchaseDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PurchaseItemWithEntriesDto)
  declare items: PurchaseItemWithEntriesDto[];
}

export class ListPurchasesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsUUID()
  supplierId?: string;
}
