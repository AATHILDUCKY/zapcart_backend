export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const required = ['DATABASE_URL', 'JWT_SECRET', 'JWT_REFRESH_SECRET'];
  const missing = required.filter((key) => !config[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  // SMS OTP (Velobotix) credentials must be configured as a complete set.
  // Leaving all three unset is allowed so non-auth endpoints can still boot,
  // but OTP endpoints fail closed with 503 until they are provided.
  const smsKeys = ['VELOBOTIX_API_USERNAME', 'VELOBOTIX_API_KEY', 'VELOBOTIX_SENDER_ID'];
  const smsPresent = smsKeys.filter((key) => Boolean(config[key]));
  if (smsPresent.length > 0 && smsPresent.length < smsKeys.length) {
    const smsMissing = smsKeys.filter((key) => !config[key]);
    throw new Error(
      `Incomplete Velobotix SMS configuration; missing: ${smsMissing.join(', ')}`,
    );
  }
  return config;
}
