import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaymentStatus } from '@prisma/client';

export class UpdatePaymentStatusDto {
  @IsEnum(PaymentStatus)
  status!: PaymentStatus;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  transactionId?: string;

  /** Reason shown to the customer when a bank transfer proof is rejected. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  rejectionReason?: string;
}
