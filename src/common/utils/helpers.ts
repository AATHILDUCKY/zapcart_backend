import sanitizeHtml from 'sanitize-html';
import slugifyLib from 'slugify';

/** Strips all HTML tags/attributes from user-supplied plain text. */
export function sanitizeText(value: string, maxLength = 5000): string {
  const clean = sanitizeHtml(String(value ?? ''), {
    allowedTags: [],
    allowedAttributes: {},
    disallowedTagsMode: 'discard',
  });
  return clean.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/** Keeps basic formatting for long product descriptions while removing scripts/events. */
export function sanitizeRichText(value: string, maxLength = 20000): string {
  const clean = sanitizeHtml(String(value ?? ''), {
    allowedTags: ['p', 'br', 'strong', 'em', 'b', 'i', 'ul', 'ol', 'li', 'h2', 'h3', 'blockquote'],
    allowedAttributes: {},
  });
  return clean.trim().slice(0, maxLength);
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function toSlug(value: string): string {
  return slugifyLib(String(value ?? ''), { lower: true, strict: true, trim: true }) || 'item';
}

export function roundMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parsePagination(page?: unknown, limit?: unknown, defaultLimit = 12, maxLimit = 100) {
  const parsedPage = Math.max(1, Number.parseInt(String(page ?? '1'), 10) || 1);
  const parsedLimit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(String(limit ?? defaultLimit), 10) || defaultLimit),
  );
  return { page: parsedPage, limit: parsedLimit, skip: (parsedPage - 1) * parsedLimit };
}

export function parseDurationToMs(value: string, fallbackMs: number): number {
  const match = /^(\d+)\s*([smhd])?$/i.exec(String(value ?? '').trim());
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  const multipliers: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return amount * (multipliers[unit] ?? 1000);
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function buildOrderNumber(prefix = 'ORD'): string {
  const now = new Date();
  const date = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(
    now.getUTCDate(),
  ).padStart(2, '0')}`;
  const random = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, '0');
  return `${prefix}-${date}-${random}`;
}
