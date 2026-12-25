import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ShopStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService, requestMeta } from '../audit/audit.service';
import { EmbeddingService } from '../embedding/embedding.service';
import { buildProductSearchText, toVectorLiteral } from '../embedding/product-search-text';
import {
  isUuid,
  parsePagination,
  roundMoney,
  sanitizeRichText,
  sanitizeText,
  toNumber,
  toSlug,
} from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { SearchKeywordsService } from '../search-keywords/search-keywords.service';
import {
  AddProductStockDto,
  CreateProductDto,
  ProductImageDto,
  ProductVariantDto,
  UpdateProductDto,
} from './dto/product.dto';

const warehouseSummarySelect = {
  id: true,
  name: true,
  code: true,
  location: true,
  city: true,
  isDefault: true,
} satisfies Prisma.WarehouseSelect;

export const detailInclude = {
  images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
  category: { select: { id: true, name: true, slug: true } },
  brand: { select: { id: true, name: true, slug: true } },
  variants: {
    orderBy: { createdAt: 'asc' },
    include: { inventory: { include: { warehouse: { select: warehouseSummarySelect } } } },
  },
  inventory: { include: { warehouse: { select: warehouseSummarySelect } } },
  shop: { select: { id: true, name: true, slug: true, logoUrl: true, status: true } },
  // Only the first page of reviews ships with the product detail; the rest are
  // fetched in pages of 5 from GET /products/:id/reviews when the shopper asks
  // for more. Rating + count + distribution come from reviewStats().
  reviews: {
    where: { isApproved: true },
    orderBy: { createdAt: 'desc' },
    take: 5,
    include: { user: { select: { id: true, name: true } } },
  },
} satisfies Prisma.ProductInclude;

type ProductDetail = Prisma.ProductGetPayload<{ include: typeof detailInclude }>;

/**
 * Lightweight include for product lists (grids, search, suggestions, admin
 * tables). Avoids pulling full descriptions, review bodies and variant-level
 * inventory rows that only the product detail page needs.
 */
export const listInclude = {
  images: {
    orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
    select: { id: true, url: true, altText: true, colorName: true, colorHex: true, sortOrder: true, isPrimary: true },
  },
  category: { select: { id: true, name: true, slug: true } },
  brand: { select: { id: true, name: true, slug: true } },
  variants: {
    orderBy: { createdAt: 'asc' },
    include: {
      inventory: {
        select: {
          id: true,
          quantity: true,
          lowStockThreshold: true,
          warehouseId: true,
          warehouse: { select: warehouseSummarySelect },
        },
      },
    },
  },
  inventory: {
    where: { variantId: null },
    select: {
      id: true,
      variantId: true,
      quantity: true,
      lowStockThreshold: true,
      warehouseId: true,
      warehouse: { select: warehouseSummarySelect },
    },
  },
  shop: { select: { id: true, name: true, slug: true, logoUrl: true, status: true } },
} satisfies Prisma.ProductInclude;

export type ProductListRow = Prisma.ProductGetPayload<{ include: typeof listInclude }>;

export type SerializedProduct = ReturnType<ProductsService['serializeProduct']>;

/* -------------------------------------------------------------------------- */
/*  Search scoring helpers (multi-keyword, typo-tolerant, relevance ranked)   */
/* -------------------------------------------------------------------------- */

const SEARCH_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'with', 'of', 'to', 'in', 'on', 'at', 'by', 'from', 'is', 'are', 'my', 'me',
]);

const SEARCH_WEIGHTS = {
  name: { exact: 1, prefix: 0.92, contains: 0.74, fuzzy: 0.96 },
  brand: { exact: 0.97, prefix: 0.9, contains: 0.72, fuzzy: 0.92 },
  category: { exact: 0.88, prefix: 0.8, contains: 0.64, fuzzy: 0.84 },
  tags: { exact: 0.86, prefix: 0.78, contains: 0.62, fuzzy: 0.8 },
  sku: { exact: 0.9, prefix: 0.82, contains: 0.68, fuzzy: 0.8 },
  short: { exact: 0.74, prefix: 0.6, contains: 0.48, fuzzy: 0.7 },
  desc: { exact: 0.55, prefix: 0.44, contains: 0.34, fuzzy: 0.5 },
} as const;

/** A token must reach this score in at least one field to count as a match. */
const MIN_TOKEN_SCORE = 0.62;

interface SearchCatalogRow {
  id: string;
  name: string;
  sku: string;
  tags: string[];
  shortDescription: string | null;
  description: string;
  isFeatured: boolean;
  createdAt: Date;
  category: { name: string; slug: string } | null;
  brand: { name: string; slug: string } | null;
}

interface SearchIndex {
  name: string;
  nameWords: string[];
  brandWords: string[];
  categoryWords: string[];
  tagWords: string[];
  skuWords: string[];
  shortWords: string[];
  descWords: string[];
}

