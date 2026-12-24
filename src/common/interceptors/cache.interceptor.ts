import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, of, tap } from 'rxjs';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * Lightweight in-process response cache for hot public catalog endpoints.
 * - Only GET requests on a whitelist of read-mostly public routes are cached.
 * - Any non-GET API request (admin/seller/store mutations) flushes the cache so
 *   storefront edits show up immediately.
 */
@Injectable()
export class CacheInterceptor implements NestInterceptor {
  private readonly store = new Map<string, CacheEntry>();
  private readonly ttlMs = Number(process.env.CACHE_TTL_MS || 20_000);
  private readonly maxEntries = Number(process.env.CACHE_MAX_ENTRIES || 300);
  private readonly cacheablePrefixes = [
    '/api/products',
    '/api/categories',
    '/api/brands',
    '/api/hero-slides',
    '/api/shops',
    '/api/search',
  ];

  /** Only mutations that can change public catalog data invalidate the cache. */
  private readonly flushPrefixes = [
    '/api/admin',
    '/api/products',
    '/api/categories',
    '/api/brands',
    '/api/hero-slides',
    '/api/shops',
    '/api/seller',
    '/api/orders',
    '/api/inventory',
    '/api/variants',
    '/api/reviews',
  ];

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const path = request.path || request.originalUrl.split('?')[0];

    // Cart, auth and profile mutations do not affect public catalog data, so
    // they no longer wipe the response cache (fewer cache misses while shopping).
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
      const shouldFlush = this.flushPrefixes.some(
        (prefix) => path === prefix || path.startsWith(`${prefix}/`),
      );
      if (shouldFlush && this.store.size > 0) this.store.clear();
      return next.handle();
    }

    if (request.method !== 'GET') return next.handle();
    // Search requests are never served from this response cache so every
    // submitted keyword is counted accurately (the search service keeps its
    // own query LRU cache, so repeated searches stay fast).
    const hasSearchTerm = Boolean(request.query?.q || request.query?.search);
    const isSearchRequest =
      path === '/api/search' ||
      path === '/api/products/search' ||
      ((path === '/api/products' || path === '/api/products/') && hasSearchTerm);

    const isCacheable =
      this.ttlMs > 0 &&
      !isSearchRequest &&
      this.cacheablePrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) &&
      !path.includes('/admin') &&
      // Per-user review eligibility must never be shared through the public cache.
      !path.endsWith('/reviews/eligibility') &&
      !request.headers.authorization;
    if (!isCacheable) return next.handle();

    const key = request.originalUrl || request.url;
    const now = Date.now();
    const hit = this.store.get(key);
    if (hit && hit.expiresAt > now) {
      response.setHeader('X-Cache', 'HIT');
      response.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=20');
      return of(hit.value);
    }
    if (hit) this.store.delete(key);

    return next.handle().pipe(
      tap((value) => {
        if (value === undefined || value === null) return;
        if (this.store.size >= this.maxEntries) this.prune(now);
        if (this.store.size >= this.maxEntries) this.store.clear();
        this.store.set(key, { value, expiresAt: now + this.ttlMs });
        response.setHeader('X-Cache', 'MISS');
        response.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=20');
      }),
    );
  }

  private prune(now: number): void {
    for (const [key, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(key);
    }
  }
}
