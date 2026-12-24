/**
 * Formats a product's key searchable fields into the text that gets embedded.
 * Mirrors: "Name: {title} | Brand: {brand} | Category: {category} | Tags: {tags} | Description: {short_desc}"
 * Kept under ~1100 characters so it fits the MiniLM ~256-token window and stays fast.
 */
export const MAX_SEARCH_TEXT_CHARS = 1100;

export interface ProductSearchSource {
  name: string;
  brand?: { name: string } | null;
  category?: { name: string } | null;
  tags?: string[] | null;
  shortDescription?: string | null;
  description?: string | null;
}

export function buildProductSearchText(product: ProductSearchSource): string {
  const brand = product.brand?.name?.trim() || 'Unbranded';
  const category = product.category?.name?.trim() || 'General';
  const tags = (product.tags ?? []).map((tag) => tag.trim()).filter(Boolean).join(', ') || 'none';
  const description = (product.shortDescription || product.description || '').replace(/\s+/g, ' ').trim();
  const text = [
    `Name: ${product.name.trim()}`,
    `Brand: ${brand}`,
    `Category: ${category}`,
    `Tags: ${tags}`,
    `Description: ${description}`,
  ].join(' | ');
  return text.length > MAX_SEARCH_TEXT_CHARS ? text.slice(0, MAX_SEARCH_TEXT_CHARS) : text;
}

/** Converts a numeric vector to the pgvector text literal: [0.1,0.2,...]. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => (Number.isFinite(value) ? Number(value.toFixed(6)) : 0)).join(',')}]`;
}