function normalizeSearchText(value: string): string {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Light English stemmer so "headphones" matches "headphone" and "watches" matches "watch". */
function stemSearchWord(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(ches|shes|xes|zes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Optimal string alignment (Damerau-Levenshtein) — handles insert/delete/swap/substitute typos. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) d[i][0] = i;
  for (let j = 0; j <= n; j += 1) d[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

function fuzzySimilarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  if (Math.abs(a.length - b.length) > Math.max(2, Math.floor(longest * 0.4))) return 0;
  return 1 - editDistance(a, b) / longest;
}

function tokenizeSearchQuery(raw: string): { tokens: string[]; phrase: string } {
  const cleaned = normalizeSearchText(raw).slice(0, 100);
  let tokens = cleaned.split(' ').filter((token) => token.length > 0 && token.length <= 40).slice(0, 8);
  if (tokens.length > 1) {
    const meaningful = tokens.filter((token) => !SEARCH_STOP_WORDS.has(token));
    if (meaningful.length > 0) tokens = meaningful;
  }
  const unique = Array.from(new Set(tokens));
  return { tokens: unique, phrase: unique.join(' ') };
}

function uniqueWords(text: string): string[] {
  return Array.from(new Set(text.split(' ').filter(Boolean)));
}

function scoreTokenInWords(
  token: string,
  tokenStem: string,
  words: string[],
  weights: { exact: number; prefix: number; contains: number; fuzzy: number },
): number {
  let best = 0;
  for (const word of words) {
    const wordStem = stemSearchWord(word);
    if (word === token || wordStem === tokenStem) return weights.exact;

    let score = 0;
    const isPrefix =
      word.startsWith(token) || wordStem.startsWith(token) || word.startsWith(tokenStem) || wordStem.startsWith(tokenStem);
    if (isPrefix) {
      score = weights.prefix;
    } else if (token.length >= 3 && (word.includes(token) || wordStem.includes(tokenStem))) {
      score = weights.contains;
    }

    if (token.length >= 4) {
      const similarity = Math.max(fuzzySimilarity(token, word), fuzzySimilarity(tokenStem, wordStem));
      const threshold = token.length <= 4 ? 0.8 : 0.7;
      if (similarity >= threshold) score = Math.max(score, weights.fuzzy * similarity);
    }
    if (score > best) best = score;
  }
  return best;
}

function buildSearchIndex(row: SearchCatalogRow): SearchIndex {
  const name = normalizeSearchText(row.name);
  return {
    name,
    nameWords: uniqueWords(name),
    brandWords: uniqueWords(normalizeSearchText(row.brand?.name || '')),
    categoryWords: uniqueWords(normalizeSearchText(row.category?.name || '')),
    tagWords: uniqueWords(normalizeSearchText((row.tags || []).join(' '))),
    skuWords: uniqueWords(normalizeSearchText(row.sku)),
    shortWords: uniqueWords(normalizeSearchText(row.shortDescription || '')),
    descWords: uniqueWords(normalizeSearchText(row.description || '').slice(0, 1800)),
  };
}

function scoreTokenForProduct(index: SearchIndex, token: string, tokenStem: string): number {
  const fieldScores = [
    scoreTokenInWords(token, tokenStem, index.nameWords, SEARCH_WEIGHTS.name),
    scoreTokenInWords(token, tokenStem, index.brandWords, SEARCH_WEIGHTS.brand),
    scoreTokenInWords(token, tokenStem, index.categoryWords, SEARCH_WEIGHTS.category),
    scoreTokenInWords(token, tokenStem, index.tagWords, SEARCH_WEIGHTS.tags),
    scoreTokenInWords(token, tokenStem, index.skuWords, SEARCH_WEIGHTS.sku),
    scoreTokenInWords(token, tokenStem, index.shortWords, SEARCH_WEIGHTS.short),
    scoreTokenInWords(token, tokenStem, index.descWords, SEARCH_WEIGHTS.desc),
  ];
  const best = Math.max(...fieldScores);
  if (best < MIN_TOKEN_SCORE) return best;
  // Reward products where the keyword matches several fields (e.g. name + tags + description).
  const supportingFields = fieldScores.filter((score) => score >= 0.55).length - 1;
  return Math.min(1.1, best + supportingFields * 0.05);
}

interface ActorMeta {
  ip?: string;
  headers?: Record<string, unknown>;
}

interface HybridSearchRow {
  id: string;
  semantic: number;
  keyword_score: number;
  hybrid_score: number;
  total_count: number;
}

/** Product fields that change the embedding text; edits to any of these trigger re-embedding. */
const EMBEDDING_FIELDS = ['name', 'description', 'shortDescription', 'tags', 'categoryId', 'brandId', 'sku'] as const;

/** Minimum weighted hybrid score (60% semantic + 40% keyword) for a product to be returned. */
const HYBRID_MIN_SCORE = 0.15;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly embeddingService: EmbeddingService,
    private readonly searchKeywords: SearchKeywordsService,
  ) {}

  /* ---------------------------------------------------------------------- */
  /*  Product embeddings (auto-vectorisation on create/update)              */
  /* ---------------------------------------------------------------------- */

  /** Recomputes and stores a product's 384-dim embedding from its current searchable fields. */
  async refreshProductEmbedding(productId: string): Promise<boolean> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: {
        id: true,
        name: true,
        tags: true,
        shortDescription: true,
        description: true,
        brand: { select: { name: true } },
        category: { select: { name: true } },
      },
    });
    if (!product) return false;
    const vector = await this.embeddingService.embed(buildProductSearchText(product));
    await this.prisma.$executeRaw(
      Prisma.sql`
        UPDATE "Product"
        SET "embedding" = ${toVectorLiteral(vector)}::vector
        WHERE "id" = ${productId}::uuid
      `,
    );
    return true;
  }

  /** Fire-and-forget embedding refresh so admin create/update requests stay snappy. */
  private scheduleEmbeddingRefresh(productId: string): void {
    this.searchVocabulary = null;
    this.searchIndexCache = null;
    void this.refreshProductEmbedding(productId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Embedding refresh failed for product ${productId}: ${message}`);
    });
  }

  private searchVocabulary: { words: string[]; expiresAt: number } | null = null;
  private searchIndexCache: { entries: { row: SearchCatalogRow; index: SearchIndex }[]; expiresAt: number } | null = null;

  /** Cached search index rows (60s) — avoids re-scanning the catalog on every keyword search. */
  private async getSearchEntries(): Promise<{ row: SearchCatalogRow; index: SearchIndex }[]> {
    if (this.searchIndexCache && this.searchIndexCache.expiresAt > Date.now()) {
      return this.searchIndexCache.entries;
    }
    const rows = await this.prisma.product.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        AND: [{ OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }] }],
      },
      select: {
        id: true,
        name: true,
        sku: true,
        tags: true,
        shortDescription: true,
        description: true,
        isFeatured: true,
        createdAt: true,
        category: { select: { name: true, slug: true } },
        brand: { select: { name: true, slug: true } },
      },
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
      take: 2000,
    });
    const entries = rows.map((row) => ({ row: row as SearchCatalogRow, index: buildSearchIndex(row as SearchCatalogRow) }));
    this.searchIndexCache = { entries, expiresAt: Date.now() + 60_000 };
    return entries;
  }

  /** Cached catalog vocabulary used to auto-correct typos before embedding + keyword matching. */
  private async getSearchVocabulary(): Promise<string[]> {
    if (this.searchVocabulary && this.searchVocabulary.expiresAt > Date.now()) {
      return this.searchVocabulary.words;
    }
    const rows = await this.prisma.product.findMany({
      where: { deletedAt: null, isActive: true },
      select: {
        name: true,
        sku: true,
        tags: true,
        shortDescription: true,
        description: true,
        category: { select: { name: true } },
        brand: { select: { name: true } },
      },
      take: 1000,
    });
    const words = new Set<string>();
    for (const row of rows) {
      const text = normalizeSearchText(
        [
          row.name,
          row.brand?.name || '',
          row.category?.name || '',
          row.sku,
          (row.tags || []).join(' '),
          row.shortDescription || '',
          (row.description || '').slice(0, 1500),
        ].join(' '),
      );
      for (const word of text.split(' ')) {
        if (word.length >= 3) words.add(word);
      }
    }
    const vocabulary = Array.from(words);
    this.searchVocabulary = { words: vocabulary, expiresAt: Date.now() + 5 * 60 * 1000 };
    return vocabulary;
  }

  /**
   * Corrects misspelled query words against the catalog vocabulary before embedding and
   * full-text matching (e.g. "headphnes" → "headphones", "keybord" → "keyboard").
   * Words already present in the catalog are left untouched.
   */
  private correctQuerySpelling(raw: string, vocabulary: string[]): string {
    const normalized = normalizeSearchText(raw).slice(0, 100);
    if (vocabulary.length === 0) return normalized;
    const known = new Set(vocabulary);
    const corrected = normalized
      .split(' ')
      .filter(Boolean)
      .map((token) => {
        if (token.length < 4 || SEARCH_STOP_WORDS.has(token) || known.has(token)) return token;
        const tokenStem = stemSearchWord(token);
        if (known.has(tokenStem)) return token;
        const threshold = token.length >= 6 ? 0.72 : token.length === 5 ? 0.78 : 0.82;
        const maxLengthDiff = Math.max(2, Math.floor(token.length * 0.35));
        let best = token;
        let bestSimilarity = 0;
        for (const word of vocabulary) {
          if (word[0] !== token[0] || Math.abs(word.length - token.length) > maxLengthDiff) continue;
          const similarity = Math.max(
            fuzzySimilarity(token, word),
            fuzzySimilarity(tokenStem, stemSearchWord(word)),
          );
          if (similarity > bestSimilarity) {
            bestSimilarity = similarity;
            best = word;
          }
        }
        return bestSimilarity >= threshold ? best : token;
      });
    return corrected.join(' ');
  }

  private serializeStockEntries(rows: Array<{
    id: string;
    warehouseId: string;
    quantity: number;
    lowStockThreshold: number;
    warehouse?: { id: string; name: string; code: string | null; location: string | null; city: string | null; isDefault: boolean } | null;
  }>) {
    return [...rows]
      .sort((a, b) => Number(Boolean(b.warehouse?.isDefault)) - Number(Boolean(a.warehouse?.isDefault))
        || String(a.warehouse?.name ?? '').localeCompare(String(b.warehouse?.name ?? '')))
      .map((row) => ({
        inventoryId: row.id,
        warehouseId: row.warehouseId,
        warehouse: row.warehouse
          ? {
              id: row.warehouse.id,
              name: row.warehouse.name,
              code: row.warehouse.code,
              location: row.warehouse.location,
              city: row.warehouse.city,
              isDefault: row.warehouse.isDefault,
            }
          : null,
        quantity: row.quantity,
        lowStockThreshold: row.lowStockThreshold,
      }));
  }

  private primaryInventoryRow<T extends { quantity: number; lowStockThreshold: number; warehouse?: { isDefault: boolean } | null }>(rows: T[]): T | undefined {
    return rows.find((row) => row.warehouse?.isDefault) ?? rows[0];
  }

  /** Approved-review rating, count and 1–5 star distribution for a set of products. */
  async reviewStatsFor(productIds: string[]) {
    const stats = new Map<string, { rating: number; reviewCount: number; distribution: Record<string, number> }>();
    if (productIds.length === 0) return stats;
    const groups = await this.prisma.review.groupBy({
      by: ['productId', 'rating'],
      where: { productId: { in: productIds }, isApproved: true },
      _count: { _all: true },
    });
    for (const id of productIds) {
      stats.set(id, { rating: 0, reviewCount: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } });
    }
    for (const group of groups) {
      const entry = stats.get(group.productId);
      if (!entry) continue;
      const count = group._count._all;
      entry.distribution[String(group.rating)] = (entry.distribution[String(group.rating)] ?? 0) + count;
      entry.reviewCount += count;
      entry.rating += group.rating * count;
    }
    for (const entry of stats.values()) {
      entry.rating = entry.reviewCount > 0 ? Math.round((entry.rating / entry.reviewCount) * 10) / 10 : 0;
    }
    return stats;
  }

  /**
   * Serializes a product list using one batched review-stats query instead of
   * loading every approved review row for each product.
   */
  private async serializeProductListWithStats(
    products: ProductListRow[],
    options?: { includeCost?: boolean },
  ): Promise<SerializedProduct[]> {
    if (products.length === 0) return [];
    const stats = await this.reviewStatsFor(products.map((product) => product.id));
    return products.map((product) =>
      this.serializeProductList(product, { ...options, stats: stats.get(product.id) }),
    );
  }

  serializeProduct(
    product: ProductDetail,
    stats?: { rating: number; reviewCount: number; distribution: Record<string, number> },
    options?: { includeCost?: boolean },
  ) {
    const activeVariants = product.variants.filter((variant) => variant.isActive);
    const baseRows = product.inventory.filter((row) => row.variantId === null);
    const baseInventory = this.primaryInventoryRow(baseRows);
    const threshold = baseInventory?.lowStockThreshold ?? 5;
    const baseStock = baseRows.reduce((sum, row) => sum + row.quantity, 0);

    const variants = product.variants.map((variant) => {
      const inv = this.primaryInventoryRow(variant.inventory);
      const variantStock = variant.inventory.reduce((sum, row) => sum + row.quantity, 0);
      return {
        id: variant.id,
        name: variant.name,
        sku: variant.sku,
        price: variant.price !== null ? Number(variant.price) : null,
        compareAtPrice: variant.compareAtPrice !== null ? Number(variant.compareAtPrice) : null,
        attributes: Array.isArray(variant.attributes) ? variant.attributes : [],
        isActive: variant.isActive,
        stock: variantStock,
        lowStockThreshold: inv?.lowStockThreshold ?? threshold,
        inventoryId: inv?.id ?? null,
        stockEntries: this.serializeStockEntries(variant.inventory),
      };
    });

    const activeVariantRows = variants.filter((variant) => variant.isActive);
    const stock =
      activeVariantRows.length > 0
        ? activeVariantRows.reduce((sum, variant) => sum + variant.stock, 0)
        : baseStock;
    const lowStockThreshold =
      activeVariantRows.length > 0
        ? Math.min(...activeVariantRows.map((variant) => variant.lowStockThreshold))
        : threshold;

    const approvedReviews = product.reviews.filter((review) => review.isApproved);
    const reviewCount = stats?.reviewCount ?? approvedReviews.length;
    const rating =
      stats?.rating ??
      (reviewCount > 0
        ? Math.round(
            (approvedReviews.reduce((sum, review) => sum + review.rating, 0) / reviewCount) * 10,
          ) / 10
        : 0);
    const reviewDistribution =
      stats?.distribution ??
      approvedReviews.reduce<Record<string, number>>((acc, review) => {
        const key = String(review.rating);
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 });

    return {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      shortDescription: product.shortDescription,
      sku: product.sku,
      categoryId: product.categoryId,
      category: product.category,
      shopId: product.shopId,
      shop: product.shop
        ? {
            id: product.shop.id,
            name: product.shop.name,
            slug: product.shop.slug,
            logoUrl: product.shop.logoUrl,
            isActive: product.shop.status === ShopStatus.ACTIVE,
          }
        : null,
      brandId: product.brandId,
      brand: product.brand,
      price: Number(product.price),
      compareAtPrice: product.compareAtPrice !== null ? Number(product.compareAtPrice) : null,
      costPrice:
        options?.includeCost && product.costPrice !== null ? Number(product.costPrice) : null,
      isActive: product.isActive,
      isFeatured: product.isFeatured,
      tags: product.tags,
      specifications: Array.isArray(product.specifications) ? product.specifications : [],
      weight: product.weight !== null ? Number(product.weight) : null,
      dimensions: product.dimensions ?? null,
      metaTitle: product.metaTitle,
      metaDescription: product.metaDescription,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
      images: product.images.map((image) => ({
        id: image.id,
        url: image.url,
        altText: image.altText,
        colorName: image.colorName ?? null,
        colorHex: image.colorHex ?? null,
        sortOrder: image.sortOrder,
        isPrimary: image.isPrimary,
      })),
      variants,
      stock,
      inStock: stock > 0,
      lowStock: stock > 0 && stock <= lowStockThreshold,
      lowStockThreshold,
      baseInventoryId: baseInventory?.id ?? null,
      baseStock,
      stockEntries: this.serializeStockEntries(baseRows),
      rating,
      reviewCount,
      reviewDistribution,
      reviews: approvedReviews.map((review) => ({
        id: review.id,
        rating: review.rating,
        title: review.title,
        comment: review.comment,
        isVerifiedPurchase: review.isVerifiedPurchase,
        createdAt: review.createdAt,
        user: { id: review.user.id, name: review.user.name },
      })),
    };
  }

  /**
   * Compact serializer for list endpoints: identical response shape to
   * [serializeProduct] but without long descriptions, review bodies, specs or
   * private cost/meta fields. Cuts list payloads by roughly 50–60%.
   */
  serializeProductList(
    product: ProductListRow,
    options?: {
      includeCost?: boolean;
      stats?: { rating: number; reviewCount: number; distribution: Record<string, number> };
    },
  ): SerializedProduct {
    const baseRows = product.inventory.filter((row) => row.variantId === null);
    const baseInventory = this.primaryInventoryRow(baseRows);
    const threshold = baseInventory?.lowStockThreshold ?? 5;
    const baseStock = baseRows.reduce((sum, row) => sum + row.quantity, 0);

    const variants = product.variants.map((variant) => {
      const inv = this.primaryInventoryRow(variant.inventory);
      const variantStock = variant.inventory.reduce((sum, row) => sum + row.quantity, 0);
      return {
        id: variant.id,
        name: variant.name,
        sku: variant.sku,
        price: variant.price !== null ? Number(variant.price) : null,
        compareAtPrice: variant.compareAtPrice !== null ? Number(variant.compareAtPrice) : null,
        attributes: Array.isArray(variant.attributes) ? variant.attributes : [],
        isActive: variant.isActive,
        stock: variantStock,
        lowStockThreshold: inv?.lowStockThreshold ?? threshold,
        inventoryId: inv?.id ?? null,
        stockEntries: this.serializeStockEntries(variant.inventory),
      };
    });

    const activeVariantRows = variants.filter((variant) => variant.isActive);
    const stock =
      activeVariantRows.length > 0
        ? activeVariantRows.reduce((sum, variant) => sum + variant.stock, 0)
        : baseStock;
    const lowStockThreshold =
      activeVariantRows.length > 0
        ? Math.min(...activeVariantRows.map((variant) => variant.lowStockThreshold))
        : threshold;

    const reviewCount = options?.stats?.reviewCount ?? 0;
    const rating = options?.stats?.rating ?? 0;
    const reviewDistribution = options?.stats?.distribution ??
      { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };

    return {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: '',
      shortDescription: product.shortDescription,
      sku: product.sku,
      categoryId: product.categoryId,
      category: product.category,
      shopId: product.shopId,
      shop: product.shop
        ? {
            id: product.shop.id,
            name: product.shop.name,
            slug: product.shop.slug,
            logoUrl: product.shop.logoUrl,
            isActive: product.shop.status === ShopStatus.ACTIVE,
          }
        : null,
      brandId: product.brandId,
      brand: product.brand,
      price: Number(product.price),
      compareAtPrice: product.compareAtPrice !== null ? Number(product.compareAtPrice) : null,
      costPrice:
        options?.includeCost && product.costPrice !== null ? Number(product.costPrice) : null,
      isActive: product.isActive,
      isFeatured: product.isFeatured,
      tags: product.tags,
      specifications: [],
      weight: null,
      dimensions: null,
      metaTitle: null,
      metaDescription: null,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
      images: product.images.map((image) => ({
        id: image.id,
        url: image.url,
        altText: image.altText,
        colorName: image.colorName ?? null,
        colorHex: image.colorHex ?? null,
        sortOrder: image.sortOrder,
        isPrimary: image.isPrimary,
      })),
      variants,
      stock,
      inStock: stock > 0,
      lowStock: stock > 0 && stock <= lowStockThreshold,
      lowStockThreshold,
      baseInventoryId: baseInventory?.id ?? null,
      baseStock,
      stockEntries: this.serializeStockEntries(baseRows),
      rating,
      reviewCount,
      reviewDistribution,
      reviews: [],
    };
  }

  /**
   * Scores every active product against the query tokens.
   * - Splits multi-keyword queries into tokens and requires each keyword to match a field.
   * - Rare / highly specific keywords get a higher weight (inverse document frequency),
   *   so the keyword that best identifies the product moves those products to the top.
   * - Rewards products matching ALL keywords, matching the name, or matching several fields.
   * - Handles typos with Damerau-Levenshtein fuzzy matching per word.
   */
  private async searchIds(query: string): Promise<{ id: string; score: number }[]> {
    const { tokens, phrase } = tokenizeSearchQuery(query);
    if (tokens.length === 0) return [];

    const entries = await this.getSearchEntries();
    if (entries.length === 0) return [];
    const tokenStems = tokens.map(stemSearchWord);
    const tokenScores = tokens.map((token, tokenIndex) =>
      entries.map((entry) => scoreTokenForProduct(entry.index, token, tokenStems[tokenIndex])),
    );
    const total = entries.length;

    // Inverse document frequency: keywords that match fewer products are more discriminative.
    const tokenWeights = tokens.map((_, tokenIndex) => {
      const documentFrequency = tokenScores[tokenIndex].filter((score) => score >= MIN_TOKEN_SCORE).length;
      return Math.log(1 + total / (1 + documentFrequency)) + 0.35;
    });
    const weightSum = tokenWeights.reduce((sum, weight) => sum + weight, 0) || 1;

    const scored: { id: string; score: number; isFeatured: boolean; createdAt: Date }[] = [];

    entries.forEach((entry, entryIndex) => {
      const scores = tokens.map((_, tokenIndex) => tokenScores[tokenIndex][entryIndex]);
      const matchedTokens = scores.filter((score) => score >= MIN_TOKEN_SCORE).length;
      if (matchedTokens === 0) return;

      const coverage = matchedTokens / tokens.length;
      const weightedAverage =
        scores.reduce((sum, score, tokenIndex) => sum + score * tokenWeights[tokenIndex], 0) / weightSum;

      // Reward full coverage of every keyword; partial matches stay visible but rank lower.
      let finalScore = weightedAverage * (0.72 + 0.28 * coverage) + (coverage === 1 ? 0.12 : 0);

      const nameMatches = tokens.filter(
        (token, tokenIndex) =>
          scoreTokenInWords(token, tokenStems[tokenIndex], entry.index.nameWords, SEARCH_WEIGHTS.name) >= MIN_TOKEN_SCORE,
      ).length;
      if (nameMatches === tokens.length) finalScore += 0.1;
      if (tokens.length > 1 && entry.index.name.includes(phrase)) finalScore += 0.16;
      if (entry.index.name === phrase) finalScore += 0.4;

      scored.push({
        id: entry.row.id,
        score: finalScore,
        isFeatured: entry.row.isFeatured,
        createdAt: entry.row.createdAt,
      });
    });

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isFeatured) - Number(a.isFeatured) ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
    return scored.map(({ id, score }) => ({ id, score }));
  }

  /** Translates the public catalog filters into SQL predicates for the hybrid query. */
  private buildHybridFilterSql(query: Record<string, string | undefined>): Prisma.Sql {
    const filters: Prisma.Sql[] = [
      Prisma.sql`p."deletedAt" IS NULL`,
      Prisma.sql`p."isActive" = true`,
      Prisma.sql`(p."shopId" IS NULL OR EXISTS (SELECT 1 FROM "Shop" hs WHERE hs."id" = p."shopId" AND hs."status" = 'ACTIVE'))`,
    ];

    if (query.category) {
      filters.push(Prisma.sql`c."slug" = ${query.category} AND c."isActive" = true`);
    }
    if (query.shop) {
      filters.push(
        Prisma.sql`EXISTS (SELECT 1 FROM "Shop" fs WHERE fs."id" = p."shopId" AND fs."slug" = ${query.shop} AND fs."status" = 'ACTIVE')`,
      );
    }
    if (query.brand) {
      if (isUuid(query.brand)) {
        filters.push(
          Prisma.sql`(p."brandId" = ${query.brand}::uuid OR b."slug" = ${query.brand}) AND b."isActive" = true`,
        );
      } else {
        filters.push(Prisma.sql`b."slug" = ${query.brand} AND b."isActive" = true`);
      }
    }

    const minPrice = Number(query.minPrice);
    const maxPrice = Number(query.maxPrice);
    if (query.minPrice !== undefined && query.minPrice !== '' && Number.isFinite(minPrice)) {
      filters.push(Prisma.sql`p."price" >= ${minPrice}`);
    }
    if (query.maxPrice !== undefined && query.maxPrice !== '' && Number.isFinite(maxPrice)) {
      filters.push(Prisma.sql`p."price" <= ${maxPrice}`);
    }
    if (query.featured === 'true') {
      filters.push(Prisma.sql`p."isFeatured" = true`);
    }
    if (query.inStock === 'true') {
      filters.push(Prisma.sql`(
        EXISTS (
          SELECT 1 FROM "ProductVariant" pv
          JOIN "Inventory" iv ON iv."variantId" = pv."id"
          WHERE pv."productId" = p."id" AND pv."isActive" = true AND iv."quantity" > 0
        )
        OR (
          NOT EXISTS (SELECT 1 FROM "ProductVariant" pv2 WHERE pv2."productId" = p."id" AND pv2."isActive" = true)
          AND EXISTS (SELECT 1 FROM "Inventory" ib WHERE ib."productId" = p."id" AND ib."variantId" IS NULL AND ib."quantity" > 0)
        )
      )`);
    }

    return filters.length > 0 ? Prisma.join(filters, ' AND ') : Prisma.sql`TRUE`;
  }

  /**
   * Hybrid search in a single PostgreSQL query. The blend adapts to the query:
   * - Keyword-heavy queries (exact names, SKUs, brands, typos — max keyword score ≥ 0.65):
   *   60% keyword + 40% semantic, keeping only results within 55% of the top score.
   * - Conceptual queries ("gift for runner", "music on the go"):
   *   85% semantic + 15% keyword, keeping results within 50% of the top score.
   * Keyword relevance = full-text rank + ILIKE token coverage + trigram typo similarity.
   * An exact name/SKU bonus keeps precise matches at #1. Respects category/brand/price/
   * stock/featured/shop filters, sorting and LIMIT/OFFSET.
   * Returns null when embedding the query fails so callers can fall back to keyword search.
   */
  private async hybridSearch(
    query: Record<string, string | undefined>,
    rawQuery: string,
    options?: { page?: number; limit?: number; offset?: number },
  ) {
    const q = rawQuery.trim().slice(0, 100);
    // Spell-correct against the live catalog before both embedding and keyword matching.
    const vocabulary = await this.getSearchVocabulary().catch(() => [] as string[]);
    const correctedQuery = this.correctQuerySpelling(q, vocabulary);
    const searchText = correctedQuery || normalizeSearchText(q);
    const { tokens, phrase } = tokenizeSearchQuery(searchText);
    if (tokens.length === 0) return null;

    let vector: number[] | null;
    try {
      vector = await this.embeddingService.embedQuery(searchText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Query embedding failed; falling back to keyword search: ${message}`);
      return null;
    }
    if (!vector) return null;

    const page = options?.page ?? Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1);
    const limit =
      options?.limit ?? Math.min(48, Math.max(1, Number.parseInt(String(query.limit ?? '12'), 10) || 12));
    const offset = options?.offset ?? (page - 1) * limit;
    const sort = (query.sort || 'relevance').trim();

    let orderSql: Prisma.Sql;
    switch (sort) {
      case 'price_asc':
        orderSql = Prisma.sql`"price" ASC, hybrid_score DESC, "isFeatured" DESC`;
        break;
      case 'price_desc':
        orderSql = Prisma.sql`"price" DESC, hybrid_score DESC, "isFeatured" DESC`;
        break;
      case 'name_asc':
        orderSql = Prisma.sql`"name" ASC`;
        break;
      case 'newest':
        orderSql = Prisma.sql`"createdAt" DESC`;
        break;
      case 'discount':
        orderSql = Prisma.sql`(CASE WHEN "compareAtPrice" IS NOT NULL AND "compareAtPrice" > "price" THEN ("compareAtPrice" - "price") / "compareAtPrice" ELSE 0 END) DESC, hybrid_score DESC, "isFeatured" DESC`;
        break;
      default:
        orderSql = Prisma.sql`hybrid_score DESC, "isFeatured" DESC, "createdAt" DESC`;
    }

    const qNorm = phrase || normalizeSearchText(searchText);
    const tokensStr = tokens.join(' ');
    const tsOr = tokens.join(' | ');
    const qLike = `%${qNorm}%`;
    const vectorLiteral = toVectorLiteral(vector);
    const whereSql = this.buildHybridFilterSql(query);

    const rows = await this.prisma.$queryRaw<HybridSearchRow[]>(Prisma.sql`
      WITH params AS (
        SELECT
          ${qNorm}::text AS q,
          ${qLike}::text AS qlike,
          ${tokensStr}::text AS tokens,
          ${tokens.length}::int AS token_count,
          ${vectorLiteral}::vector AS qvec,
          plainto_tsquery('simple', ${qNorm}) AS ts_and,
          to_tsquery('simple', ${tsOr}) AS ts_or
      ),
      scored AS (
        SELECT
          p."id",
          p."name",
          p."sku",
          p."price",
          p."compareAtPrice",
          p."isFeatured",
          p."createdAt",
          CASE
            WHEN p."embedding" IS NULL THEN 0
            ELSE GREATEST(0, LEAST(1, ((1 - (p."embedding" <=> params.qvec)) - 0.10) / 0.60))
          END AS semantic,
          LEAST(1.0, GREATEST(
            CASE
              WHEN lower(p."name") = params.q THEN 1.0
              WHEN p."name" ILIKE params.qlike THEN 0.95
              WHEN p."sku" ILIKE params.qlike THEN 0.95
              WHEN COALESCE(b."name", '') ILIKE params.qlike OR COALESCE(c."name", '') ILIKE params.qlike THEN 0.85
              ELSE 0
            END,
            CASE
              WHEN params.token_count > 0
                THEN LEAST(1.0, (tok.name_hits + tok.desc_hits * 0.35) / params.token_count)
              ELSE 0
            END * 0.8,
            LEAST(1.0, ts_rank_cd(tv.tsv, params.ts_and) * 2.5) * 0.85,
            LEAST(1.0, ts_rank_cd(tv.tsv, params.ts_or) * 2.0) * 0.55,
            LEAST(1.0, GREATEST(
              similarity(p."name", params.q),
              similarity(p."sku", params.q),
              word_similarity(params.q, p."name"),
              word_similarity(params.q, COALESCE(b."name", '')),
              word_similarity(params.q, COALESCE(c."name", '')),
              word_similarity(params.q, COALESCE(voltnest_tags_text(p."tags"), ''))
            )) * 0.8
          )) AS keyword_score,
          CASE
            WHEN lower(p."name") = params.q OR p."sku" ILIKE params.qlike OR p."name" ILIKE params.qlike THEN 0.12
            ELSE 0
          END AS exact_bonus
        FROM "Product" p
        LEFT JOIN "Category" c ON c."id" = p."categoryId"
        LEFT JOIN "Brand" b ON b."id" = p."brandId"
        CROSS JOIN params
        CROSS JOIN LATERAL (
          SELECT
            COUNT(*) FILTER (WHERE
              p."name" ILIKE '%' || t || '%'
              OR p."sku" ILIKE '%' || t || '%'
              OR COALESCE(b."name", '') ILIKE '%' || t || '%'
              OR COALESCE(c."name", '') ILIKE '%' || t || '%'
              OR COALESCE(voltnest_tags_text(p."tags"), '') ILIKE '%' || t || '%'
            ) AS name_hits,
            COUNT(*) FILTER (WHERE
              COALESCE(p."shortDescription", '') ILIKE '%' || t || '%'
              OR p."description" ILIKE '%' || t || '%'
            ) AS desc_hits
          FROM unnest(string_to_array(params.tokens, ' ')) AS t
        ) tok
        CROSS JOIN LATERAL (
          SELECT to_tsvector(
            'simple',
            COALESCE(p."name", '') || ' ' ||
            COALESCE(p."sku", '') || ' ' ||
            COALESCE(p."shortDescription", '') || ' ' ||
            COALESCE(voltnest_tags_text(p."tags"), '') || ' ' ||
            COALESCE(b."name", '') || ' ' ||
            COALESCE(c."name", '')
          ) AS tsv
        ) tv
        WHERE ${whereSql}
      ),
      stats AS (
        SELECT COALESCE(MAX(keyword_score), 0) AS max_keyword FROM scored
      ),
      final AS (
        SELECT
          s.*,
          st.max_keyword,
          CASE
            WHEN st.max_keyword >= 0.65
              THEN 0.4 * s.semantic + 0.6 * s.keyword_score
            ELSE 0.85 * s.semantic + 0.15 * s.keyword_score
          END + s.exact_bonus AS hybrid_score
        FROM scored s
        CROSS JOIN stats st
      ),
      ranked AS (
        SELECT *, MAX(hybrid_score) OVER () AS max_hybrid FROM final
      )
      SELECT "id", semantic, keyword_score, hybrid_score, COUNT(*) OVER()::int AS total_count
      FROM ranked
      WHERE hybrid_score >= CASE
        WHEN max_keyword >= 0.65 THEN GREATEST(0.22, 0.55 * max_hybrid)
        ELSE GREATEST(${HYBRID_MIN_SCORE}, 0.50 * max_hybrid)
      END
      ORDER BY ${orderSql}
      LIMIT ${limit} OFFSET ${offset}
    `);

    const total = rows[0]?.total_count ?? 0;
    if (rows.length === 0) {
      return { items: [] as SerializedProduct[], total: 0, page, limit, mode: 'hybrid' as const };
    }

    const products = await this.prisma.product.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
      include: listInclude,
    });
    const serialized = await this.serializeProductListWithStats(products);
    const byId = new Map(serialized.map((product) => [product.id, product]));
    const items = rows
      .map((row) => byId.get(row.id))
      .filter((product): product is SerializedProduct => Boolean(product));

    return { items, total, page, limit, mode: 'hybrid' as const };
  }

  /** Lightweight typeahead suggestions for the header and shop search boxes. */
  async suggest(rawQuery: string, limit = 6) {
    const query = rawQuery.trim().slice(0, 80);
    const take = Math.min(8, Math.max(1, Number(limit) || 6));
    const slim = (product: SerializedProduct) => ({
      id: product.id,
      name: product.name,
      slug: product.slug,
      price: product.price,
      compareAtPrice: product.compareAtPrice,
      imageUrl: product.images[0]?.url ?? null,
      category: product.category,
      brand: product.brand,
      inStock: product.inStock,
    });

    if (!query) {
      const featured = await this.findFeatured(take);
      return { items: featured.map(slim), total: featured.length, query: '' };
    }

    // Longer queries use the hybrid semantic + keyword ranker; very short prefixes use the fast token matcher.
    if (normalizeSearchText(query).length >= 3) {
      try {
        const hybrid = await this.hybridSearch({ sort: 'relevance' }, query, { page: 1, limit: take, offset: 0 });
        if (hybrid) return { items: hybrid.items.map(slim), total: hybrid.total, query };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Hybrid suggestions failed; falling back to keyword scorer: ${message}`);
      }
    }

    const matched = await this.searchIds(query);
    if (matched.length === 0) return { items: [], total: 0, query };

    const scoreMap = new Map(matched.map((row) => [row.id, row.score]));
    // searchIds is already ranked by relevance — only fetch the best candidates.
    const candidateIds = matched.slice(0, 60).map((row) => row.id);
    const products = await this.prisma.product.findMany({
      where: {
        id: { in: candidateIds },
        deletedAt: null,
        isActive: true,
        AND: [{ OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }] }],
      },
      include: listInclude,
    });
    const serialized = (await this.serializeProductListWithStats(products))
      .sort((a, b) => this.compareProducts(a, b, 'relevance', scoreMap));

    return { items: serialized.slice(0, take).map(slim), total: matched.length, query };
  }

  private async buildPublicWhere(query: Record<string, string | undefined>): Promise<Prisma.ProductWhereInput> {
    const where: Prisma.ProductWhereInput = {
      deletedAt: null,
      isActive: true,
      category: query.category ? { slug: query.category, isActive: true } : undefined,
      AND: [{ OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }] }],
    };

    if (query.shop) {
      where.shop = { slug: query.shop, status: ShopStatus.ACTIVE };
    }

    if (query.brand) {
      where.brand = isUuid(query.brand)
        ? { OR: [{ id: query.brand }, { slug: query.brand }], isActive: true }
        : { slug: query.brand, isActive: true };
    }

    const minPrice = Number(query.minPrice);
    const maxPrice = Number(query.maxPrice);
    const price: Prisma.DecimalFilter = {};
    if (query.minPrice !== undefined && query.minPrice !== '' && Number.isFinite(minPrice)) {
      price.gte = minPrice;
    }
    if (query.maxPrice !== undefined && query.maxPrice !== '' && Number.isFinite(maxPrice)) {
      price.lte = maxPrice;
    }
    if (Object.keys(price).length > 0) where.price = price;

    if (query.featured === 'true') where.isFeatured = true;

    if (query.inStock === 'true') {
      // Products with active variants use variant stock; otherwise base inventory.
      where.OR = [
        {
          variants: {
            some: { isActive: true, inventory: { some: { quantity: { gt: 0 } } } },
          },
        },
        {
          AND: [
            { variants: { none: { isActive: true } } },
            { inventory: { some: { variantId: null, quantity: { gt: 0 } } } },
          ],
        },
      ];
    }
    return where;
  }

  /** Whole-percent price cut when compare-at price is above selling price, else 0. */
  private discountPercent(product: SerializedProduct): number {
    const compare = product.compareAtPrice;
    if (compare == null || compare <= product.price || compare <= 0) return 0;
    return Math.round(((compare - product.price) / compare) * 100);
  }

  private compareProducts(
    a: SerializedProduct,
    b: SerializedProduct,
    sort: string,
    scoreMap?: Map<string, number>,
  ): number {
    switch (sort) {
      case 'price_asc':
        return a.price - b.price;
      case 'price_desc':
        return b.price - a.price;
      case 'name_asc':
        return a.name.localeCompare(b.name);
      case 'rating':
        return b.rating - a.rating || b.reviewCount - a.reviewCount;
      case 'newest':
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      case 'discount':
        return (
          this.discountPercent(b) - this.discountPercent(a) ||
          Number(b.isFeatured) - Number(a.isFeatured) ||
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      case 'featured':
        return Number(b.isFeatured) - Number(a.isFeatured) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      default:
        if (scoreMap) {
          const relevanceDiff = (scoreMap.get(b.id) ?? 0) - (scoreMap.get(a.id) ?? 0);
          if (relevanceDiff !== 0) return relevanceDiff;
        }
        return Number(b.isFeatured) - Number(a.isFeatured) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    }
  }

  /**
   * Public product listing + search. Submitted search terms are recorded for the
   * admin keyword ranking (only on the first page of results, fire-and-forget).
   */
  async findAll(query: Record<string, string | undefined>) {
    const result = await this.findAllInternal(query);
    const q = (query.search || query.q || '').trim();
    const page = Number(query.page) || 1;
    if (q.length >= 2 && page === 1 && result && typeof result === 'object' && 'meta' in result) {
      const meta = (result as { meta?: { total?: number } }).meta;
      this.searchKeywords.track(q, !meta?.total);
    }
    return result;
  }

  private async findAllInternal(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 12, 48);
    const q = (query.search || query.q || '').trim().slice(0, 100);
    const sort = (query.sort || (q ? 'relevance' : 'featured')).trim();
    const where = await this.buildPublicWhere(query);

    if (q) {
      // Hybrid search: 60% semantic vector + 40% keyword boost, single SQL query with filters + pagination.
      if (normalizeSearchText(q).length >= 3) {
        try {
          const hybrid = await this.hybridSearch(query, q);
          if (hybrid) {
            return {
              items: hybrid.items,
              meta: {
                page: hybrid.page,
                limit: hybrid.limit,
                total: hybrid.total,
                totalPages: Math.ceil(hybrid.total / hybrid.limit),
                query: q,
                searchMode: 'hybrid',
              },
            };
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`Hybrid search failed; falling back to keyword search: ${message}`);
        }
      }

      // Fallback (short prefixes or embedding failure): multi-keyword typo-tolerant scorer.
      const matched = await this.searchIds(q);
      if (matched.length === 0) {
        return { items: [], meta: { page, limit, total: 0, totalPages: 0, query: q, searchMode: 'keyword' } };
      }
      const scoreMap = new Map(matched.map((row) => [row.id, row.score]));
      // For relevance sort only the best (skip + limit) matches need to be fetched.
      const matchedRows = sort === 'relevance' ? matched.slice(skip, skip + limit) : matched;
      where.id = { in: matchedRows.map((row) => row.id) };
      const products = await this.prisma.product.findMany({
        where,
        include: listInclude,
      });
      const serialized = (await this.serializeProductListWithStats(products))
        .sort((a, b) => this.compareProducts(a, b, sort, scoreMap));
      return {
        items: serialized.slice(skip, skip + limit),
        meta: {
          page,
          limit,
          total: serialized.length,
          totalPages: Math.ceil(serialized.length / limit),
          query: q,
          searchMode: 'keyword',
        },
      };
    }

    // Discount sorting and on-sale filtering compare two price columns, which
    // Prisma filters cannot express directly; rank the candidate set in memory.
    const onSaleOnly = query.onSale === 'true';
    if (sort === 'rating' || sort === 'discount' || onSaleOnly) {
      const products = await this.prisma.product.findMany({
        where: onSaleOnly
          ? { ...where, compareAtPrice: { not: null } }
          : where,
        include: listInclude,
        take: 500,
      });
      const serialized = (await this.serializeProductListWithStats(products))
        .filter((product) =>
          sort === 'discount' || onSaleOnly ? this.discountPercent(product) > 0 : true,
        )
        .sort((a, b) => this.compareProducts(a, b, sort));
      return {
        items: serialized.slice(skip, skip + limit),
        meta: { page, limit, total: serialized.length, totalPages: Math.ceil(serialized.length / limit) },
      };
    }

    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      sort === 'price_asc'
        ? [{ price: 'asc' }]
        : sort === 'price_desc'
          ? [{ price: 'desc' }]
          : sort === 'name_asc'
            ? [{ name: 'asc' }]
            : sort === 'newest'
              ? [{ createdAt: 'desc' }]
              : [{ isFeatured: 'desc' }, { createdAt: 'desc' }];

    const [total, products] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({ where, include: listInclude, orderBy, skip, take: limit }),
    ]);

    return {
      items: await this.serializeProductListWithStats(products),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findFeatured(limit = 8) {
    const take = Math.min(24, Math.max(1, Number(limit) || 8));
    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
        isFeatured: true,
        deletedAt: null,
        OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }],
      },
      include: listInclude,
      orderBy: [{ createdAt: 'desc' }],
      take,
    });
    return this.serializeProductListWithStats(products);
  }

  async findOne(identifier: string, isAdmin = false, options?: { shopId?: string | null }) {
    const or: Prisma.ProductWhereInput[] = [{ slug: identifier }];
    if (isUuid(identifier)) or.push({ id: identifier });
    const product = await this.prisma.product.findFirst({
      where: {
        AND: [
          { OR: or },
          ...(isAdmin
            ? []
            : [
                { isActive: true },
                { OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }] },
              ]),
          ...(options?.shopId !== undefined ? [{ shopId: options.shopId }] : []),
        ],
        deletedAt: null,
      },
      include: {
        ...detailInclude,
        variants: {
          where: isAdmin ? undefined : { isActive: true },
          orderBy: { createdAt: 'asc' },
          include: { inventory: true },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found.');
    const stats = (await this.reviewStatsFor([product.id])).get(product.id);
    return this.serializeProduct(product as ProductDetail, stats, { includeCost: isAdmin });
  }

  async findRelated(identifier: string, limit = 6) {
    const product = await this.prisma.product.findFirst({
      where: {
        OR: [{ slug: identifier }, ...(isUuid(identifier) ? [{ id: identifier }] : [])],
        deletedAt: null,
        isActive: true,
      },
      select: { id: true, categoryId: true },
    });
    if (!product) return [];
    const take = Math.min(8, Math.max(1, Number(limit) || 6));

    // Semantic nearest neighbours: read the product's stored embedding (no model inference),
    // then ORDER BY cosine distance so PostgreSQL can use the HNSW index directly.
    try {
      const target = await this.prisma.$queryRaw<{ embedding: string | null }[]>(Prisma.sql`
        SELECT "embedding"::text AS embedding
        FROM "Product"
        WHERE "id" = ${product.id}::uuid
        LIMIT 1
      `);
      const targetVector = target[0]?.embedding || null;
      const rows = targetVector
        ? await this.prisma.$queryRaw<{ id: string; distance: number }[]>(Prisma.sql`
            SELECT p."id", (p."embedding" <=> ${targetVector}::vector) AS distance
            FROM "Product" p
            WHERE p."id" <> ${product.id}::uuid
              AND p."embedding" IS NOT NULL
              AND p."deletedAt" IS NULL
              AND p."isActive" = true
              AND (p."shopId" IS NULL OR EXISTS (SELECT 1 FROM "Shop" s WHERE s."id" = p."shopId" AND s."status" = 'ACTIVE'))
              AND (
                EXISTS (
                  SELECT 1 FROM "ProductVariant" pv
                  JOIN "Inventory" iv ON iv."variantId" = pv."id"
                  WHERE pv."productId" = p."id" AND pv."isActive" = true AND iv."quantity" > 0
                )
                OR (
                  NOT EXISTS (SELECT 1 FROM "ProductVariant" pv2 WHERE pv2."productId" = p."id" AND pv2."isActive" = true)
                  AND EXISTS (SELECT 1 FROM "Inventory" ib WHERE ib."productId" = p."id" AND ib."variantId" IS NULL AND ib."quantity" > 0)
                )
              )
            ORDER BY p."embedding" <=> ${targetVector}::vector
            LIMIT ${take}
          `)
        : [];
      if (rows.length > 0) {
        const products = await this.prisma.product.findMany({
          where: { id: { in: rows.map((row) => row.id) } },
          include: detailInclude,
        });
        const stats = await this.reviewStatsFor(products.map((item) => item.id));
        const byId = new Map(
          products.map((item) => [item.id, this.serializeProduct(item as ProductDetail, stats.get(item.id))]),
        );
        return rows
          .map((row) => {
            const item = byId.get(row.id);
            return item
              ? { ...item, similarity: Math.max(0, Math.min(1, 1 - Number(row.distance))) }
              : null;
          })
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Vector related-products lookup failed; using category fallback: ${message}`);
    }

    // Fallback for products without an embedding yet: same category, featured/newest first.
    const related = await this.prisma.product.findMany({
      where: {
        id: { not: product.id },
        categoryId: product.categoryId,
        isActive: true,
        deletedAt: null,
        OR: [{ shopId: null }, { shop: { status: ShopStatus.ACTIVE } }],
      },
      include: detailInclude,
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
      take,
    });
    const relatedStats = await this.reviewStatsFor(related.map((item) => item.id));
    return related.map((item) => this.serializeProduct(item, relatedStats.get(item.id)));
  }

  async listAdmin(query: Record<string, string | undefined>, options?: { shopId?: string | null }) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const q = (query.search || '').trim().slice(0, 100);
    const where: Prisma.ProductWhereInput = {
      deletedAt: null,
      categoryId: query.categoryId && isUuid(query.categoryId) ? query.categoryId : undefined,
      brandId: query.brandId && isUuid(query.brandId) ? query.brandId : undefined,
      shopId: options?.shopId !== undefined
        ? options.shopId
        : query.shopId && isUuid(query.shopId)
          ? query.shopId
          : undefined,
      isActive:
        query.isActive === 'true' ? true : query.isActive === 'false' ? false : undefined,
    };
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { sku: { contains: q, mode: 'insensitive' } },
      ];
    }

    if (query.lowStock === 'true') {
      const products = await this.prisma.product.findMany({
        where,
        include: listInclude,
        orderBy: { createdAt: 'desc' },
        take: 1000,
      });
      const low = (await this.serializeProductListWithStats(products, { includeCost: true }))
        .filter((product) => product.stock <= product.lowStockThreshold);
      return {
        items: low.slice(skip, skip + limit),
        meta: { page, limit, total: low.length, totalPages: Math.ceil(low.length / limit) },
      };
    }

    const [total, products] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        include: listInclude,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return {
      items: await this.serializeProductListWithStats(products, { includeCost: true }),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = toSlug(base);
    let candidate = root;
    let counter = 2;
    while (true) {
      const existing = await this.prisma.product.findUnique({ where: { slug: candidate } });
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${root}-${counter++}`;
    }
  }

  private normalizeImages(images: ProductImageDto[] | undefined) {
    if (!images || images.length === 0) return [];
    let primarySet = false;
    const validHex = /^#[0-9a-f]{6}$/i;
    return images
      .filter((image) => image.url && image.url.trim())
      .map((image, index) => {
        const isPrimary = !primarySet && (image.isPrimary === true || index === 0);
        if (isPrimary) primarySet = true;
        const colorName = image.colorName ? sanitizeText(image.colorName, 60).trim() : '';
        const rawHex = (image.colorHex ?? '').trim();
        return {
          url: image.url.trim().slice(0, 1000),
          altText: image.altText ? sanitizeText(image.altText, 200) : null,
          colorName: colorName || null,
          colorHex: colorName && validHex.test(rawHex) ? rawHex.toUpperCase() : null,
          sortOrder: image.sortOrder ?? index,
          isPrimary,
        };
      });
  }

  private normalizeSpecs(specs: { key: string; value: string }[] | undefined) {
    if (!specs) return undefined;
    return specs
      .filter((spec) => spec && String(spec.key).trim() && String(spec.value).trim())
      .slice(0, 60)
      .map((spec) => ({
        key: sanitizeText(String(spec.key), 100),
        value: sanitizeText(String(spec.value), 500),
      }));
  }

  private normalizeAttributes(attributes: { name: string; value: string }[] | undefined) {
    if (!attributes) return [];
    return attributes
      .filter((attr) => attr && String(attr.name).trim() && String(attr.value).trim())
      .slice(0, 20)
      .map((attr) => ({
        name: sanitizeText(String(attr.name), 60),
        value: sanitizeText(String(attr.value), 120),
      }));
  }

  /** Generates a readable GRN batch number for supplier stock intakes. */
  private async generatePurchaseBatchNo(
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    for (let i = 0; i < 6; i += 1) {
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const batchNo = `GRN-${date}-${randomUUID().slice(0, 4).toUpperCase()}`;
      const clash = await tx.purchaseBatch.findUnique({ where: { batchNo }, select: { id: true } });
      if (!clash) return batchNo;
    }
    return `GRN-${Date.now().toString(36).toUpperCase()}`;
  }

  /** Builds a readable, collision-free SKU when the user leaves the SKU blank. */
  private async generateSku(name: string): Promise<string> {
    const prefix =
      name
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 3) || 'ZC';
    for (let attempt = 0; attempt < 8; attempt++) {
      const suffix = randomUUID().replace(/[^0-9a-f]/gi, '').slice(0, 6).toUpperCase();
      const candidate = `${prefix}-${suffix}`;
      const [product, variant] = await Promise.all([
        this.prisma.product.findUnique({ where: { sku: candidate }, select: { id: true } }),
        this.prisma.productVariant.findUnique({ where: { sku: candidate }, select: { id: true } }),
      ]);
      if (!product && !variant) return candidate;
    }
    return `ZC-${Date.now().toString(36).toUpperCase()}`;
  }

  /** Finds (or creates from the store address) the warehouse owned by a partner shop. */
  async ensureShopWarehouse(shopId: string) {
    const existing = await this.prisma.warehouse.findUnique({ where: { shopId } });
    if (existing) return this.serializeShopWarehouse(existing);
    const shop = await this.prisma.shop.findUnique({
      where: { id: shopId },
      select: { id: true, name: true, location: true, phone: true },
    });
    if (!shop) throw new NotFoundException('Shop not found.');
    const created = await this.prisma.warehouse.create({
      data: {
        name: shop.name,
        location: shop.location?.trim() || shop.name,
        phone: shop.phone?.trim() || null,
        isDefault: false,
        isActive: true,
        shopId: shop.id,
      },
    });
    return this.serializeShopWarehouse(created);
  }

  private serializeShopWarehouse(row: {
    id: string;
    name: string;
    code: string | null;
    location: string | null;
    city: string | null;
    phone: string | null;
    isActive: boolean;
  }) {
    return {
      id: row.id,
      name: row.name,
      code: row.code,
      location: row.location,
      city: row.city,
      phone: row.phone,
      isDefault: false,
      isActive: row.isActive,
    };
  }

  private async shopWarehouseId(shopId: string): Promise<string> {
    const existing = await this.prisma.warehouse.findUnique({ where: { shopId }, select: { id: true } });
    if (existing) return existing.id;
    const warehouse = await this.ensureShopWarehouse(shopId);
    return warehouse.id;
  }

  private async ensureSkuAvailable(sku: string, excludeVariantId?: string, excludeProductId?: string) {
    const normalized = sku.trim().toUpperCase();
    const [product, variant] = await Promise.all([
      this.prisma.product.findUnique({ where: { sku: normalized } }),
      this.prisma.productVariant.findUnique({ where: { sku: normalized } }),
    ]);
    if (product && product.id !== excludeProductId) {
      throw new ConflictException(`SKU "${normalized}" is already used by another product.`);
    }
    if (variant && variant.id !== excludeVariantId) {
      throw new ConflictException(`SKU "${normalized}" is already used by another variant.`);
    }
    return normalized;
  }

  private validateComparePrice(price: number | undefined, compareAtPrice: number | null | undefined) {
    if (price !== undefined && compareAtPrice !== undefined && compareAtPrice !== null) {
      if (compareAtPrice > 0 && compareAtPrice < price) {
        throw new BadRequestException('Compare-at price should be greater than or equal to the selling price.');
      }
    }
  }

  private normalizeStockEntries(entries: { warehouseId: string; quantity: number; lowStockThreshold?: number }[] | undefined) {
    if (!entries) return [];
    const seen = new Map<string, { warehouseId: string; quantity: number; lowStockThreshold?: number }>();
    for (const entry of entries) {
      if (!entry?.warehouseId) continue;
      if (seen.has(entry.warehouseId)) {
        throw new BadRequestException('Each warehouse can only appear once per stock entry.');
      }
      seen.set(entry.warehouseId, {
        warehouseId: entry.warehouseId,
        quantity: Math.max(0, Math.floor(Number(entry.quantity) || 0)),
        lowStockThreshold: entry.lowStockThreshold !== undefined ? Math.max(0, Math.floor(Number(entry.lowStockThreshold) || 0)) : undefined,
      });
    }
    return Array.from(seen.values());
  }

  private async defaultWarehouseId(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string> {
    const warehouse =
      (await tx.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
      (await tx.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })) ??
      (await tx.warehouse.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
    if (!warehouse) throw new BadRequestException('Create a warehouse before adding stock.');
    return warehouse.id;
  }

  private async assertActiveWarehouseIds(ids: string[], tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return;
    const rows = await tx.warehouse.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, isActive: true } });
    if (rows.length !== unique.length) throw new BadRequestException('One or more selected warehouses do not exist.');
    const inactive = rows.find((row) => !row.isActive);
    if (inactive) throw new BadRequestException(`Warehouse "${inactive.name}" is inactive. Choose an active warehouse.`);
  }

  private async syncWarehouseEntries(
    tx: Prisma.TransactionClient,
    options: { productId: string; variantId: string | null; entries: { warehouseId: string; quantity: number; lowStockThreshold?: number }[]; defaultThreshold: number },
  ) {
    const { productId, variantId, entries, defaultThreshold } = options;
    const existing = await tx.inventory.findMany({ where: { productId, variantId } });
    const keep = new Set(entries.map((entry) => entry.warehouseId));
    for (const entry of entries) {
      const row = existing.find((item) => item.warehouseId === entry.warehouseId);
      if (row) {
        await tx.inventory.update({
          where: { id: row.id },
          data: {
            quantity: entry.quantity,
            ...(entry.lowStockThreshold !== undefined ? { lowStockThreshold: entry.lowStockThreshold } : {}),
          },
        });
      } else {
        await tx.inventory.create({
          data: {
            productId,
            variantId,
            warehouseId: entry.warehouseId,
            quantity: entry.quantity,
            lowStockThreshold: entry.lowStockThreshold ?? defaultThreshold,
          },
        });
      }
    }
    // Rows for warehouses removed from the selection keep a zero balance so order history stays intact.
    for (const row of existing) {
      if (!keep.has(row.warehouseId)) {
        if (row.quantity === 0) {
          await tx.inventory.delete({ where: { id: row.id } });
        } else {
          await tx.inventory.update({ where: { id: row.id }, data: { quantity: 0 } });
        }
      }
    }
  }

  async create(dto: CreateProductDto, actorId: string, req: ActorMeta, options?: { shopId?: string | null; canFeature?: boolean }) {
    const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
    if (!category) throw new BadRequestException('Selected category does not exist.');
    if (dto.brandId) {
      const brand = await this.prisma.brand.findUnique({ where: { id: dto.brandId } });
      if (!brand) throw new BadRequestException('Selected brand does not exist.');
    }
    if (dto.supplierId) {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: dto.supplierId } });
      if (!supplier) throw new BadRequestException('Selected supplier does not exist.');
      if (!supplier.isActive) throw new BadRequestException('Selected supplier is inactive.');
    }
    this.validateComparePrice(dto.price, dto.compareAtPrice);
    const rawSku = (dto.sku ?? '').trim();
    const sku = rawSku ? await this.ensureSkuAvailable(rawSku) : await this.generateSku(dto.name);
    const slug = await this.uniqueSlug(dto.slug || dto.name);
    const images = this.normalizeImages(dto.images);
    const variants = dto.variants ?? [];
    const seenVariantSkus = new Set<string>();
    for (const variant of variants) {
      const vSku = variant.sku.trim().toUpperCase();
      if (seenVariantSkus.has(vSku)) throw new BadRequestException(`Duplicate variant SKU "${vSku}".`);
      seenVariantSkus.add(vSku);
      await this.ensureSkuAvailable(vSku);
      this.validateComparePrice(variant.price, variant.compareAtPrice);
    }

    const defaultWarehouseId = options?.shopId
      ? await this.shopWarehouseId(options.shopId)
      : await this.defaultWarehouseId();
    const baseEntries = this.normalizeStockEntries(dto.stockEntries);
    const requestedWarehouseIds = [
      ...baseEntries.map((entry) => entry.warehouseId),
      ...variants.flatMap((variant) => this.normalizeStockEntries(variant.stockEntries).map((entry) => entry.warehouseId)),
    ];
    if (dto.stockEntries === undefined && dto.stock !== undefined) {
      // Legacy payload: base stock without explicit warehouses goes to the default warehouse.
      baseEntries.push({ warehouseId: defaultWarehouseId, quantity: Math.max(0, Math.floor(Number(dto.stock) || 0)) });
      requestedWarehouseIds.push(defaultWarehouseId);
    }
    await this.assertActiveWarehouseIds(requestedWarehouseIds);
    const defaultThreshold = dto.lowStockThreshold ?? 5;

    const product = await this.prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          name: sanitizeText(dto.name, 200),
          slug,
          description: sanitizeRichText(dto.description, 20000),
          shortDescription: dto.shortDescription ? sanitizeText(dto.shortDescription, 300) : null,
          sku,
          categoryId: dto.categoryId,
          brandId: dto.brandId || null,
          shopId: options?.shopId ?? null,
          price: dto.price,
          compareAtPrice: dto.compareAtPrice ?? null,
          costPrice: dto.costPrice ?? null,
          isActive: dto.isActive ?? true,
          isFeatured: options?.canFeature ? (dto.isFeatured ?? false) : false,
          tags: (dto.tags ?? []).map((tag) => sanitizeText(tag, 40)).filter(Boolean).slice(0, 20),
          specifications: (this.normalizeSpecs(dto.specifications) ?? []) as unknown as Prisma.InputJsonValue,
          weight: dto.weight ?? null,
          dimensions: (dto.dimensions ?? undefined) as Prisma.InputJsonValue | undefined,
          metaTitle: dto.metaTitle ? sanitizeText(dto.metaTitle, 200) : null,
          metaDescription: dto.metaDescription ? sanitizeText(dto.metaDescription, 400) : null,
          images: images.length > 0 ? { create: images } : undefined,
        },
      });
      for (const variant of variants) {
        const createdVariant = await tx.productVariant.create({
          data: {
            productId: created.id,
            name: sanitizeText(variant.name, 120),
            sku: variant.sku.trim().toUpperCase(),
            price: variant.price ?? null,
            compareAtPrice: variant.compareAtPrice ?? null,
            attributes: this.normalizeAttributes(variant.attributes) as unknown as Prisma.InputJsonValue,
            isActive: variant.isActive ?? true,
          },
        });
        const variantEntries = this.normalizeStockEntries(variant.stockEntries);
        const rows = variantEntries.length > 0
          ? variantEntries
          : [{ warehouseId: defaultWarehouseId, quantity: variant.quantity ?? 0, lowStockThreshold: variant.lowStockThreshold }];
        for (const entry of rows) {
          await tx.inventory.create({
            data: {
              productId: created.id,
              variantId: createdVariant.id,
              warehouseId: entry.warehouseId,
              quantity: entry.quantity,
              lowStockThreshold: entry.lowStockThreshold ?? variant.lowStockThreshold ?? defaultThreshold,
            },
          });
        }
      }
      const baseRows = baseEntries.length > 0
        ? baseEntries
        : [{ warehouseId: defaultWarehouseId, quantity: dto.stock ?? 0, lowStockThreshold: dto.lowStockThreshold }];
      for (const entry of baseRows) {
        await tx.inventory.create({
          data: {
            productId: created.id,
            warehouseId: entry.warehouseId,
            quantity: entry.quantity,
            purchasedQuantity: dto.supplierId ? entry.quantity : 0,
            lowStockThreshold: entry.lowStockThreshold ?? defaultThreshold,
          },
        });
      }
      // Track initial stock to its wholesale supplier so returns can be routed back.
      if (dto.supplierId) {
        const totalQty = baseRows.reduce((sum, entry) => sum + entry.quantity, 0);
        if (totalQty > 0) {
          const unitCost = roundMoney(dto.costPrice ?? 0);
          const batchNo = await this.generatePurchaseBatchNo(tx);
          const batch = await tx.purchaseBatch.create({
            data: {
              batchNo,
              supplierId: dto.supplierId,
              receivedAt: new Date(),
              notes: 'Initial stock recorded while adding the product.',
              totalCost: roundMoney(unitCost * totalQty),
              createdById: actorId,
            },
          });
          const batchItem = await tx.purchaseBatchItem.create({
            data: {
              batchId: batch.id,
              productId: created.id,
              name: created.name,
              sku: created.sku,
              quantity: totalQty,
              remainingQty: totalQty,
              unitCost,
            },
          });
          for (const entry of baseRows) {
            if (entry.quantity <= 0) continue;
            await tx.stockLot.create({
              data: {
                batchItemId: batchItem.id,
                batchId: batch.id,
                supplierId: dto.supplierId,
                warehouseId: entry.warehouseId,
                productId: created.id,
                quantity: entry.quantity,
                remainingQty: entry.quantity,
                unitCost,
              },
            });
          }
        }
      }
      return created;
    });

    await this.audit.log({
      userId: actorId,
      action: 'PRODUCT_CREATED',
      entity: 'Product',
      entityId: product.id,
      description: `Created product "${product.name}" (${product.sku})`,
      metadata: { price: dto.price, stockEntries: baseEntries.length, variants: variants.length },
      ...requestMeta(req),
    });
    // Vectorise in the background so the admin response is not blocked by model inference.
    this.scheduleEmbeddingRefresh(product.id);
    return this.findOne(product.id, true, options);
  }

  async update(id: string, dto: UpdateProductDto, actorId: string, req: ActorMeta, options?: { shopId?: string | null; canFeature?: boolean }) {
    const existing = await this.prisma.product.findUnique({
      where: { id },
      include: { variants: { include: { inventory: true } }, inventory: true },
    });
    if (!existing || existing.deletedAt) throw new NotFoundException('Product not found.');
    if (options?.shopId !== undefined && existing.shopId !== options.shopId) {
      throw new NotFoundException('Product not found.');
    }

    if (dto.categoryId) {
      const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
      if (!category) throw new BadRequestException('Selected category does not exist.');
    }
    if (dto.brandId) {
      const brand = await this.prisma.brand.findUnique({ where: { id: dto.brandId } });
      if (!brand) throw new BadRequestException('Selected brand does not exist.');
    }
    this.validateComparePrice(
      dto.price ?? Number(existing.price),
      dto.compareAtPrice !== undefined ? dto.compareAtPrice : existing.compareAtPrice ? Number(existing.compareAtPrice) : null,
    );

    let sku: string | undefined;
    if (dto.sku && dto.sku.trim().toUpperCase() !== existing.sku) {
      sku = await this.ensureSkuAvailable(dto.sku, undefined, id);
    }
    let slug: string | undefined;
    if (dto.slug && dto.slug !== existing.slug) {
      slug = await this.uniqueSlug(dto.slug, id);
    }

    const images = dto.images !== undefined ? this.normalizeImages(dto.images) : undefined;
    const variantsInput = dto.variants;
    const baseEntriesInput = dto.stockEntries !== undefined ? this.normalizeStockEntries(dto.stockEntries) : undefined;
    if (baseEntriesInput !== undefined && baseEntriesInput.length === 0) {
      throw new BadRequestException('Select at least one warehouse location for product stock.');
    }
    const requestedWarehouseIds: string[] = [
      ...(baseEntriesInput ?? []).map((entry) => entry.warehouseId),
      ...(variantsInput ?? []).flatMap((variant) => this.normalizeStockEntries(variant.stockEntries).map((entry) => entry.warehouseId)),
    ];
    if (variantsInput) {
      const existingVariantIds = new Set(existing.variants.map((variant) => variant.id));
      const seen = new Set<string>();
      for (const variant of variantsInput) {
        if (variant.id && !existingVariantIds.has(variant.id)) {
          throw new BadRequestException('One of the variants does not belong to this product.');
        }
        if (variant.stockEntries !== undefined && variant.stockEntries.length === 0) {
          throw new BadRequestException(`Select at least one warehouse location for variant "${variant.name}".`);
        }
        const vSku = variant.sku.trim().toUpperCase();
        if (seen.has(vSku)) throw new BadRequestException(`Duplicate variant SKU "${vSku}".`);
        seen.add(vSku);
        await this.ensureSkuAvailable(vSku, variant.id, id);
        this.validateComparePrice(variant.price, variant.compareAtPrice);
      }
    }
    await this.assertActiveWarehouseIds(requestedWarehouseIds);
    const defaultWarehouseId = options?.shopId
      ? await this.shopWarehouseId(options.shopId)
      : await this.defaultWarehouseId();

    await this.prisma.$transaction(async (tx) => {
      const data: Prisma.ProductUncheckedUpdateInput = {};
      if (dto.name !== undefined) data.name = sanitizeText(dto.name, 200);
      if (slug !== undefined) data.slug = slug;
      if (dto.description !== undefined) data.description = sanitizeRichText(dto.description, 20000);
      if (dto.shortDescription !== undefined) data.shortDescription = sanitizeText(dto.shortDescription, 300) || null;
      if (sku !== undefined) data.sku = sku;
      if (dto.categoryId !== undefined) data.categoryId = dto.categoryId;
      if (dto.brandId !== undefined) data.brandId = dto.brandId || null;
      if (dto.price !== undefined) data.price = dto.price;
      if (dto.compareAtPrice !== undefined) data.compareAtPrice = dto.compareAtPrice ?? null;
      if (dto.costPrice !== undefined) data.costPrice = dto.costPrice ?? null;
      if (dto.isActive !== undefined) data.isActive = dto.isActive;
      if (dto.isFeatured !== undefined && options?.canFeature) data.isFeatured = dto.isFeatured;
      if (dto.tags !== undefined) {
        data.tags = dto.tags.map((tag) => sanitizeText(tag, 40)).filter(Boolean).slice(0, 20);
      }
      if (dto.specifications !== undefined) {
        data.specifications = (this.normalizeSpecs(dto.specifications) ?? []) as unknown as Prisma.InputJsonValue;
      }
      if (dto.weight !== undefined) data.weight = dto.weight ?? null;
      if (dto.dimensions !== undefined) {
        data.dimensions = (dto.dimensions ?? Prisma.JsonNull) as Prisma.InputJsonValue;
      }
      if (dto.metaTitle !== undefined) data.metaTitle = sanitizeText(dto.metaTitle, 200) || null;
      if (dto.metaDescription !== undefined) data.metaDescription = sanitizeText(dto.metaDescription, 400) || null;

      await tx.product.update({ where: { id }, data });

      if (images !== undefined) {
        await tx.productImage.deleteMany({ where: { productId: id } });
        if (images.length > 0) {
          await tx.productImage.createMany({ data: images.map((image) => ({ ...image, productId: id })) });
        }
      }

      // Base (non-variant) inventory by warehouse
      if (baseEntriesInput !== undefined) {
        const baseRow = existing.inventory.find((row) => row.variantId === null);
        await this.syncWarehouseEntries(tx, {
          productId: id,
          variantId: null,
          entries: baseEntriesInput,
          defaultThreshold: dto.lowStockThreshold ?? baseRow?.lowStockThreshold ?? 5,
        });
      } else if (dto.stock !== undefined || dto.lowStockThreshold !== undefined) {
        const baseRows = existing.inventory.filter((row) => row.variantId === null);
        const base = baseRows.find((row) => row.warehouseId === defaultWarehouseId) ?? baseRows[0];
        if (base) {
          await tx.inventory.update({
            where: { id: base.id },
            data: {
              quantity: dto.stock !== undefined ? dto.stock : undefined,
              lowStockThreshold: dto.lowStockThreshold,
            },
          });
        } else {
          await tx.inventory.create({
            data: {
              productId: id,
              warehouseId: defaultWarehouseId,
              quantity: dto.stock ?? 0,
              lowStockThreshold: dto.lowStockThreshold ?? 5,
            },
          });
        }
      }

      if (variantsInput !== undefined) {
        const keptIds: string[] = [];
        for (const variant of variantsInput) {
          const normalizedSku = variant.sku.trim().toUpperCase();
          const variantEntriesInput = variant.stockEntries !== undefined ? this.normalizeStockEntries(variant.stockEntries) : undefined;
          if (variant.id) {
            keptIds.push(variant.id);
            const existingVariant = existing.variants.find((item) => item.id === variant.id);
            await tx.productVariant.update({
              where: { id: variant.id },
              data: {
                name: sanitizeText(variant.name, 120),
                sku: normalizedSku,
                price: variant.price ?? null,
                compareAtPrice: variant.compareAtPrice ?? null,
                attributes: this.normalizeAttributes(variant.attributes) as unknown as Prisma.InputJsonValue,
                isActive: variant.isActive ?? true,
              },
            });
            if (variantEntriesInput !== undefined) {
              await this.syncWarehouseEntries(tx, {
                productId: id,
                variantId: variant.id,
                entries: variantEntriesInput,
                defaultThreshold: variant.lowStockThreshold ?? existingVariant?.inventory[0]?.lowStockThreshold ?? 5,
              });
            } else if (variant.quantity !== undefined || variant.lowStockThreshold !== undefined) {
              const invRows = existingVariant?.inventory ?? [];
              const inv = invRows.find((row) => row.warehouseId === defaultWarehouseId) ?? invRows[0];
              if (inv) {
                await tx.inventory.update({
                  where: { id: inv.id },
                  data: {
                    quantity: variant.quantity !== undefined ? variant.quantity : undefined,
                    lowStockThreshold: variant.lowStockThreshold,
                  },
                });
              } else {
                await tx.inventory.create({
                  data: {
                    productId: id,
                    variantId: variant.id,
                    warehouseId: defaultWarehouseId,
                    quantity: variant.quantity ?? 0,
                    lowStockThreshold: variant.lowStockThreshold ?? 5,
                  },
                });
              }
            }
          } else {
            const createdVariant = await tx.productVariant.create({
              data: {
                productId: id,
                name: sanitizeText(variant.name, 120),
                sku: normalizedSku,
                price: variant.price ?? null,
                compareAtPrice: variant.compareAtPrice ?? null,
                attributes: this.normalizeAttributes(variant.attributes) as unknown as Prisma.InputJsonValue,
                isActive: variant.isActive ?? true,
              },
            });
            keptIds.push(createdVariant.id);
            const rows = variantEntriesInput && variantEntriesInput.length > 0
              ? variantEntriesInput
              : [{ warehouseId: defaultWarehouseId, quantity: variant.quantity ?? 0, lowStockThreshold: variant.lowStockThreshold }];
            for (const entry of rows) {
              await tx.inventory.create({
                data: {
                  productId: id,
                  variantId: createdVariant.id,
                  warehouseId: entry.warehouseId,
                  quantity: entry.quantity,
                  lowStockThreshold: entry.lowStockThreshold ?? variant.lowStockThreshold ?? 5,
                },
              });
            }
          }
        }
        await tx.productVariant.updateMany({
          where: { productId: id, id: { notIn: keptIds.length > 0 ? keptIds : ['00000000-0000-0000-0000-000000000000'] } },
          data: { isActive: false },
        });
      }
    });

    await this.audit.log({
      userId: actorId,
      action: 'PRODUCT_UPDATED',
      entity: 'Product',
      entityId: id,
      description: `Updated product "${dto.name || existing.name}"`,
      metadata: { fields: Object.keys(dto) },
      ...requestMeta(req),
    });
    // Re-embed only when a field that feeds the searchable text changed.
    if (EMBEDDING_FIELDS.some((field) => dto[field] !== undefined)) {
      this.scheduleEmbeddingRefresh(id);
    }
    return this.findOne(id, true, options);
  }

  /** Quick stock-in for a product (admin default warehouse or the seller's store warehouse). */
  async addStock(
    id: string,
    dto: AddProductStockDto,
    actorId: string,
    req: ActorMeta,
    options?: { shopId?: string | null },
  ) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        sku: true,
        shopId: true,
        deletedAt: true,
        costPrice: true,
      },
    });
    if (!product || product.deletedAt) throw new NotFoundException('Product not found.');
    if (options?.shopId !== undefined && product.shopId !== options.shopId) {
      throw new NotFoundException('Product not found.');
    }
    if (dto.supplierId) {
      const supplier = await this.prisma.supplier.findUnique({
        where: { id: dto.supplierId },
        select: { id: true, isActive: true },
      });
      if (!supplier) throw new BadRequestException('Selected supplier does not exist.');
      if (!supplier.isActive) throw new BadRequestException('Selected supplier is inactive.');
    }

    let warehouseId: string;
    if (dto.warehouseId) {
      const warehouse = await this.prisma.warehouse.findUnique({
        where: { id: dto.warehouseId },
        select: { id: true, isActive: true, shopId: true },
      });
      if (!warehouse) throw new BadRequestException('Selected warehouse does not exist.');
      if (!warehouse.isActive) throw new BadRequestException('Selected warehouse is inactive.');
      if (options?.shopId && warehouse.shopId !== options.shopId) {
        throw new BadRequestException('You can only add stock to your own store warehouse.');
      }
      warehouseId = warehouse.id;
    } else {
      warehouseId = options?.shopId
        ? await this.shopWarehouseId(options.shopId)
        : await this.defaultWarehouseId();
    }

    const quantity = Math.max(1, Math.floor(Number(dto.quantity) || 0));
    const unitCost = roundMoney(
      dto.unitCost !== undefined
        ? Number(dto.unitCost)
        : product.costPrice !== null
          ? Number(product.costPrice)
          : 0,
    );
    const tracked = Boolean(dto.supplierId);
    let batchNo: string | null = null;
    let lotId: string | null = null;

    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.inventory.findFirst({
        where: { productId: id, variantId: null, warehouseId },
      });
      if (existing) {
        await tx.inventory.update({
          where: { id: existing.id },
          data: {
            quantity: existing.quantity + quantity,
            ...(tracked ? { purchasedQuantity: { increment: quantity } } : {}),
            ...(dto.lowStockThreshold !== undefined
              ? { lowStockThreshold: dto.lowStockThreshold }
              : {}),
          },
        });
      } else {
        await tx.inventory.create({
          data: {
            productId: id,
            warehouseId,
            quantity,
            purchasedQuantity: tracked ? quantity : 0,
            lowStockThreshold: dto.lowStockThreshold ?? 5,
          },
        });
      }

      if (dto.supplierId) {
        batchNo = await this.generatePurchaseBatchNo(tx);
        const batch = await tx.purchaseBatch.create({
          data: {
            batchNo,
            supplierId: dto.supplierId,
            invoiceNo: dto.invoiceNo ? sanitizeText(dto.invoiceNo, 60) : null,
            receivedAt: new Date(),
            notes: dto.notes ? sanitizeText(dto.notes, 500) : null,
            totalCost: roundMoney(unitCost * quantity),
            createdById: actorId,
          },
        });
        const batchItem = await tx.purchaseBatchItem.create({
          data: {
            batchId: batch.id,
            productId: id,
            name: product.name,
            sku: product.sku,
            quantity,
            remainingQty: quantity,
            unitCost,
          },
        });
        const lot = await tx.stockLot.create({
          data: {
            batchItemId: batchItem.id,
            batchId: batch.id,
            supplierId: dto.supplierId,
            warehouseId,
            productId: id,
            quantity,
            remainingQty: quantity,
            unitCost,
          },
        });
        lotId = lot.id;
      }
    });

    const total = await this.prisma.inventory.aggregate({
      where: { productId: id, variantId: null },
      _sum: { quantity: true },
    });
    await this.audit.log({
      userId: actorId,
      action: 'PRODUCT_STOCK_ADDED',
      entity: 'Product',
      entityId: id,
      description: `Added ${quantity} stock to "${product.name}" (${product.sku})${batchNo ? ` · GRN ${batchNo}` : ''}`,
      metadata: { warehouseId, added: quantity, supplierId: dto.supplierId ?? null, unitCost, batchNo },
      ...requestMeta(req),
    });
    return {
      productId: id,
      warehouseId,
      added: quantity,
      stock: total._sum.quantity ?? 0,
      supplierId: dto.supplierId ?? null,
      unitCost,
      batchNo,
      lotId,
    };
  }

  async remove(id: string, actorId: string, req: ActorMeta, options?: { shopId?: string | null }) {
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) throw new NotFoundException('Product not found.');
    if (options?.shopId !== undefined && existing.shopId !== options.shopId) {
      throw new NotFoundException('Product not found.');
    }
    await this.prisma.$transaction([
      this.prisma.product.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } }),
      this.prisma.cartItem.deleteMany({ where: { productId: id } }),
    ]);
    await this.audit.log({
      userId: actorId,
      action: 'PRODUCT_DELETED',
      entity: 'Product',
      entityId: id,
      description: `Deleted product "${existing.name}" (${existing.sku})`,
      ...requestMeta(req),
    });
    return { success: true };
  }

  /** Used by seed/other services; kept public for convenience. */
  static toNumber(value: unknown): number {
    return toNumber(value);
  }
}
