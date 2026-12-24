import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import {
  SupportTicketPriority,
  SupportTicketStatus,
  SupportTicketType,
} from '@prisma/client';

/** Reasons a customer can pick when asking support for a refund. */
export const SUPPORT_REFUND_REASONS = [
  'DAMAGED_ON_ARRIVAL',
  'DEFECTIVE',
  'WRONG_ITEM',
  'NOT_AS_DESCRIBED',
  'CHANGED_MIND',
  'OTHER',
] as const;

export type SupportRefundReason = (typeof SUPPORT_REFUND_REASONS)[number];

export const SUPPORT_REASON_LABELS: Record<SupportRefundReason, string> = {
  DAMAGED_ON_ARRIVAL: 'Damaged on arrival',
  DEFECTIVE: 'Defective or not working',
  WRONG_ITEM: 'Wrong item received',
  NOT_AS_DESCRIBED: 'Not as described',
  CHANGED_MIND: 'Changed my mind',
  OTHER: 'Something else',
};

export class CreateSupportTicketDto {
  /** The delivered order item the customer is asking a refund for. */
  @IsUUID()
  orderItemId!: string;

  @IsOptional()
  @IsEnum(SupportTicketType)
  type?: SupportTicketType;

  @IsOptional()
  @IsIn(SUPPORT_REFUND_REASONS)
  reason?: SupportRefundReason;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  photos?: string[];
}

export class UpdateSupportTicketDto {
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  status?: SupportTicketStatus;

  @IsOptional()
  @IsEnum(SupportTicketPriority)
  priority?: SupportTicketPriority;

  @IsOptional()
  @IsBoolean()
  assignToMe?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  resolutionNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AddSupportNoteDto {
  @IsString()
  @MaxLength(500)
  note!: string;
}

export class SendSupportMessageDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  body?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  photos?: string[];
}
