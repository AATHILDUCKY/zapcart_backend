import { IsInt, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class AdjustInventoryDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  quantity?: number;

  @IsOptional()
  @IsInt()
  adjustment?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  lowStockThreshold?: number;

  @IsString()
  @MinLength(2, { message: 'Please provide a reason for the stock adjustment.' })
  @MaxLength(200)
  reason!: string;
}
