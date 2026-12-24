import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class CreateReviewDto {
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  title?: string;

  @IsString()
  @MinLength(3, { message: 'Review comment must be at least 3 characters.' })
  @MaxLength(2000)
  comment!: string;
}

export class ModerateReviewDto {
  @IsOptional()
  @IsBoolean()
  isApproved?: boolean;
}
