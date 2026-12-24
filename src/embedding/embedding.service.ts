import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { env, pipeline } from '@huggingface/transformers';
import { join, resolve } from 'path';

export const EMBEDDING_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
export const EMBEDDING_DIMENSIONS = 384;

const MAX_INPUT_CHARS = 1200;
const QUERY_CACHE_MAX_ENTRIES = 200;
const QUERY_CACHE_TTL_MS = 20 * 60 * 1000;

type FeatureExtractorFn = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<{ tolist: () => number[][] }>;

interface CacheEntry {
  vector: number[];
  expiresAt: number;
}

/** Small in-memory LRU cache (max 200 entries, 20 minute TTL) for query embeddings. */
export class QueryEmbeddingCache {
  private readonly store = new Map<string, CacheEntry>();

  constructor(
    private readonly maxEntries = QUERY_CACHE_MAX_ENTRIES,
    private readonly ttlMs = QUERY_CACHE_TTL_MS,
  ) {}

  get(key: string): number[] | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    // Refresh recency for LRU ordering.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.vector;
  }

  set(key: string, vector: number[]): void {
    if (this.store.has(key)) this.store.delete(key);
    while (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    this.store.set(key, { vector, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.store.clear();
  }

  stats(): { size: number; maxEntries: number; ttlMs: number } {
    return { size: this.store.size, maxEntries: this.maxEntries, ttlMs: this.ttlMs };
  }
}

/**
 * Lightweight query expansion so short/conceptual queries ("gift for runner",
 * "music on the go", "work from home") land closer to the right products in
 * embedding space. Only the embedding input is expanded — keyword scoring
 * always uses the shopper's original words.
 */
const QUERY_EXPANSIONS: { pattern: RegExp; terms: string[] }[] = [
  {
    pattern: /\b(runner|running|jog|jogging|marathon|workout|gym|fitness|exercise|training|tracker)\b/i,
    terms: ['fitness band', 'smartwatch', 'sports watch', 'workout tracker', 'running watch'],
  },
  {
    pattern: /\b(music|audio|sound|listen|listening|songs?|party|dance|dj)\b/i,
    terms: ['wireless headphones', 'bluetooth speaker', 'true wireless earbuds', 'portable audio'],
  },
  {
    pattern: /\b(phone|iphone|samsung|mobile|smartphone|magsafe)\b/i,
    terms: ['magsafe charger', 'power bank', 'charging cable', 'wireless charging pad'],
  },
  {
    pattern: /\b(work from home|office|desk|study|typing|computer|laptop|pc)\b/i,
    terms: ['keyboard', 'mouse', 'headphones', 'desk accessories'],
  },
  {
    pattern: /\b(travel|trip|flight|vacation|commute|commuting|holiday|portable)\b/i,
    terms: ['portable charger', 'power bank', 'travel adapter', 'compact bluetooth speaker'],
  },
  {
    pattern: /\b(power|battery|charge|charger|charging|low battery)\b/i,
    terms: ['fast charger', 'power bank', 'magsafe battery', 'charging cable'],
  },
];

function expandQueryForEmbedding(query: string): string {
  const additions: string[] = [];
  for (const { pattern, terms } of QUERY_EXPANSIONS) {
    if (pattern.test(query)) additions.push(...terms);
    if (additions.length >= 10) break;
  }
  if (additions.length === 0) return query;
  return `${query}. Related: ${Array.from(new Set(additions)).join(', ')}`;
}

function l2Normalize(vector: number[]): number[] {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return vector.map(() => 0);
  return vector.map((value) => value / norm);
}

/**
 * Singleton embedding service backed by @huggingface/transformers (ONNX, quantized q8).
 * The model is lazy-loaded once and cached for the lifetime of the process; concurrent
 * callers share the same loading promise. No external API keys are required.
 */
@Injectable()
export class EmbeddingService implements OnModuleInit {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly queryCache = new QueryEmbeddingCache();
  private extractorPromise: Promise<FeatureExtractorFn> | null = null;
  private ready = false;
  private lastError: string | null = null;
  private readonly cacheDir = resolve(__dirname, '..', '..', 'models');

  onModuleInit(): void {
    // Warm up in the background so the API starts instantly and the first search is fast.
    void this.warmUp();
  }

  async warmUp(): Promise<boolean> {
    try {
      await this.getExtractor();
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Embedding model warm-up failed; keyword search fallback will be used: ${this.lastError}`);
      return false;
    }
  }

  private getExtractor(): Promise<FeatureExtractorFn> {
    if (!this.extractorPromise) {
      this.extractorPromise = (async () => {
        const startedAt = Date.now();
        env.cacheDir = this.cacheDir;
        env.allowLocalModels = true;
        // Remote access is only used for the first download; afterwards the ONNX files are local.
        env.allowRemoteModels = true;
        this.logger.log(`Loading ${EMBEDDING_MODEL_ID} (quantized ONNX) from ${this.cacheDir}…`);
        const extractor = await pipeline('feature-extraction', EMBEDDING_MODEL_ID, { dtype: 'q8' });
        this.ready = true;
        this.lastError = null;
        this.logger.log(`Embedding model ready in ${Date.now() - startedAt}ms (${EMBEDDING_DIMENSIONS} dims)`);
        return extractor as unknown as FeatureExtractorFn;
      })().catch((error) => {
        this.extractorPromise = null;
        this.ready = false;
        throw error;
      });
    }
    return this.extractorPromise;
  }

  /** Embeds one or more texts with mean pooling + L2 normalization. */
  async embedMany(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await this.getExtractor();
    const inputs = texts.map((text) => String(text ?? '').slice(0, MAX_INPUT_CHARS));
    const output = await extractor(inputs, { pooling: 'mean', normalize: true });
    const rows = output.tolist();
    return rows.map((row) => l2Normalize(Array.from(row, Number)));
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedMany([text]);
    if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Unexpected embedding dimensions: ${vector?.length ?? 0}`);
    }
    return vector;
  }

  /** Embeds a search query, using the LRU cache so repeated popular searches skip inference. */
  async embedQuery(rawQuery: string): Promise<number[] | null> {
    const query = rawQuery.trim().replace(/\s+/g, ' ');
    if (!query) return null;
    const cacheKey = query.toLowerCase();
    const cached = this.queryCache.get(cacheKey);
    if (cached) return cached;
    const vector = await this.embed(expandQueryForEmbedding(query));
    this.queryCache.set(cacheKey, vector);
    return vector;
  }

  getStatus() {
    return {
      model: EMBEDDING_MODEL_ID,
      dimensions: EMBEDDING_DIMENSIONS,
      ready: this.ready,
      cacheDir: this.cacheDir,
      lastError: this.lastError,
      queryCache: this.queryCache.stats(),
    };
  }

  get modelCachePath(): string {
    return join(this.cacheDir, ...EMBEDDING_MODEL_ID.split('/'));
  }
}
