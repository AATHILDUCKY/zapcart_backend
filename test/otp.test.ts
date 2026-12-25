import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OtpPurpose } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { OtpService } from '../src/auth/otp.service';
import { normalizeSriLankanMobile, SmsService } from '../src/sms/sms.service';

function fakeConfig(values: Record<string, string> = {}): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

function fakeSms(overrides: Partial<{ configured: boolean; fail: boolean }> = {}) {
  const sent: Array<{ to: string; message: string; idempotencyKey?: string }> = [];
  return {
    sent,
    service: {
      isConfigured: () => overrides.configured ?? true,
      sendSms: async (params: { to: string; message: string; idempotencyKey?: string }) => {
        if (overrides.fail) throw new Error('provider down');
        sent.push(params);
        return {
          id: 'SMS-TEST',
          status: 'SENT',
          to: params.to,
          from: 'ZAPCART',
          segments: 1,
          cost: 4.5,
        };
      },
    },
  };
}

function fakeStore() {
  const rows = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const keyOf = (where: { purpose_identifier?: { purpose: string; identifier: string } }) =>
    `${where.purpose_identifier?.purpose}:${where.purpose_identifier?.identifier}`;
  const otpCode = {
    findUnique: async ({ where }: { where: { purpose_identifier: { purpose: string; identifier: string } } }) =>
      rows.get(keyOf(where)) ?? null,
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { purpose_identifier: { purpose: string; identifier: string } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      const key = keyOf(where);
      const existing = rows.get(key);
      const row = existing
        ? { ...existing, ...update, updatedAt: new Date() }
        : { id: `otp-${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...create };
      rows.set(key, row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      for (const [key, row] of rows) {
        if (row.id === where.id) {
          const next = { ...row, ...data, updatedAt: new Date() };
          rows.set(key, next);
          return next;
        }
      }
      throw new Error('not found');
    },
    deleteMany: async ({
      where,
    }: {
      where: { id?: string; codeHash?: string; expiresAt?: { gt?: Date; lt?: Date } };
    }) => {
      let count = 0;
      for (const [key, row] of [...rows]) {
        if (where.id && row.id !== where.id) continue;
        if (where.codeHash && row.codeHash !== where.codeHash) continue;
        if (where.expiresAt?.gt && !((row.expiresAt as Date) > where.expiresAt.gt)) continue;
        if (where.expiresAt?.lt && !((row.expiresAt as Date) < where.expiresAt.lt)) continue;
        rows.delete(key);
        count += 1;
      }
      return { count };
    },
  };
  return { rows, prisma: { otpCode } };
}

function otpService(store = fakeStore(), sms = fakeSms(), config: Record<string, string> = {}) {
  const service = new OtpService(
    store.prisma as never,
    fakeConfig({ JWT_SECRET: 'test-secret', ...config }),
    sms.service as never,
  );
  return { service, store, sms };
}

function extractCode(message: string): string {
  const match = message.match(/\b(\d{6})\b/);
  assert.ok(match, `expected a 6-digit code in: ${message}`);
  return match[1];
}

test('Sri Lankan mobile numbers normalise to 07XXXXXXXX', () => {
  assert.equal(normalizeSriLankanMobile('0771234567'), '0771234567');
  assert.equal(normalizeSriLankanMobile('+94 77 123 4567'), '0771234567');
  assert.equal(normalizeSriLankanMobile('94771234567'), '0771234567');
  assert.equal(normalizeSriLankanMobile('771234567'), '0771234567');
  assert.equal(normalizeSriLankanMobile('0112345678'), null);
  assert.equal(normalizeSriLankanMobile('not-a-phone'), null);
});

test('OTP is stored hashed, single-use and attempt-limited', async () => {
  const { service, store, sms } = otpService();
  const result = await service.sendOtp({
    purpose: OtpPurpose.REGISTER,
    identifier: 'user@example.com',
    destination: '0771234567',
    message: (code) => `Your code is ${code}`,
  });
  assert.equal(result.sent, true);
  assert.equal(sms.sent.length, 1);
  const code = extractCode(sms.sent[0].message);

  const stored = [...store.rows.values()][0];
  assert.ok(stored);
  assert.notEqual(stored.codeHash, code);
  assert.equal(String(stored.codeHash).includes(code), false);

  // Wrong code increments attempts but keeps the code valid.
  await assert.rejects(
    service.verifyOtp({
      purpose: OtpPurpose.REGISTER,
      identifier: 'user@example.com',
      destination: '0771234567',
      code: code === '000000' ? '000001' : '000000',
    }),
    /Invalid or expired/,
  );
  assert.equal(([...store.rows.values()][0] as { attempts: number }).attempts, 1);

  // Wrong destination is rejected without consuming.
  await assert.rejects(
    service.verifyOtp({
      purpose: OtpPurpose.REGISTER,
      identifier: 'user@example.com',
      destination: '0779999999',
      code,
    }),
    /Invalid or expired/,
  );

  await service.verifyOtp({
    purpose: OtpPurpose.REGISTER,
    identifier: 'user@example.com',
    destination: '0771234567',
    code,
  });
  assert.equal(store.rows.size, 0);

  // Reuse of the same code fails.
  await assert.rejects(
    service.verifyOtp({
      purpose: OtpPurpose.REGISTER,
      identifier: 'user@example.com',
      destination: '0771234567',
      code,
    }),
    /Invalid or expired/,
  );
});

test('OTP cooldown blocks immediate resend and deletes code after max attempts', async () => {
  const { service, store, sms } = otpService(fakeStore(), fakeSms(), {
    OTP_MAX_ATTEMPTS: '2',
    OTP_RESEND_COOLDOWN_SECONDS: '60',
  });
  await service.sendOtp({
    purpose: OtpPurpose.PASSWORD_RESET,
    identifier: 'user-id',
    destination: '0771234567',
    message: (code) => `Code ${code}`,
  });
  const code = extractCode(sms.sent[0].message);

  await assert.rejects(
    service.sendOtp({
      purpose: OtpPurpose.PASSWORD_RESET,
      identifier: 'user-id',
      destination: '0771234567',
      message: (c) => `Code ${c}`,
    }),
    /Please wait/,
  );

  // Silent mode returns sent=false without throwing (password reset anti-enumeration).
  const silent = await service.sendOtp({
    purpose: OtpPurpose.PASSWORD_RESET,
    identifier: 'user-id',
    destination: '0771234567',
    message: (c) => `Code ${c}`,
    silentRateLimit: true,
  });
  assert.equal(silent.sent, false);

  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      service.verifyOtp({
        purpose: OtpPurpose.PASSWORD_RESET,
        identifier: 'user-id',
        destination: '0771234567',
        code: code === '000000' ? '000001' : '000000',
      }),
    );
  }
  assert.equal(store.rows.size, 0);
});

test('expired OTP is rejected', async () => {
  const { service, store, sms } = otpService();
  await service.sendOtp({
    purpose: OtpPurpose.REGISTER,
    identifier: 'expired@example.com',
    destination: '0771234567',
    message: (code) => `Code ${code}`,
  });
  const code = extractCode(sms.sent[0].message);
  const row = [...store.rows.values()][0];
  row.expiresAt = new Date(Date.now() - 1000);
  await assert.rejects(
    service.verifyOtp({
      purpose: OtpPurpose.REGISTER,
      identifier: 'expired@example.com',
      destination: '0771234567',
      code,
    }),
    /Invalid or expired/,
  );
  assert.equal(store.rows.size, 0);
});

test('OTP endpoints fail closed when SMS provider is not configured', async () => {
  const { service, sms } = otpService(fakeStore(), fakeSms({ configured: false }));
  assert.throws(() => service.ensureAvailable(), /temporarily unavailable/);
  await assert.rejects(
    service.sendOtp({
      purpose: OtpPurpose.REGISTER,
      identifier: 'user@example.com',
      destination: '0771234567',
      message: (code) => `Code ${code}`,
    }),
    /temporarily unavailable/,
  );
  assert.equal(sms.sent.length, 0);
});

test('Velobotix SMS client sends documented headers/body and validates response', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          id: 'SMS-XXXX',
          status: 'SENT',
          to: '0771234567',
          from: 'ZAPCART',
          segments: 1,
          cost: 4.5,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const sms = new SmsService(
      fakeConfig({
        VELOBOTIX_BASE_URL: 'https://portal.velobotix.app/api/v1',
        VELOBOTIX_API_USERNAME: 'api-user',
        VELOBOTIX_API_KEY: 'vb_test_key',
        VELOBOTIX_SENDER_ID: 'ZAPCART',
      }),
    );
    const result = await sms.sendSms({
      to: '+94 77 123 4567',
      message: 'Your code is 123456',
      idempotencyKey: 'idem-1',
    });
    assert.equal(result.id, 'SMS-XXXX');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://portal.velobotix.app/api/v1/sms/send');
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers['X-API-Username'], 'api-user');
    assert.equal(headers['X-API-Key'], 'vb_test_key');
    const body = JSON.parse(String(calls[0].init.body));
    assert.deepEqual(body, {
      to: '0771234567',
      from: 'ZAPCART',
      message: 'Your code is 123456',
      idempotency_key: 'idem-1',
    });

    // Provider rejection becomes a 503 without leaking details.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: false, message: 'insufficient balance' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(
      sms.sendSms({ to: '0771234567', message: 'Hello' }),
      /Could not send/,
    );

    // Missing credentials fail closed.
    const unconfigured = new SmsService(fakeConfig({}));
    await assert.rejects(
      unconfigured.sendSms({ to: '0771234567', message: 'Hello' }),
      /temporarily unavailable/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
