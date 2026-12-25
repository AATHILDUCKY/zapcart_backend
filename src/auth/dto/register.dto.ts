import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class RegisterDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(2, { message: 'Name must be at least 2 characters.' })
  @MaxLength(80)
  name!: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters.' })
  @MaxLength(72, { message: 'Password must be at most 72 characters.' })
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, {
    message: 'Password must contain at least one letter and one number.',
  })
  password!: string;

  @IsString()
  @MaxLength(30)
  @Matches(/^[+0-9()\-\s]{7,30}$/, {
    message: 'Please enter a valid Sri Lankan mobile number (07XXXXXXXX).',
  })
  phone!: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit SMS verification code.' })
  otp!: string;
}
