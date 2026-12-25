import { IsArray, IsBoolean, IsEmail, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Role } from '@prisma/client';

const USER_ROLES: Role[] = [
  'CUSTOMER',
  'SELLER',
  'STAFF',
  'PRODUCT_MANAGER',
  'CUSTOMER_SUPPORT',
  'ADMIN',
  'DELIVERY',
  'INVESTOR',
  'FINANCE',
];

export class EmailTestDto {
  @IsEmail({}, { message: 'Please enter a valid recipient email address.' })
  to!: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  message?: string;
}

export class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(USER_ROLES)
  role?: Role;
}

export class CreateAdminUserDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters.' })
  @MaxLength(72)
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsIn(USER_ROLES)
  role?: Role;

  @IsOptional()
  @IsArray()
  @IsIn(USER_ROLES, { each: true })
  capabilities?: Role[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  investorProfitPercentage?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  deliveryVehicleType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  deliveryZone?: string;

  @IsOptional()
  @IsBoolean()
  deliveryAvailable?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateAdminUserDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(USER_ROLES)
  role?: Role;

  @IsOptional()
  @IsArray()
  @IsIn(USER_ROLES, { each: true })
  capabilities?: Role[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  investorProfitPercentage?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  deliveryVehicleType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  deliveryZone?: string;

  @IsOptional()
  @IsBoolean()
  deliveryAvailable?: boolean;

  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters.' })
  @MaxLength(72)
  password?: string;
}
