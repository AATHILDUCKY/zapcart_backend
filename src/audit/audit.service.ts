import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditInput {
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  description?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Writes an audit entry. Never throws so auditing cannot break the business action. */
  async log(input: AuditInput): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          userId: input.userId ?? null,
          action: input.action.slice(0, 100),
          entity: input.entity.slice(0, 100),
          entityId: input.entityId ? String(input.entityId).slice(0, 100) : null,
          description: input.description?.slice(0, 1000),
          metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
          ipAddress: input.ipAddress?.slice(0, 64),
          userAgent: input.userAgent?.slice(0, 300),
        },
      });
    } catch (error) {
      this.logger.warn(`Failed to write audit log: ${(error as Error).message}`);
    }
  }
}

export function requestMeta(req: {
  ip?: string;
  headers?: Record<string, unknown>;
}): { ipAddress?: string; userAgent?: string } {
  const forwarded = req.headers?.['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : undefined) || req.ip;
  const ua = req.headers?.['user-agent'];
  return {
    ipAddress: ip,
    userAgent: typeof ua === 'string' ? ua : undefined,
  };
}
