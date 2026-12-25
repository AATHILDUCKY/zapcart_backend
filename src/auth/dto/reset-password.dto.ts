import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @IsString()
  @MinLength(1, { message: 'Enter your email or username.' })
  @MaxLength(254)
  identifier!: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit SMS verification code.' })
  otp!: string;

  @IsString()
  @MinLength(8, { message: 'New password must be at least 8 characters.' })
  @MaxLength(72)
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, {
    message: 'New password must contain at least one letter and one number.',
  })
  newPassword!: string;
}
