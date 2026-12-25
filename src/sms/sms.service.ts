import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';

export interface SmsSendResult {
  id: string;
  status: string;
  to: string;
  from: string;
  segments: number;
  cost: number;
}

interface VelobotixResponse {
  success?: boolean;
  data?: Partial<SmsSendResult> & { provider_message_id?: string };
  message?: string;
}

/**
 * Normalises Sri Lankan mobile numbers to the 07XXXXXXXX format required by
 * the SMS provider. Returns null for anything that is not a LK mobile.
 */
export function normalizeSriLankanMobile(input: string | null | undefined): string | null {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, '');
  if (/^07\d{8}$/.test(digits)) return digits;
  if (/^947\d{8}$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^7\d{8}$/.test(digits)) return `0${digits}`;
  return null;
}

export function maskPhone(phone: string): string {
  if (phone.length < 4) return '****';
  return `${phone.slice(0, 3)}****${phone.slice(-2)}`;
}

@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(private readonly config: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.apiUsername && this.apiKey && this.senderId);
  }

  private get baseUrl(): string {
    return (
      this.config.get<string>('VELOBOTIX_BASE_URL') ||
      'https://portal.velobotix.app/api/v1'
    ).replace(/\/+$/, '');
  }

  private get apiUsername(): string {
    return String(this.config.get<string>('VELOBOTIX_API_USERNAME') || '').trim();
  }

  private get apiKey(): string {
    return String(this.config.get<string>('VELOBOTIX_API_KEY') || '').trim();
  }

  private get senderId(): string {
    return String(this.config.get<string>('VELOBOTIX_SENDER_ID') || '').trim();
  }

  private get timeoutMs(): number {
    const configured = Number(this.config.get<string>('VELOBOTIX_TIMEOUT_MS') || 10_000);
    return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30_000) : 10_000;
  }

  async sendSms(params: {
    to: string;
    message: string;
    idempotencyKey?: string;
  }): Promise<SmsSendResult> {
    if (!this.isConfigured()) {
      this.logger.error('SMS provider is not configured (VELOBOTIX_API_USERNAME / API_KEY / SENDER_ID).');
      throw new ServiceUnavailableException(
        'SMS verification is temporarily unavailable. Please try again later.',
      );
    }

    const to = normalizeSriLankanMobile(params.to);
    if (!to) {
      throw new ServiceUnavailableException(
        'SMS verification is temporarily unavailable. Please try again later.',
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/sms/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-Username': this.apiUsername,
          'X-API-Key': this.apiKey,
        },
        body: JSON.stringify({
          to,
          from: this.senderId,
          message: params.message,
          idempotency_key: params.idempotencyKey || `zapcart-${randomUUID()}`,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = (error as Error)?.name === 'AbortError' ? 'timeout' : 'network error';
      this.logger.error(`SMS provider request failed: ${reason}`);
      throw new ServiceUnavailableException(
        'Could not send the verification code right now. Please try again.',
      );
    } finally {
      clearTimeout(timer);
    }

    let payload: VelobotixResponse | null = null;
    try {
      payload = (await response.json()) as VelobotixResponse;
    } catch {
      payload = null;
    }

    const data = payload?.data;
    if (
      !response.ok ||
      payload?.success !== true ||
      !data?.id ||
      !data?.status ||
      !['SENT', 'SCHEDULED', 'QUEUED', 'PENDING'].includes(String(data.status).toUpperCase())
    ) {
      // Never log credentials, destination number or message content.
      this.logger.error(`SMS provider rejected request (HTTP ${response.status}).`);
      throw new ServiceUnavailableException(
        'Could not send the verification code right now. Please try again.',
      );
    }

    return {
      id: String(data.id),
      status: String(data.status),
      to: String(data.to || to),
      from: String(data.from || this.senderId),
      segments: Number(data.segments || 1),
      cost: Number(data.cost || 0),
    };
  }
}
