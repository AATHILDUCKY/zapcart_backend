import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export const HERO_THEMES = ['sky', 'mint', 'lilac', 'peach', 'sunset'] as const;

export class CreateHeroSlideDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  eyebrow?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(40)
  headline!: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  subtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  productName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  productTagline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ctaLabel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  ctaHref?: string;

  @IsOptional()
  @IsIn(HERO_THEMES)
  theme?: (typeof HERO_THEMES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(600)
  imageUrl!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  imageAlt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  badgeImageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  badgeLabel?: string;

  @IsOptional()
  @IsUUID()
  productId?: string | null;

  @IsOptional()
  @IsInt()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateHeroSlideDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  eyebrow?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  headline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  subtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  productName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  productTagline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ctaLabel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  ctaHref?: string;

  @IsOptional()
  @IsIn(HERO_THEMES)
  theme?: (typeof HERO_THEMES)[number];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(600)
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  imageAlt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  badgeImageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  badgeLabel?: string;

  @IsOptional()
  @IsUUID()
  productId?: string | null;

  @IsOptional()
  @IsInt()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
