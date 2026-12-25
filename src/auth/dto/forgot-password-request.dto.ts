import { IsString, MaxLength, MinLength } from 'class-validator';

export class ForgotPasswordRequestDto {
  @IsString()
  @MinLength(1, { message: 'Enter your email or username.' })
  @MaxLength(254)
  identifier!: string;
}
