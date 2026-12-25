import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpPurpose } from '@prisma/client';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { SmsService } from '../sms/sms.service';

const HOUR_MS = 60 * 60 * 1000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export interface SendOtpOptions {
  purpose: OtpPurpose;
  identifier: string;
  destination: string;
  message: (code: string, expiresInSeconds: number) => string;
  /**
   * For password reset we never reveal whether the account exists or whether
   * a code was actually sent. Rate limits and provider failures return a
   * generic "sent" response instead of a distinguishable error.
   */
  silentRateLimit?: boolean;
}

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly sms: SmsService,
  ) {}

  private get secret(): string {
    return (
      this.config.get<string>('OTP_SECRET') ||
      this.config.get<string>('JWT_SECRET') ||
      'missing-otp-secret'
    );
  }

  private get ttlSeconds(): number {
    return clampInt(this.config.get('OTP_TTL_SECONDS'), 600, 60, 1800);
  }

  private get maxAttempts(): number {
    return clampInt(this.config.get('OTP_MAX_ATTEMPTS'), 5, 1, 10);
  }

  private get resendCooldownSeconds(): number {
    return clampInt(this.config.get('OTP_RESEND_COOLDOWN_SECONDS'), 60, 15, 600);
  }

  private get maxSendsPerWindow(): number {
    return clampInt(this.config.get('OTP_MAX_SENDS_PER_HOUR'), 5, 1, 20);
  }

  private hashCode(
    purpose: OtpPurpose,
    identifier: string,
    destination: string,
    code: string,
  ): string {
    return createHmac('sha256', this.secret)
      .update(`${purpose}|${identifier}|${destination}|${code}`)
      .digest('hex');
  }

  private matchesHash(expectedHex: string, actualHex: string): boolean {
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = Buffer.from(actualHex, 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private ensureConfigured(): void {
    if (!this.sms.isConfigured()) {
      throw new ServiceUnavailableException(
        'SMS verification is temporarily unavailable. Please try again later.',
      );
    }
  }

  /** Fail closed when SMS credentials are missing. */
  ensureAvailable(): void {
    this.ensureConfigured();
  }

  get policy(): { expiresInSeconds: number; resendAfterSeconds: number } {
    return {
      expiresInSeconds: this.ttlSeconds,
      resendAfterSeconds: this.resendCooldownSeconds,
    };
  }

  async sendOtp(options: SendOtpOptions): Promise<{
    sent: boolean;
    expiresInSeconds: number;
    resendAfterSeconds: number;
  }> {
    this.ensureConfigured();

    const { purpose, identifier, destination, silentRateLimit = false } = options;
    const now = new Date();
    const cooldownMs = this.resendCooldownSeconds * 1000;
    const existing = await this.prisma.otpCode.findUnique({
      where: { purpose_identifier: { purpose, identifier } },
    });

    let sendCount = 1;
    let windowStartedAt = now;

    if (existing) {
      const elapsedSinceSend = now.getTime() - existing.lastSentAt.getTime();
      if (elapsedSinceSend < cooldownMs) {
        const waitSeconds = Math.max(1, Math.ceil((cooldownMs - elapsedSinceSend) / 1000));
        if (silentRateLimit) {
          return {
            sent: false,
            expiresInSeconds: this.ttlSeconds,
            resendAfterSeconds: waitSeconds,
          };
        }
        throw new HttpException(
          `Please wait ${waitSeconds} second${waitSeconds === 1 ? '' : 's'} before requesting another code.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      if (now.getTime() - existing.windowStartedAt.getTime() < HOUR_MS) {
        if (existing.sendCount >= this.maxSendsPerWindow) {
          if (silentRateLimit) {
            return {
              sent: false,
              expiresInSeconds: this.ttlSeconds,
              resendAfterSeconds: this.resendCooldownSeconds,
            };
          }
          throw new HttpException(
            'Too many verification codes requested. Please try again later.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        sendCount = existing.sendCount + 1;
        windowStartedAt = existing.windowStartedAt;
      }
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = this.hashCode(purpose, identifier, destination, code);
    const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000);

    try {
      await this.sms.sendSms({
        to: destination,
        message: options.message(code, this.ttlSeconds),
        idempotencyKey: `zapcart-otp-${purpose}-${randomUUID()}`,
      });
    } catch (error) {
      if (silentRateLimit) {
        this.logger.warn(`OTP delivery failed for ${purpose}; returning generic response.`);
        return {
          sent: false,
          expiresInSeconds: this.ttlSeconds,
          resendAfterSeconds: this.resendCooldownSeconds,
        };
      }
      throw error;
    }

    await this.prisma.otpCode.upsert({
      where: { purpose_identifier: { purpose, identifier } },
      create: {
        purpose,
        identifier,
        destination,
        codeHash,
        expiresAt,
        attempts: 0,
        maxAttempts: this.maxAttempts,
        sendCount: 1,
        windowStartedAt: now,
        lastSentAt: now,
      },
      update: {
        destination,
        codeHash,
        expiresAt,
        attempts: 0,
        maxAttempts: this.maxAttempts,
        sendCount,
        windowStartedAt,
        lastSentAt: now,
      },
    });

    // Lightweight housekeeping: remove codes that expired more than a day ago.
    void this.prisma.otpCode
      .deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 24 * HOUR_MS) } } })
      .catch(() => undefined);

    return {
      sent: true,
      expiresInSeconds: this.ttlSeconds,
      resendAfterSeconds: this.resendCooldownSeconds,
    };
  }

  async verifyOtp(params: {
    purpose: OtpPurpose;
    identifier: string;
    destination: string;
    code: string;
  }): Promise<void> {
    const code = String(params.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException('Invalid or expired verification code.');
    }

    const record = await this.prisma.otpCode.findUnique({
      where: { purpose_identifier: { purpose: params.purpose, identifier: params.identifier } },
    });
    if (!record || record.destination !== params.destination) {
      throw new BadRequestException('Invalid or expired verification code.');
    }

    const now = new Date();
    if (record.expiresAt <= now || record.attempts >= record.maxAttempts) {
      await this.prisma.otpCode.deleteMany({ where: { id: record.id } });
      throw new BadRequestException('Invalid or expired verification code.');
    }

    const actualHash = this.hashCode(
      params.purpose,
      params.identifier,
      params.destination,
      code,
    );
    if (!this.matchesHash(record.codeHash, actualHash)) {
      const attempts = record.attempts + 1;
      if (attempts >= record.maxAttempts) {
        await this.prisma.otpCode.deleteMany({ where: { id: record.id } });
        throw new BadRequestException(
          'Too many incorrect attempts. Please request a new verification code.',
        );
      }
      await this.prisma.otpCode.update({
        where: { id: record.id },
        data: { attempts },
      });
      throw new BadRequestException('Invalid or expired verification code.');
    }

    // Single-use enforcement: only the request that deletes the matching row
    // succeeds, so concurrent submissions of the same code cannot both pass.
    const consumed = await this.prisma.otpCode.deleteMany({
      where: {
        id: record.id,
        codeHash: record.codeHash,
        expiresAt: { gt: now },
      },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('Invalid or expired verification code.');
    }
  }
}
